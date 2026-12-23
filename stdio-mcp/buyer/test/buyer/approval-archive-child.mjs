// Finished purchases for the archive tests, and the processes those tests stop or race. The journal, ledger, lane and approval guard
// are the real ones on real files. The stop checks, the network and the saved SDK purchase are stand-ins: nothing here signs or sends.
import {once} from 'node:events';
import * as fs from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {PAID_WRITE_FEE_CEILING_OS} from '@kynesyslabs/dacs-client';
import {TESTNET_PROFILE_TP1, TP1_APPROVED_IDENTITY_RECORD, TP1_BASE_REVISION, TP1_PROFILE_ID, TP1_PROFILE_REVISION} from '@kynesyslabs/dacs/wire';
import {reservationKey, SpendLedger} from '../../../dist/spend.js';
import {createApprovalGuard} from '../../src/approval-guard.mjs';
import {addBinding, addIntent, closeSlots, keptRequest, markIssued} from '../../src/approval-records.mjs';
import {bindStdioTestnet} from '../../src/guards.mjs';
import {createPurchaseJournal} from '../../src/journal.mjs';
import {createReservationLane} from '../../src/reservation-lane.mjs';

export const DAY = 86_400_000;
export const START = 1_793_145_600_000;
export const STAGES = ['anchor', 'payment'];
const DEM = 1_000_000_000n;
const address = '0x' + 'ab'.repeat(32), payee = '0x' + 'cd'.repeat(32), priceOs = String(DEM), feeCeilingOs = PAID_WRITE_FEE_CEILING_OS;
const buyer = 'did:demos:agent:' + address.slice(2), seller = 'did:demos:agent:' + payee.slice(2), jobId = '01K7FZ8Q9W3V5T2R1N0M8K6J4H';

const {chainIdentity, pinVersion} = TP1_APPROVED_IDENTITY_RECORD;
const local = Object.freeze({endpoint: 'https://rpc.example.invalid/', transportAuthority: 'fixture-authority', connectionId: 'fixture-connection'});
const profile = {id: TP1_PROFILE_ID, revision: TP1_PROFILE_REVISION, base: TP1_BASE_REVISION, chainIdentity, pinVersion};
const readAuthority = async ({local: bound, sessionId, participants}) => ({local: bound, sessionId, chainIdentity, provenance: 'fixture',
  participants: participants.map(claim => ({claim, profile, modules: TESTNET_PROFILE_TP1.tuple}))});

export const idOf = n => 'pur_' + String(n).padStart(16, '0');
export const filesOf = dir => {
  const keystore = join(dir, 'wallet');
  return {keystore, journal: keystore + '.purchases.json', archive: keystore + '.purchase-approvals.json', lock: keystore + '.purchase-lock'};
};

/** Both approvals of one purchase. `padding` bytes in each make its closed records larger. */
export function approvalsOf(id, {now = START, padding = 0} = {}) {
  const shared = {purchaseId: id, operationId: id, address, buyer, seller, jobId, expiresAt: now + 600_000,
    listingPin: {listingId: 'approved-identity', version: 1, contentHash: 'd'.repeat(64)}};
  const note = 'x'.repeat(padding);
  return {
    approval1: {...shared, agreement: {priceOs, payee, rail: 'demos-native:DEM', deadlineAt: now + 3_600_000, parties: [{role: 'buyer', note}, {role: 'seller'}]}},
    approval2: {...shared, priceOs, payee, feeCeilingOs, challenge: {note}},
  };
}

