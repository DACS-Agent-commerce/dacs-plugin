// What the tests of a claimed order record that was never sent share: where such a purchase stands, and whether the wallet can buy again.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, cpSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { atDispatch, BOTH, coded, NOTHING, ONE_CREATE, runStart, sentOf } from './start-checks.mjs';

/** The journal, the ledger, the reconciliation and the wallet's own history as the server has them. */
export const REAL = Object.freeze({ realReconciliation: true, realHistoryPort: true });
export const OTHER_LISTING = 'other-report', LOCK = '.purchase-lock';

// The client saves both facts together before asking the wallet for this order.
export function assertClientClaim(world, id) {
  const { protocol } = world.readers.operation(id).state;
  assert.deepEqual([protocol.walletAnchorClaimed, world.history(id).filter(type => type === 'protocol_wallet_anchor_claimed').length], [true, 1]);
}

/** What is saved for a purchase, and whether anything of it holds the wallet. */
export async function standing(world, id) {
  const { status } = world.readers.operation(id), { writeState, slots, held, approval1 } = await world.saved(id), events = world.history(id);
  const count = type => events.filter(each => each === type).length;
  return { status, writeState, isClosed: slots['1:anchor-create']?.closed === true && approval1.closed, held, heldStep: world.reconciliation.heldStep(id),
    ends: count('cancelled') + count('expired'), plansGivenUp: count('protocol_wallet_anchor_not_issued') };
}
/**
 * The purchase has ended once, its order record can never be sent, both amounts stay reserved and nothing holds the wallet. The client gave
 * up a plan twice: the one of the preview and the claimed one. An end by the client itself, as `agreement_rejected`, has no event of its own.
 */
export const released = (status = 'cancelled') => ({ status, writeState: 'unsent', isClosed: true, held: BOTH, heldStep: null, ends: status === 'agreement_rejected' ? 0 : 1, plansGivenUp: 2 });
/** A purchase that nothing released. */
export const stillHeld = ({ status = 'agreement_pending', writeState = 'issued', heldStep = null } = {}) => ({ status, writeState, isClosed: false, held: BOTH, heldStep, ends: 0, plansGivenUp: 1 });

/** A new purchase of another Listing. Resolves its answer and what it alone sent. */
export async function buyNext(world) {
  // What the first step met ends with it.
  for (const name of ['anchorPermit.requestWallet', 'bridgeWallet.request', 'guard.startSending', 'guard.finalCheck']) world.on(name, null);
  const before = sentOf(world.effects()), { code, value: view, message } = await world.buy(OTHER_LISTING, { newPurchase: true }), after = sentOf(world.effects());
  return { code, message, status: view?.status ?? null, sent: Object.fromEntries(Object.keys(after).map(name => [name, after[name] - before[name]])) };
}
/** The wallet is free: the next purchase records its own order, and the first one stays as it was. */
export async function assertBuysNext(world, id) {
  const before = await standing(world, id), { code, message, status, sent } = await buyNext(world);
  assert.deepEqual([code, status, sent], [null, 'awaiting_approval', ONE_CREATE], message);
  assert.deepEqual(await standing(world, id), before);
}
export async function assertBlocksNext(world, id) {
  const { code, message, sent } = await buyNext(world);
  assert.deepEqual([code, sent], ['purchase_wallet_blocked', { signatures: 0, confirms: 0, broadcasts: 0 }], message);
  assert.ok(message.includes(id));
}

/** The records of order records on the wallet's lane, as the client filed them. */
export const orderRecords = async world => (await world.durableJournal.entries()).map(([, record]) => record).filter(record => record?.kind === 'create' && record.state);
/**
 * File records of an order record as the client does: on the wallet's lane, under the ID of a pass that names no purchase, and with the signed
 * bytes in the record `signed`, whose SHA-256 is the artifact hash. `states` are `pass:state` texts. `change(content)` makes it another one than the one saved for `id`, and `kind`
 * names what it is.
 */
