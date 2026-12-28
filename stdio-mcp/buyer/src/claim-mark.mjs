// The wallet lock covers the journal claim, the separate durable mark and the paid key call.
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, openSync, readFileSync, unlinkSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { OperationError } from '@kynesyslabs/dacs-client';
import { checkArchivedAccounting, durableWrite, savedApprovalSection } from './journal.mjs';
import { isPurchaseId } from './purchase-id.mjs';

export const OLDER_FILES = 'These purchase files are older than the last ones used here or cannot be verified. The payment outcome is unknown. The wallet and amounts stay held. Put back the latest copy of the purchase files and their matching state.';
export const MARK_FAILED = 'The purchase claim could not be saved and checked. This write was not signed or sent.';
class ClaimRefusal extends OperationError {}
export const isClaimRefusal = error => error instanceof ClaimRefusal;
const hold = () => { throw new ClaimRefusal('purchase_files_older', OLDER_FILES); };
const slots = { anchor: '1:anchor-create', payment: '2:payment' };
const digest = value => createHash('sha256').update(value).digest('hex');
const claimed = slot => slot && slot.writeState !== 'approved';

function hasClaims(snapshot) {
  const sent = state => state === 'issued' || state === 'done';
  return snapshot.approvalArchive !== undefined
    || Object.values(snapshot.entries).some(entry => sent(entry.agreementAnchor) || sent(entry.payment))
    || Object.values(snapshot.useIntents ?? {}).some(intents => claimed(intents['1:anchor-create']) || claimed(intents['2:payment']));
}

function contents(snapshot, wallet, { purchaseId, stage, revision }) {
  if (!isPurchaseId(purchaseId) || !Object.hasOwn(slots, stage) || !Number.isSafeInteger(revision)
    || revision < 1 || revision > snapshot.revision || !snapshot.store?.identity || !snapshot.walletJournalId) hold();
  const slot = savedApprovalSection(snapshot, purchaseId).useIntents?.[purchaseId]?.[slots[stage]];
  if (!claimed(slot) || !slot.originalRequestHash || !slot.bindingHash) hold();
  const data = { version: 1, wallet, walletJournalId: snapshot.walletJournalId, store: snapshot.store.identity,
    purchaseId, stage, revision, originalRequestHash: slot.originalRequestHash, bindingHash: slot.bindingHash };
  return JSON.stringify({ ...data, checksum: digest(JSON.stringify(data)) });
}

function readMark(path) {
  let stat;
  try { stat = lstatSync(path); } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  if (!stat.isFile() || stat.size > 2048 || stat.nlink !== 1 || (stat.mode & 0o777) !== 0o600) hold();
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = fstatSync(fd);
    if (opened.dev !== stat.dev || opened.ino !== stat.ino || opened.size !== stat.size) hold();
    return readFileSync(fd, 'utf8');
  } finally { closeSync(fd); }
}

// Different keystores for the same address have different locks. Only one can install the first mark.
async function installFirst(stateDir, path, text) {
  const temp = path + '.' + randomUUID() + '.tmp';
  await durableWrite(temp, text);
  try { linkSync(temp, path); } finally { unlinkSync(temp); }
  const fd = openSync(stateDir, 'r');
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

/** Bind the journal before opening the store or running reconciliation. Every check uses the current files. */
export function withClaimMark(journal, stateDir, wallet) {
  if (!isAbsolute(stateDir) || !wallet) hold();
  const path = join(stateDir, 'purchase-claim-' + digest(wallet) + '.json');

  async function check(snapshot) {
    try {
      snapshot ??= await journal.read();
      checkArchivedAccounting(snapshot);
      if (!lstatSync(stateDir).isDirectory()) hold();
      const prior = readMark(path);
      if (prior === null ? hasClaims(snapshot) : contents(snapshot, wallet, JSON.parse(prior)) !== prior) hold();
      return prior;
    } catch { hold(); }
  }

  async function save(owner, purchaseId, stage, revision, prior) {
    try {
      const snapshot = await journal.read();
      if (!journal.isLive(owner) || snapshot.revision !== revision || readMark(path) !== prior) hold();
      const text = contents(snapshot, wallet, { purchaseId, stage, revision });
      if (prior === null) await installFirst(stateDir, path, text);
      else await durableWrite(path, text);
      if (await check() !== text || !journal.isLive(owner)) hold();
    } catch { throw new ClaimRefusal('purchase_claim_mark_failed', MARK_FAILED); }
  }

  function protect(guard) {
    return Object.freeze({ ...guard,
      async claimPreparedWrite(owner, input) {
        const prior = await check();
        const saved = await guard.claimPreparedWrite(owner, input);
        await save(owner, input.purchaseId, input.kind === 'payment' ? 'payment' : 'anchor', saved.revision, prior);
        return saved;
      },
      async withdrawPreparedWrite(owner, input) {
        const prior = await check();
        const last = prior && JSON.parse(prior);
        const saved = await guard.withdrawPreparedWrite(owner, input);
        // Only the guard's durable proof of no signature leaves the order as the last standing claim.
        if (last?.stage === 'payment' && last.purchaseId === input.purchaseId) {
          await save(owner, input.purchaseId, 'anchor', saved.revision, prior);
        }
        return saved;
      },
    });
  }

  return Object.freeze({ ...journal, claimMark: Object.freeze({ check, protect }),
    withLock: (work, options) => journal.withLock(async owner => {
      await check();
      return work(owner);
    }, options),
  });
}