/** The stored request of one paid write, with the unsigned transaction it previews. */
export function paidRequest(id, kind) {
  const native = kind === 'payment', network = 'demos-testnet', networkBinding = {network, chainIdentity: 'ab'.repeat(32)};
  const summary = {from: address, to: payee, amountOs: priceOs, network, networkBinding};
  const envelope = {kind: 'devnet-agreement-storage-create', logicalAddress: 'dacs3:agreement:' + jobId, artifactKind: 'Agreement',
    contentHash: 'c'.repeat(64), envelopeHash: 'e'.repeat(64), jobId, network, owner: buyer};
  const operation = {operation: 'CREATE_STORAGE_PROGRAM', storageAddress: 'stor-' + 'e'.repeat(40), data: {artifactType: 'Agreement', jobId}};
  const type = native ? 'native' : 'storageProgram';
  const transaction = {content: {type, from: address, to: native ? payee : operation.storageAddress, amount: native ? priceOs : 0,
    data: [type, native ? {nativeOperation: 'send', args: [payee, priceOs]} : operation], nonce: 7, timestamp: START},
  signature: null, hash: '', status: '', blockNumber: null};
  const content = {nonce: 7, observedNonce: 7, feeCeilingOs, timestamp: START, ...native ? summary : envelope};
  return {
    slot: `${native ? 2 : 1}:${kind}`, request: {method: 'preparedWrite', operationId: id, content: {method: 'sendTransaction', address, purpose: kind, content}},
    material: native ? {transactionSummary: summary, feeCeilingOs} : {createPreimage: operation, feeCeilingOs},
    originalRequest: {method: 'sendTransaction', params: [native ? transaction : {...envelope, profile: 'devnet-agreement', transaction}]},
  };
}

/** A saved SDK purchase whose delivery is complete and whose copy the buyer has read back. */
export const completed = (change = {}) => ({status: 'settled_verified', terms: {protocol: {}},
  state: {protocol: {stage: 'completed', bundle: {buyerCopyReadBack: true}}}, ...change});

/** Take the approval records of a purchase with Approval 1 to their end through the shipped transitions. */
export async function useUp(journal, owner, id, options, beforeClose = async () => {}) {
  const writes = ['anchor-create', 'payment'].map(kind => paidRequest(id, kind));
  await journal.updateApprovals(owner, section => writes.reduce((next, write) => addIntent(next, {purchaseId: id, slot: write.slot, kept: keptRequest(write)}),
    addBinding(section, {purchaseId: id, approval: 2, binding: approvalsOf(id, options).approval2})));
  await journal.updateApprovals(owner, section => writes.reduce((next, {slot}) => markIssued(next, {purchaseId: id, slot}), section));
  await beforeClose();
  const closedRevision = journal.liveView().revision + 1;
  await journal.updateApprovals(owner, section => [1, 2].reduce((next, approval) => closeSlots(next, {purchaseId: id, approval, closedRevision}), section));
}

/** End a stage in the ledger as an executed write does, keeping its price and fee charged. */
export const release = (ledger, id, stage) => {
  const key = reservationKey(id, stage);
  return ledger.settle(key, `${id}:${stage}`, ledger.keyed(key).remaining, {release: true});
};

/** Record, reserve, use, release and close one purchase. `stages` are the ones released, by `settle` or right in the ledger. */
export async function finish(w, owner, id, {padding = 0, stages = STAGES, reserve = true, settle, operation = completed()} = {}) {
  const options = {now: w.now, padding};
  await w.guard.recordApproval1(owner, approvalsOf(id, options).approval1);
  if (reserve) await w.lane.reserveForPurchase(owner, {purchaseId: id, priceOs: DEM, storageReserveOs: 2n * DEM});
  await useUp(w.journal, owner, id, options, async () => {
    if (reserve) for (const stage of stages) await (settle ? settle(owner, id, stage) : release(w.ledger, id, stage));
  });
  if (operation) w.operations.set(id, operation);
}

/**
 * Open the files in `dir` with a new journal, ledger, lane and guard. `now` can be moved. `asked` lists the purchases the guard looked up,
 * and `ledgerReads` counts whole reads of the ledger. `overrides` replaces parts of the journal the guard gets.
 */
