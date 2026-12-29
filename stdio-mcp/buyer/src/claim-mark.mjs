// The wallet lock covers the journal claim, the separate durable mark and the paid key call.
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, openSync, readFileSync, realpathSync, rmSync, unlinkSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { OperationError } from '@kynesyslabs/dacs-client';
import { checkArchivedAccounting, durableWrite, savedApprovalSection } from './journal.mjs';
import { isPurchaseId } from './purchase-id.mjs';

export const OLDER_FILES = 'These purchase files are older than the last ones used here or cannot be verified. The payment outcome is unknown. The wallet and amounts stay held. Put back the latest copy of the purchase files and their matching state.';
export const MARK_FAILED = 'The purchase claim could not be saved and checked. This write was not signed or sent.';
export const SEPARATE_FOLDERS = 'A new purchase needs a separate wallet folder. Restoring this folder could also restore an old claim mark and let you pay twice. Before your first purchase, set DEMOS_KEYSTORE to a file in a private folder that does not contain DEMOS_STATE_DIR. Keep your current settings for saved purchases.';
class ClaimRefusal extends OperationError {}
export const isClaimRefusal = error => error instanceof ClaimRefusal;
const hold = () => { throw new ClaimRefusal('purchase_files_older', OLDER_FILES); };
const slots = { anchor: '1:anchor-create', payment: '2:payment' };
const digest = value => createHash('sha256').update(value).digest('hex');
const claimed = slot => slot && slot.writeState !== 'approved';
const slotOf = (snapshot, { purchaseId, stage }) => savedApprovalSection(snapshot, purchaseId).useIntents?.[purchaseId]?.[slots[stage]];
/** Whether the slot was claimed before `step`, which changes the claim of its own slot only. */
const wasClaimed = (slot, purchaseId, stage, step) => step?.purchaseId === purchaseId && step.stage === stage ? step.withdraw : claimed(slot);

// Restoring the keystore folder must not roll the claim mark back with the purchase files.
export function purchaseFolderRefusal({ keystorePath, stateDir }) {
  try {
    const path = relative(dirname(realpathSync(keystorePath)), realpathSync(stateDir));
    if (path === '..' || path.startsWith('..' + sep) || isAbsolute(path)) return null;
  } catch { /* The folders could not be checked. */ }
  return new ClaimRefusal('funded_purchase_unavailable', SEPARATE_FOLDERS);
}

function hasClaims(snapshot, step) {
  const sent = state => state === 'issued' || state === 'done';
  return snapshot.approvalArchive !== undefined
    || Object.values(snapshot.entries).some(entry => sent(entry.agreementAnchor) || sent(entry.payment))
    || Object.entries(snapshot.useIntents ?? {}).some(([id, intents]) => Object.keys(slots).some(stage => wasClaimed(intents[slots[stage]], id, stage, step)));
}

function sealed(snapshot, wallet, { purchaseId, stage, revision }, more) {
  if (!isPurchaseId(purchaseId) || !Object.hasOwn(slots, stage) || !Number.isSafeInteger(revision)
    || revision < 1 || revision > snapshot.revision || !snapshot.store?.identity || !snapshot.walletJournalId) hold();
  const slot = slotOf(snapshot, { purchaseId, stage });
  if (!slot?.originalRequestHash || !slot.bindingHash) hold();
  const data = { version: 1, wallet, walletJournalId: snapshot.walletJournalId, store: snapshot.store.identity,
    purchaseId, stage, revision, originalRequestHash: slot.originalRequestHash, bindingHash: slot.bindingHash, ...more };
  return JSON.stringify({ ...data, checksum: digest(JSON.stringify(data)) });
}
function contents(snapshot, wallet, mark, step) {
  if (!wasClaimed(slotOf(snapshot, mark), mark.purchaseId, mark.stage, step)) hold();
  return sealed(snapshot, wallet, mark);
}
/** The claim or withdrawal about to be saved, with the revision and the mark it starts from. */
const stepText = (snapshot, wallet, step) => sealed(snapshot, wallet, step, { withdraw: step.withdraw, prior: step.prior });

const isSameFile = (path, { dev, ino }) => { const other = lstatSync(path, { throwIfNoEntry: false }); return other?.dev === dev && other.ino === ino; };
function readMark(path, temp) {
  let stat;
  try { stat = lstatSync(path); } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  if (!stat.isFile() || stat.size > 2048 || !(stat.nlink === 1 || (stat.nlink === 2 && temp && isSameFile(temp, stat))) || (stat.mode & 0o777) !== 0o600) hold();
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = fstatSync(fd);
    if (opened.dev !== stat.dev || opened.ino !== stat.ino || opened.size !== stat.size) hold();
    return readFileSync(fd, 'utf8');
  } finally { closeSync(fd); }
}

