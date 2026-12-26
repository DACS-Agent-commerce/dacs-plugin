// A real journal, ledger and lane in a temporary directory, with forwarding wrappers that let a test pause
// or fail a selected write and count ledger settlements. No keys or network.
import {createHash} from 'node:crypto';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {SpendLedger} from '../../../dist/spend.js';
import {createPurchaseJournal} from '../../src/journal.mjs';
import {createReservationLane} from '../../src/reservation-lane.mjs';

export const dem = 1_000_000_000n;
export const ceiling = 18n * dem;
export const STAGES = ['anchor', 'payment'];
/** A purchase ID in the SDK's form, `pur_` and 16 base64url characters. */
export const purchase = tag => `pur_${tag.padEnd(16, '0')}`;
export const PURCHASE = purchase('settle');
export const code = value => ({code: value});
export const order = purchaseId => ({purchaseId, priceOs: dem, storageReserveOs: 2n * dem});
export const binding = (purchaseId, stage) => stage === 'anchor'
  ? {operationId: `start-${purchaseId}`, reservedWriteId: createHash('sha256').update(purchaseId).digest('hex')}
  : {operationId: `pay-${purchaseId}`, reservedWriteId: `dem-transfer:${purchaseId}:7`};

/** A pause point: `pause()` signals `reached` and waits for `release()`. */
export function gate() {
  let reach, release;
  const reached = new Promise(resolve => { reach = resolve; });
  const released = new Promise(resolve => { release = resolve; });
  return {reached, release, pause: async () => { reach(); await released; }};
}

/**
 * Opens a world with an injected history reader and a verifier that accepts only an outcome object the test
 * registered for the exact four-field binding. `omit` drops lane options; `readUnsentStart` is passed when given.
 * `limited` puts the ledger where a wallet has it, beside a state folder with the daily limit. The lane's budget check needs both.
 */
export async function world(t, {cap = 100n, omit = [], readUnsentStart, fsImpl, limited = false} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'settlement-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const keystorePath = join(dir, 'wallet');
  writeFileSync(keystorePath, 'fixture');
  const w = {dir, keystorePath, file: join(dir, 'spend-ledger.json'), journalFile: keystorePath + '.purchases.json',
    now: 0, seq: 5, proofs: new Map(), verified: 0, read: 0, settles: 0, plainUpdates: 0};
  const clock = () => new Date(w.now);
  const readers = {
    isVerifiedEvidence(outcome, bound) {
      w.verified++;
      const expected = w.proofs.get(outcome);
      return !!expected && Object.keys(bound).length === 4 && Object.entries(expected).every(([key, value]) => bound[key] === value);
    },
    currentHistorySeq: () => { w.read++; return w.seq; },
  };
  const folders = limited ? [keystorePath + '.purchase-budget', join(dir, 'state')] : [dir];
  if (limited) {
    for (const folder of folders) mkdirSync(folder);
    new SpendLedger(folders[1], cap * dem, clock).setUserLimit(cap * dem);
    w.file = join(folders[0], 'spend-ledger.json');
  }
  w.reopen = () => {
    const ledger = new SpendLedger(folders[0], cap * dem, clock, folders[1]);
    const journal = createPurchaseJournal({keystorePath, ...(fsImpl && {fsImpl})});
    const options = {ledger: countingLedger(w, ledger), journal: faultyJournal(w, journal), clock, stopCheck: () => false, ...readers,
      ...(readUnsentStart && {readUnsentStart})};
    for (const name of omit) delete options[name];
    return Object.assign(w, {ledger, journal, wrapped: options.journal, lane: createReservationLane(options)});
  };
  w.reopen();
  await w.journal.open();
  w.bytes = () => [w.file, w.journalFile].map(f => existsSync(f) ? readFileSync(f) : null);
  w.spent = (day = '1970-01-01') => BigInt(JSON.parse(readFileSync(w.file)).days[day] ?? '0');
  w.saved = () => JSON.parse(readFileSync(w.journalFile));
  w.intents = () => w.saved().settlementIntents ?? [];
  return w;
}

// Forwards every call. `w.hold` pauses the next owner write before or after it commits; `w.fault` sees each
// settlement section before and after the lane's mutator and may throw to refuse that write. `w.approvals` changes the approvals the lane reads.
function faultyJournal(w, journal) {
  return {...journal,
    approvalView(owner) { const view = journal.approvalView(owner); return w.approvals ? w.approvals(view) : view; },
    update(...args) { w.plainUpdates++; return journal.update(...args); },
    async updateUnderOwner(owner, mutator) {
      const hold = w.hold;
      w.hold = null;
      if (hold?.when === 'before') await hold.pause();
      const result = await journal.updateUnderOwner(owner, doc => {
        const before = structuredClone(doc.settlementIntents ?? []);
        mutator(doc);
        w.fault?.(before, doc.settlementIntents ?? []);
      });
      if (hold?.when === 'after') await hold.pause();
      return result;
    }};
}

// Counts ledger settlements; `w.ledgerRefusal` is thrown once before the real call.
function countingLedger(w, ledger) {
  return Object.assign(Object.create(ledger), {
    settle(...args) {
      w.settles++;
      const refusal = w.ledgerRefusal;
      w.ledgerRefusal = null;
      if (refusal) throw refusal;
      const record = ledger.settle(...args);
      w.afterSettle?.(record);
      return record;
    },
  });
}

/** A fault that refuses the write which would mark `settlementId` done, while `w.failing` is set. */
export function failCompletion(w, settlementId) {
  w.failing = true;
  w.fault = (before, after) => {
    const was = before.find(i => i.settlementId === settlementId)?.state;
    const now = after.find(i => i.settlementId === settlementId)?.state;
    if (w.failing && was !== 'done' && now === 'done') throw Object.assign(Error('completion failed'), {code: 'completion_failed'});
  };
}

export const run = (w, fn) => w.journal.withLock(fn);

/** Reserves the purchase's pair and binds the named stages. */
export async function reserve(w, purchaseId = PURCHASE, stages = STAGES) {
  await run(w, async owner => {
    await w.lane.reserveForPurchase(owner, order(purchaseId));
    for (const stage of stages) await w.lane.bindReservedWrite(owner, {purchaseId, stage, ...binding(purchaseId, stage)});
  });
}

/** Registers `outcome` as verified for the purchase stage's retained binding and returns it. */
export function proven(w, outcome, stage, purchaseId = PURCHASE) {
  w.proofs.set(outcome, {purchaseId, stage, ...binding(purchaseId, stage)});
  return outcome;
}
export const executed = (w, stage, feeOs = ceiling, purchaseId = PURCHASE) => proven(w, {kind: 'executed', feeOs}, stage, purchaseId);

/** A settlement request with the current history sequence and live revision; call it under the owner. */
export function decision(w, stage, outcome, {purchaseId = PURCHASE, settlementId, ...fences} = {}) {
  return {purchaseId, stage, settlementId: settlementId ?? `${purchaseId}:${stage}:${w.seq}:${outcome.kind}`, outcome,
    historySeq: w.seq, expectedRevision: w.journal.liveView().revision, ...fences};
}
export const settle = (w, stage, outcome, options) =>
  run(w, owner => w.lane.settleStage(owner, decision(w, stage, typeof outcome === 'function' ? outcome() : outcome, options)));
