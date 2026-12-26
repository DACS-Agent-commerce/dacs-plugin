// One buyer with two saved purchases over the real journal, spending ledger, reservation lane and approval guard, for tests of the wallet of a
// step. The network, the admission and the page's selection check are stand-ins, and `rig` opens the installed wallet over the same connection.
import assert from 'node:assert/strict';
import { canonicalize } from '@kynesyslabs/dacs';
import { PAID_WRITE_FEE_CEILING_OS } from '@kynesyslabs/dacs-client';
import { demosNetworkBindingId } from '@kynesyslabs/dacs-client/node-wallet';
import { assertTp1Binding, sellerSessionDelegationSigningBytes, TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
import { dirname } from 'node:path';
import { SpendLedger } from '../../dist/spend.js';
import { createApprovalGuard } from '../../src/approval-guard.mjs';
import { approvalBinding } from '../../src/approval-records.mjs';
import { createPurchaseJournal } from '../../src/journal.mjs';
import { createReservationLane } from '../../src/reservation-lane.mjs';
import { signedCreate } from '../buyer/signer-world.mjs';
import { createStepSessionRig } from './step-session.mjs';

/** 12:00 UTC, so that no expiry of a test crosses a day. */
export const START = 1_793_102_400_000;
export const DAY_MS = 86_400_000;
export const PURCHASE = 'pur_ABCDEFGHIJKLMNOP';
export const OTHER_PURCHASE = 'pur_ABCdef0123_-ABCD';
export const STORAGE_RESERVE_OS = 1_000_000_000n;
/** What the saved CREATE of each purchase cost. The rest of the installed limit is what a payment may cost. */
export const CREATE_COST_OS = 3_000_000_000n;
const AGENT = 'did:demos:agent:', RAIL = 'demos-native:DEM';

/** An amount in DEM, without trailing zeros. */
const demText = os => `${os / 1_000_000_000n}.${String(os % 1_000_000_000n).padStart(9, '0')}`.replace(/\.?0+$/, '');
const refusal = code => Object.assign(new Error(code), { code });
const deepFreeze = value => {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) Object.values(Object.freeze(value)).forEach(deepFreeze);
  return value;
};

/**
 * Create the world. `priceOs` is the price of both purchases, and `savedAs(operation)` answers what is saved for each of them.
 * - readOperation(id) is the saved purchase, with the fields that the approvals are made from beside it. An unknown ID throws.
 * - binding1(id), binding2(id, feeCeilingOs) and renewal(id, change) build what a caller hands to the three `open…` functions below. The fee limit
 *   of the second approval is the caller's, and the world never fills it in.
 * - openApproval1, openApproval2 and openReapproval record an approval under the live `owner` and require it to be open. The first of them
 *   reserves the purchase when it is not reserved yet.
 * - openStep(owner, {stages, ...}) registers a step and records no approval. Without stages it registers nothing.
 * - advance(ms, {counter}) moves the calendar and, unless `counter` is false, the process's own counter. `tick(ms)` moves only the counter.
 * - `stop(true)` stops the writes. `effects()` is what a refusal must leave alone: the journal, the ledger and the wallet counts.
 */