export async function fileRecords(world, id, states, { change = () => {}, bytes, pinVersion, kind = 'create' } = {}) {
  const transaction = JSON.parse((await world.saved(id)).slots['1:anchor-create'].originalRequest).params[0].transaction, lane = world.walletLane;
  change(transaction.content);
  const signed = bytes ?? Buffer.from(JSON.stringify(transaction)).toString('base64'), artifactHash = createHash('sha256').update(Buffer.from(signed, 'base64')).digest('hex'), operationId = randomUUID();
  for (const [passId, state] of states.map(each => each.split(':')))
    await appendRecord(world, { operationId, lane, kind, paidWrite: true, debitOs: '0', artifactHash, passId, state, ...(pinVersion !== undefined && { pinVersion }), ...(state === 'signed' && { bytes: signed }) });
}
export async function appendRecord({ durableJournal }, record) {
  const { lane, artifactHash, passId, state } = record;
  await durableJournal.withOwnedOrAcquiredLane(lane, () => durableJournal.appendUnderLock(lane, `eb/${encodeURIComponent(lane)}/${artifactHash}/${passId}/${state}`, record));
}

/** What can happen after the claim of an order record and before its first request, each once. */
export const FAULTS = Object.freeze({
  /** The connection to the wallet is lost before anything is signed. */
  connection: world => once(world, () => { throw coded('connection_gone'); }),
  /** The node reports exactly one new block, so the approved preview no longer fits. */
  block: world => once(world, () => { world.node.height++; }),
  /** The ten seconds of the wallet pass are over before the signature. */
  deadline: world => once(world, () => { world.advance(10_001); }),
  /** They are over right after the signature, before the first request. */
  signed(world) {
    let checks = 0;
    world.on('guard.finalCheck', (run, { phase }) => {
      const answer = run();
      // The wallet view asks once and the key twice: before the client saves the call of the key, and directly before it signs.
      if (phase === 'sign' && ++checks === 3) world.advance(10_001);
      return answer;
    });
  },
});
function once(world, hook) {
  let isDone = false;
  atDispatch(world, () => { if (!isDone) { isDone = true; hook(); } });
}

export const newHome = t => { const home = realpathSync(mkdtempSync(join(tmpdir(), 'unsent-anchor-'))); t.after(() => rmSync(home, { recursive: true, force: true })); return home; };
export const RECORD = '1:anchor-create', documentOf = home => JSON.parse(readFileSync(`${home}/wallet.purchases.json`, 'utf8'));
/** The files of a purchase that its own process ended because of `fault`, and the slots while the bytes of its order record were still saved. */
export async function endUnsigned(t, fault) {
  let claimed;
  const home = newHome(t), { world, id } = await runStart(t, { home, ...REAL, before(given) {
    fault(given);
    given.on('guard.claimPreparedWrite', async run => { const done = await run(); claimed = documentOf(home).useIntents; return done; });
  } });
  assert.deepEqual([await standing(world, id), sentOf(world.effects())], [released(), NOTHING]);
  const { debits } = await world.saved(id);
  await world.close();
  return { home, id, debits, claimed };
}
/** A copy with everything that proves which process held a lock. The copied folders are as private as the first ones. */
export function copyHome(t, from) {
  const home = newHome(t);
  cpSync(from, home, { recursive: true });
  for (const entry of readdirSync(home, { recursive: true, withFileTypes: true })) if (entry.isDirectory()) chmodSync(join(entry.parentPath, entry.name), 0o700);
  return home;
}
/** Take away the lock file of a killed process by hand, as its owner has to. It is never taken over: opening the journal refuses before that. */
export async function unlockKilled(home) {
  const { createPurchaseJournal } = await import('../../src/journal.mjs'), found = readdirSync(home, { recursive: true }).find(name => name.endsWith(LOCK));
  if (!found) return;
  const file = join(home, found);
  await assert.rejects(createPurchaseJournal({ keystorePath: file.slice(0, -LOCK.length) }).open(), { code: 'journal_locked' });
  rmSync(file);
}