// Different keystores for the same address have different locks. Only one can install the first mark.
async function installFirst(stateDir, path, temp, text) {
  await durableWrite(temp, text);
  try { linkSync(temp, path); } finally { unlinkSync(temp); }
  const fd = openSync(stateDir, 'r');
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

/** Bind the journal before opening the store or running reconciliation. Every check uses the current files. */
export function withClaimMark(journal, stateDir, wallet) {
  if (!isAbsolute(stateDir) || !wallet) hold();
  const path = join(stateDir, 'purchase-claim-' + digest(wallet) + '.json');

  // Another keystore of this address has its own journal, so it never reads or replaces this step.
  function stepPath({ walletJournalId, store }) {
    return path.replace(/json$/, digest(JSON.stringify([walletJournalId, store?.identity])).slice(0, 16) + '.step');
  }
  const stands = (snapshot, prior, step) => prior === null ? !hasClaims(snapshot, step) : contents(snapshot, wallet, JSON.parse(prior), step) === prior;

  /** Read the mark and any interrupted step. The mark may be behind the journal by exactly that step, never by anything else. */
  async function inspect(snapshot) {
    try {
      snapshot ??= await journal.read();
      checkArchivedAccounting(snapshot);
      if (!lstatSync(stateDir).isDirectory()) hold();
      const file = stepPath(snapshot), prior = readMark(path, file + '.tmp'), text = readMark(file), step = text && JSON.parse(text);
      if (step && (step.revision > snapshot.revision || stepText(snapshot, wallet, step) !== text)) hold();
      const isBehind = Boolean(step) && step.prior === (prior && digest(prior)) && snapshot.revision > step.revision
        && claimed(slotOf(snapshot, step)) !== step.withdraw;
      if (!stands(snapshot, prior, isBehind ? step : null)) hold();
      return { snapshot, prior, file, step, isBehind };
    } catch { hold(); }
  }
  const check = async snapshot => (await inspect(snapshot)).prior;

  async function write(owner, file, prior, text) {
    if (!journal.isLive(owner) || readMark(path, file + '.tmp') !== prior) hold();
    if (prior === null) await installFirst(stateDir, path, file + '.tmp', text);
    else await durableWrite(path, text);
  }
  // The step goes last, so a stop in between leaves it for the next locked start.
  function clear(file) {
    rmSync(file + '.tmp', { force: true });
    rmSync(file, { force: true });
  }
  /** Finish the mark of an interrupted step, or drop a step that the journal never made. Nothing else is changed. */
  async function finish(owner) {
    const { snapshot, prior, file, step, isBehind } = await inspect();
    if (!step) return { snapshot, prior, file };
    try {
      if (!journal.isLive(owner)) hold();
      const { purchaseId, stage, withdraw } = step;
      // Only the guard's durable proof of no signature leaves the order as the last standing claim.
      const text = isBehind ? contents(snapshot, wallet, { purchaseId, stage: withdraw ? 'anchor' : stage, revision: snapshot.revision }) : prior;
      if (isBehind) await write(owner, file, prior, text);
      if (readMark(path, file + '.tmp') !== text) hold();
      clear(file);
      return { snapshot, prior: text, file };
    } catch { throw new ClaimRefusal('purchase_claim_mark_failed', MARK_FAILED); }
  }
  /** Save the step before the journal changes. The guard itself refuses a slot without a preview or in another state. */
  async function begin(owner, purchaseId, stage, withdraw) {
    const { snapshot, prior, file } = await finish(owner);
    try {
      const slot = slotOf(snapshot, { purchaseId, stage });
      if (slot && claimed(slot) === withdraw) {
        await durableWrite(file, stepText(snapshot, wallet, { purchaseId, stage, revision: snapshot.revision, withdraw, prior: prior && digest(prior) }));
      }
      return prior;
    } catch { throw new ClaimRefusal('purchase_claim_mark_failed', MARK_FAILED); }
  }
  // The journal decides the answer. A step that can't be finished here stays saved for the next locked start.
  const tryFinish = owner => finish(owner).catch(() => {});

  async function save(owner, purchaseId, stage, revision, prior) {
    try {
      const snapshot = await journal.read();
      if (snapshot.revision !== revision) hold();
      const text = contents(snapshot, wallet, { purchaseId, stage, revision }), file = stepPath(snapshot);
      await write(owner, file, prior, text);
      if (await check() !== text || !journal.isLive(owner)) hold();
      clear(file);
    } catch { throw new ClaimRefusal('purchase_claim_mark_failed', MARK_FAILED); }
  }

  function protect(guard) {
    return Object.freeze({ ...guard,
      async claimPreparedWrite(owner, input) {
        const stage = input.kind === 'payment' ? 'payment' : 'anchor', prior = await begin(owner, input.purchaseId, stage, false);
        let saved;
        try { saved = await guard.claimPreparedWrite(owner, input); } catch (error) { await tryFinish(owner); throw error; }
        await save(owner, input.purchaseId, stage, saved.revision, prior);
        return saved;
      },
      // A fresh preview replaces the hashes that prove an interrupted step.
      async refreshPreparedWrite(owner, input) {
        await finish(owner);
        return guard.refreshPreparedWrite(owner, input);
      },
      async withdrawPreparedWrite(owner, input) {
        const prior = await check();
        const last = prior && JSON.parse(prior);
        // A payment whose own mark was not saved leaves the order's mark as it is.
        if (last?.stage === 'payment' && last.purchaseId === input.purchaseId) await begin(owner, input.purchaseId, 'payment', true);
        try { return await guard.withdrawPreparedWrite(owner, input); } finally { await tryFinish(owner); }
      },
    });
  }

  return Object.freeze({ ...journal, claimMark: Object.freeze({ check, protect }),
    withLock: (work, options) => journal.withLock(async owner => {
      // An outer step can be between its saved step and its journal change, so only a new lock finishes one.
      if (options?.owner === undefined) await finish(owner);
      else await check();
      return work(owner);
    }, options),
  });
}