export async function createWalletForWorld(t, { priceOs = 1_000_000_000n, savedAs = operation => operation } = {}) {
  assert.ok(typeof priceOs === 'bigint' && priceOs > 0n, 'the price is a positive bigint');
  let now = START, elapsed = 0, isStopped = false;
  const clock = { now: () => now }, day = () => new Date(now);
  const guards = { effectsStopped: () => isStopped, effectsStoppedReason: () => isStopped ? 'kill' : null };
  const rig = createStepSessionRig(t, { clock, guards });
  const { keystorePath, expectedAddress: address, binding, currentLocal, purchase, jobId, seller, lookups } = await rig.prepare();

  const buyer = AGENT + address.slice(2).toLowerCase(), payee = '0x' + seller.slice(AGENT.length), { profile } = binding;
  const listingPin = { listingId: 'fixture-listing', version: 1, contentHash: 'a'.repeat(64) }, notBefore = START, expiresAt = START + 120_000;
  const firstKey = '4'.repeat(64);
  const payloadWith = sessionPublicKey => ({ version: '1', kind: 'seller-session-delegation', buyer, sessionPublicKey, seller, listingPin, jobId, notBefore, expiresAt, profile });
  const records = new Map([PURCHASE, OTHER_PURCHASE].map(id => [id, savedAs(deepFreeze({
    id, kind: 'purchase', purchaseId: id, operationId: id,
    terms: { ...purchase.terms, seller: { claim: seller, payee }, listing: listingPin, price: { amount: demText(priceOs), currency: 'DEM', amountOs: String(priceOs) }, rail: RAIL },
    state: { protocol: { ...purchase.state.protocol, sessionDelegation: { payload: payloadWith(firstKey) }, agreement: signedCreate(address, CREATE_COST_OS) } },
    jobId, address, buyer, seller, listingPin, challenge: purchase.state.protocol.challenge, payee, profile, notBefore, expiresAt,
    agreement: { priceOs: String(priceOs), payee, rail: RAIL, deadlineAt: expiresAt, parties: [{ role: 'buyer', primaryClaim: buyer }, { role: 'seller', primaryClaim: seller }] },
  }))]));
  const readOperation = id => { if (!records.has(id)) throw refusal('purchase_not_found'); return records.get(id); };

  const journal = createPurchaseJournal({ keystorePath });
  await journal.open();
  const capOs = 2n * (priceOs + STORAGE_RESERVE_OS + 2n * BigInt(PAID_WRITE_FEE_CEILING_OS));
  const ledger = new SpendLedger(dirname(keystorePath), capOs, day), lane = createReservationLane({ ledger, journal, clock: day });

  const issued = new WeakSet();
  const observeNetwork = async () => {
    if (isStopped) throw refusal('writes_stopped');
    await assertTp1Binding(binding, currentLocal());
    if (isStopped) throw refusal('writes_stopped');
    const { network, chainIdentity, pinVersion } = TP1_APPROVED_IDENTITY_RECORD, { endpoint, transportAuthority, connectionId } = currentLocal();
    const record = deepFreeze({ bindingVersion: 'dacs-demos-network-binding/v1', network, chainIdentity, pinVersion, endpoint, transportAuthority, connectionId,
      bindingId: demosNetworkBindingId({ network, chainIdentity, pinVersion, endpoint, transportAuthority }), observedAt: now, expiresAt: now + 10_000,
      source: { kind: 'block-zero-hash', blockNumber: 0, blockHash: chainIdentity, fallbackDocumentation: null } });
    issued.add(record);
    return record;
  };
  const admission = { bind: observeNetwork, fences: { async beforeSignature(saved) {
    if (!issued.has(saved) || now >= saved.expiresAt) throw refusal('network_record_invalid');
    const fresh = await observeNetwork();
    if (now >= saved.expiresAt) throw refusal('network_record_invalid');
    return fresh;
  } } };

  const selections = new Map();
  const snapshot = ({ purchaseId, operationId, payload, message }) => canonicalize({ purchaseId, operationId, payload, message, sessionPublicKey: payload.sessionPublicKey });
  /** Use up one selection. It is voided before comparison and must be unused, unexpired and for exactly this renewal. */
  function consumeApprovedSelection(selection, { payload, message, sessionPublicKey, purchaseId, operationId }) {
    const kept = selections.get(selection);
    selections.delete(selection);
    const isRight = kept && now < kept.expiresAt && !isStopped && kept.text === canonicalize({ purchaseId, operationId, payload, message, sessionPublicKey });
    if (!isRight) throw refusal('approval_selection_invalid');
  }
  function issueSelection(approved) {
    const selection = Object.freeze({});
    selections.set(selection, { text: snapshot(approved), expiresAt: approved.expiresAt });
    return selection;
  }
  const payeeChecks = [];
  const guard = createApprovalGuard({ journal, lane, guards, admission, clock, monotonic: () => elapsed, uptime: () => 0, binding, currentLocal, isSimulated: () => false, readOperation, consumeApprovedSelection,
    assertPayeeAllowed(asked) { payeeChecks.push(asked); if (asked !== payee) throw refusal('purchase_payee_not_allowed'); } });
  t.after(() => guard.close());

  const only = (source, names) => Object.fromEntries(names.map(name => [name, source[name]]));
  const SCOPE = ['purchaseId', 'operationId', 'buyer', 'seller', 'listingPin', 'jobId', 'address'];
  const binding1 = id => ({ ...only(readOperation(id), [...SCOPE, 'agreement']), expiresAt: START + 90_000 });
  const binding2 = (id, feeCeilingOs) => ({ ...only(readOperation(id), [...SCOPE, 'payee', 'challenge']), priceOs: readOperation(id).agreement.priceOs, feeCeilingOs, expiresAt: START + 60_000 });
  async function renewal(id, { sessionPublicKey = '3'.repeat(64), ...change } = {}) {
    assert.ok(![firstKey, buyer.slice(AGENT.length), seller.slice(AGENT.length)].includes(sessionPublicKey), 'the renewed key is a new one');
    const payload = { ...payloadWith(sessionPublicKey), ...change }, before = { jobs: lookups.jobs.length, claims: lookups.claims.length };
    const bytes = await sellerSessionDelegationSigningBytes(payload, binding, currentLocal());
    assert.ok(lookups.jobs.slice(before.jobs).includes(payload.jobId) && lookups.claims.slice(before.claims).includes(payload.seller), 'the renewal asked for this job and seller itself');
    return { bytes, input: { purchaseId: id, operationId: id, payload, message: bytes.toString('utf8'), expiresAt: START + 30_000 } };
  }

  const isReserved = purchaseId => journal.liveView().reservations.some(row => row.purchaseId === purchaseId);
  async function openApproval1(owner, input) {
    const { purchaseId } = input;
    if (!isReserved(purchaseId)) await lane.reserveForPurchase(owner, { purchaseId, priceOs, storageReserveOs: STORAGE_RESERVE_OS });
    const saved = await guard.recordApproval1(owner, approvalBinding({ approval: 1, binding: input }));
    guard.requireOpenApproval({ purchaseId, approval: 1 });
    return saved;
  }
  async function openApproval2(owner, input) {
    const { purchaseId } = input;
    await openApproval1(owner, binding1(purchaseId));
    const saved = await guard.recordApproval2(owner, approvalBinding({ approval: 2, binding: input }));
    guard.requireOpenApproval({ purchaseId, approval: 2 });
    return saved;
  }
  async function openReapproval(owner, input) {
    const { purchaseId } = input;
    await openApproval1(owner, binding1(purchaseId));
    const approvedSelection = issueSelection(input), before = { jobs: lookups.jobs.length, claims: lookups.claims.length };
    const saved = await guard.recordReapproval(owner, { ...input, approvedSelection });
    assert.ok(lookups.jobs.slice(before.jobs).includes(jobId) && lookups.claims.slice(before.claims).includes(seller), 'the guard asked for this job and seller itself');
    guard.requireOpenApproval({ purchaseId, approval: 'R' });
    return saved;
  }
  function openStep(owner, { stages, purchaseId = PURCHASE, operationId = purchaseId }) {
    if (!stages.length) return { registration: null, stillCovers: undefined };
    const registration = lane.registerStep(owner, { operationId, purchaseId, stages });
    return { registration, stillCovers: stage => registration.stillCovers(stage) };
  }

  const advance = (ms, { counter = true } = {}) => {
    assert.ok(!counter || ms >= 0, 'the monotonic counter does not move backwards');
    now += ms;
    if (counter) elapsed += ms;
  };
  return { journal, ledger, lane, guard, clock, guards, rig, readOperation, issueSelection, payeeChecks, binding, currentLocal, address, priceOs,
    runLocked: fn => journal.withLock(fn), binding1, binding2, renewal, openApproval1, openApproval2, openReapproval, openStep,
    advance, tick: ms => { assert.ok(ms >= 0, 'the monotonic counter does not move backwards'); elapsed += ms; }, stop: stopped => { isStopped = stopped; },
    effects: async () => ({ journal: JSON.stringify(await journal.read()), spent: ledger.spentToday(), ...rig.counts() }) };
}