export async function openWorld(dir, {fsImpl = fs, now = START, overrides = () => ({})} = {}) {
  const {keystore} = filesOf(dir);
  if (!fs.existsSync(keystore)) fs.writeFileSync(keystore, 'fixture');
  const w = {dir, now, asked: [], ledgerReads: 0, operations: new Map()};
  const clock = () => new Date(w.now), journal = createPurchaseJournal({keystorePath: keystore, fsImpl});
  await journal.open();
  const ledger = new SpendLedger(dir, 1_000_000n * DEM, clock);
  const counted = Object.assign(Object.create(ledger), {keyedAll() { w.ledgerReads++; return ledger.keyedAll(); }});
  const lane = createReservationLane({ledger: counted, journal, clock, isVerifiedEvidence: () => true, currentHistorySeq: () => 1});
  const guard = createApprovalGuard({
    journal: {...journal, ...overrides(journal)}, lane, guards: {effectsStoppedReason: () => null}, clock: {now: () => w.now}, monotonic: () => 0,
    admission: {bind: async () => {}, fences: {beforeSignature: async () => {}}},
    binding: await bindStdioTestnet({local, readAuthority}), currentLocal: () => local,
    readOperation(id) {
      w.asked.push(id);
      const operation = w.operations.get(id);
      return typeof operation === 'function' ? operation() : operation;
    },
    consumeApprovedSelection() {}, assertPayeeAllowed() {},
  });
  /** Settle through the lane: one saved intent, the ledger's release and the intent marked done. */
  async function settle(owner, purchaseId, stage) {
    await lane.bindReservedWrite(owner, {purchaseId, operationId: purchaseId, stage, reservedWriteId: stage === 'anchor' ? 'create-' + purchaseId : `dem-transfer:${purchaseId}:7`});
    await lane.settleStage(owner, {purchaseId, stage, settlementId: `${purchaseId}:${stage}`, outcome: {kind: 'executed', feeOs: BigInt(feeCeilingOs)},
      historySeq: 1, expectedRevision: journal.liveView().revision});
  }
  return Object.assign(w, {journal, ledger, lane, guard, settle});
}

/** Bring the journal file to exactly `bytes` with closed reservations of another purchase, which no check looks at. */
export async function fillTo(journal, bytes) {
  const row = length => ({stage: 'anchor', key: 'k'.repeat(length), purchaseId: 'filler', intentId: 'filler', state: 'closed-refused',
    parts: {priceOs: '0', networkFeeOs: '0', storageFeeOs: '0'}});
  await journal.read();
  await journal.update(document => {
    const rows = document.reservations ??= [];
    const left = () => bytes - Buffer.byteLength(JSON.stringify({...document, revision: document.revision + 1}));
    for (let count = Math.floor(left() / Buffer.byteLength(JSON.stringify(row(1000)))) - 1; count > 0; count--) rows.push(row(1000));
    rows.push(row(1));
    rows.at(-1).key = 'k'.repeat(1 + left());
  });
}

/** node:fs that kills this process right before its `step`-th call that opens, changes or syncs a file. */
function killBefore(step) {
  const impl = {...fs};
  let left = step;
  for (const name of ['openSync', 'writeSync', 'fsyncSync', 'renameSync', 'unlinkSync']) impl[name] = (...args) => {
    if (--left === 0) process.kill(process.pid, 'SIGKILL');
    return fs[name](...args);
  };
  return impl;
}

async function child(mode, dir, step) {
  const journal = createPurchaseJournal({keystorePath: filesOf(dir).keystore, fsImpl: mode === 'kill' ? killBefore(Number(step)) : fs});
  try {
    const moved = await journal.withLock(async owner => {
      if (mode === 'race') {
        process.send('locked');
        await once(process, 'message');
      }
      return journal.archiveApprovals(owner, () => true);
    });
    process.send({moved});
  } catch (error) { process.send({code: error.code}); }
  process.disconnect();
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await child(...process.argv.slice(2));
