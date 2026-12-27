// The shipped opener of a step's wallet over the real journal, ledger, lane, guard and installed client, with one saved purchase that can be
// paid. Only the node is scripted. The wallet's owner, journal, keystore and readers are the ones the guard was built with.
import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { PAID_WRITE_FEE_CEILING_OS, paymentFeeCeilingOs } from '@kynesyslabs/dacs-client';
import { TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
import { createCloser } from '../../src/composition-close.mjs';
import { createWalletFor } from '../../src/wallet-for.mjs';
import { entry } from './keystore-entry-hook.mjs';
import { createWalletForWorld, PURCHASE } from './wallet-for-world.mjs';

// The hook has to be in place before this module is loaded.
export const stepWallet = await import('../../src/step-wallet.mjs');
export { entry };
export const STEP_MS = 10_000;

/** Count the wallet key's transaction signatures. `after()` runs right after each one, before the wallet goes on. */
async function countSignatures(t) {
  const { Demos } = await import('@kynesyslabs/demosdk/websdk'), signing = new AsyncLocalStorage(), key = Object.getPrototypeOf(new Demos().crypto), counter = { made: 0, after: null };
  const { sign: signTransaction } = Demos.prototype, { sign } = key;
  t.mock.method(Demos.prototype, 'sign', function scoped(...args) { return signing.run(true, () => Reflect.apply(signTransaction, this, args)); });
  t.mock.method(key, 'sign', function counted(...args) {
    const signature = Reflect.apply(sign, this, args);
    if (signing.getStore()) { counter.made++; counter.after?.(); }
    return signature;
  });
  return counter;
}

/**
 * Create the world. `inputs` replaces inputs of the opener, and `saved` has the options of the saved purchases (`priceOs`, `savedAs`).
 * - open(owner, step) is the opener itself and walletFor(owner, step) the function a step frame calls. `trace` has each check of a pass as
 *   `guard:phase` or `reservation`, and `save:phase` where the pass waits for the guard's save. While `lane.unbound` is true, walletFor's lane alone says that a stage is not bound.
 * - openStep(owner, more) registers a step under Approval 1 and opens its wallet, and register(owner, options) only registers one. `step(more)` are
 *   the step's own fields.
 * - payStep(owner, options) opens a payment step up to its permit. `claim()`, `check()` and `request()` are what a caller does inside its pass,
 *   and `send()` does them in one pass. `limitOs` is the fee limit of the approval and the preview, `stepLimitOs` the one of the step. `amountOs` and
 *   `to` are what the payment itself names, beside an approval that stays. With `last: 'open'` nothing is prepared: a caller does that with `names`,
 *   `material` and `originalRequest`.
 * - pay(owner) sends one payment. `counts()` are the openings, signatures, confirms and broadcasts so far, and `slot(owner)` how the write is saved.
 */
export async function createProductionOpenerWorld(t, { inputs = {}, saved } = {}) {
  const world = await createWalletForWorld(t, saved), { opening: { node, ...opening } } = await world.rig.prepare(), signatures = await countSignatures(t);
  Object.assign(entry, { calls: [], compositions: [], passes: [], closed: [], opened: null, closing: null, asking: null, wallet: null });
  const LIMIT = paymentFeeCeilingOs(world.readOperation(PURCHASE), PAID_WRITE_FEE_CEILING_OS), fees = { calls: [], limitOs: LIMIT }, reads = [], trace = [], lane = { unbound: false };
  const given = { ...opening, stopped: () => world.guards.effectsStopped(), clock: world.clock, closer: createCloser({ exit: () => assert.fail('unexpected exit') }), router: stepWallet.createStepBoundaryRouter(),
    stepFeeCeilings(asked) { fees.calls.push(asked); return { sessionCeilingOs: fees.limitOs, passCeilingOs: fees.limitOs }; },
    readOperation(id) { reads.push(id); return world.readOperation(id); }, ...inputs };
  const open = stepWallet.createStepSessionOpener(given);
  const guard = { ...world.guard, startSending(input) { trace.push(`save:${input.phase}`); return world.guard.startSending(input); }, finalCheck(input) { trace.push(`guard:${input.phase}`); return world.guard.finalCheck(input); } };
  const walletFor = createWalletFor({ guard, openStepSession: open, lane: { ...world.lane, egressAllowed(request) {
    trace.push('reservation');
    if (lane.unbound) throw Object.assign(new Error('purchase_reservation_unbound'), { code: 'purchase_reservation_unbound' });
    return world.lane.egressAllowed(request);
  } } });
  t.after(() => given.closer.close?.());

  const step = (more = {}) => ({ purchaseId: PURCHASE, operationId: PURCHASE, priceOs: world.priceOs, stages: ['anchor'], deadlineAt: world.clock.now() + STEP_MS, approval: 1,
    approve: world.guard.approve, startSending: world.guard.startSending, synchronousChecks: [world.guard.finalCheck, () => {}], ...more });
  async function openStep(owner, more) {
    await world.openApproval1(owner, world.binding1(PURCHASE));
    const { registration, stillCovers } = world.openStep(owner, { stages: ['anchor'] });
    return { registration, stillCovers, wallet: await walletFor(owner, step({ stillCovers, ...more })) };
  }

  const names = { purchaseId: PURCHASE, approval: 2, kind: 'payment', operationId: PURCHASE }, { network, chainIdentity, pinVersion } = TP1_APPROVED_IDENTITY_RECORD;
  const bindPayment = owner => world.lane.bindReservedWrite(owner, { purchaseId: PURCHASE, operationId: PURCHASE, stage: 'payment', reservedWriteId: `dem-transfer:${world.address}:1` });
  /** The purchase's entry as the start leaves it. */
  const writeEntry = owner => world.journal.updateUnderOwner(owner, document => {
    const { payee, agreement: { priceOs } } = world.readOperation(PURCHASE);
    document.entries[PURCHASE] = { payment: 'approved', agreementAnchor: 'done', termsHash: 'a'.repeat(64), state: 'started', reservation: PURCHASE, payee, amountOs: priceOs, feeCeilingOs: PAID_WRITE_FEE_CEILING_OS };
  });
  function paymentRequest(to, amountOs) {
    return { method: 'sendTransaction', params: [{ content: { type: 'native', from: world.address, to, amount: amountOs, data: ['native', { nativeOperation: 'send', args: [to, amountOs] }],
      nonce: node.nonce + 1, timestamp: world.clock.now(), transaction_fee: { network_fee: 0, rpc_fee: 0, additional_fee: 0, rpc_address: null } }, signature: null, hash: '', status: '', blockNumber: null }] };
  }
  /** What the buyer signs to approve the payment. The saved purchase of this world has no terms hash, so its challenge names none. */
  function challenge() {
    const { seller, listingPin: { listingId, version, contentHash }, challenge: saved, payee, terms: { price } } = world.readOperation(PURCHASE);
    return { ...saved, purpose: 'approve-purchase', address: world.address, expiresAt: new Date(world.clock.now() + 60_000).toISOString(), binding: { operation: PURCHASE, seller, payee, amount: `${price.amount} DEM`, 'amount-os': price.amountOs, listing: `${listingId}@v${version}`, 'listing-hash': contentHash } };
  }
  async function payStep(owner, { limitOs = LIMIT, stepLimitOs = limitOs, bind = true, last = 'permit', to = world.readOperation(PURCHASE).payee, amountOs = String(world.priceOs) } = {}) {
    fees.limitOs = stepLimitOs;
    await world.openApproval2(owner, { ...world.binding2(PURCHASE, limitOs), challenge: challenge() });
    assert.equal(JSON.parse(world.journal.approvalView(owner).approvals[PURCHASE][2].binding).feeCeilingOs, limitOs, 'the approval holds the limit of this step');
    const { stillCovers } = world.openStep(owner, { stages: ['payment'] });
    if (bind) await bindPayment(owner);
    await writeEntry(owner);
    const deadlineAt = world.clock.now() + STEP_MS;
    world.guard.startPaymentClock(owner, PURCHASE);
    const guarded = world.guard.beginStep(owner, { purchaseId: PURCHASE, operationId: PURCHASE, deadlineAt, approval: 2, stillCovers });
    const wallet = await walletFor(owner, { ...step({ stages: ['payment'], approval: 2, deadlineAt }), stillCovers });
    const originalRequest = paymentRequest(to, amountOs);
    const material = { feeCeilingOs: limitOs, transactionSummary: { from: world.address, to, amountOs, network, networkBinding: { network, chainIdentity, pinVersion, ...world.currentLocal() } } };
    const paid = { wallet, guarded, stillCovers, names, material, originalRequest, permit: undefined,
      async record() {
        const { content, prepared } = await wallet.preparePaidWrite(originalRequest, { feeCeilingOs: limitOs });
        await world.guard.recordPreparedWrite(owner, { ...names, content, material, originalRequest });
        paid.permit = await wallet.authorizePaidWrite(prepared, content);
      },
      claim: () => world.guard.claimPreparedWrite(owner, names),
      check: () => world.guard.finalCheck({ phase: 'sign' }),
      request: () => wallet.request(originalRequest, { paidApproval: paid.permit }),
      send: ({ claim = true } = {}) => wallet.runStep(async () => { if (claim) { await paid.claim(); paid.check(); } return paid.request(); }) };
    if (last === 'permit') await paid.record();
    return paid;
  }
  async function pay(owner, options) {
    const paid = await payStep(owner, options), answer = await paid.send();
    assert.equal(answer.success, true, JSON.stringify(answer.error));
    return paid;
  }
  function slot(owner) {
    const { entries, revision } = world.journal.liveView();
    return { write: world.journal.approvalView(owner).useIntents[PURCHASE]?.['2:payment']?.writeState, entry: entries[PURCHASE]?.payment, revision };
  }
  /** Every coded reason behind a refused answer, from the wallet's own words down to what a check threw. */
  function reasons(answer) {
    const codes = [answer.error?.code];
    for (let error = entry.compositions.at(-1).internalCauseOf(answer); error; error = error.cause) codes.push(error.code);
    return codes;
  }
  return { ...world, register: world.openStep, node, inputs: given, owner: opening.owner, opening, LIMIT, fees, reads, trace, unbind: () => { lane.unbound = true; }, signatures, open, walletFor, step, openStep, payStep, pay, bindPayment, slot, reasons,
    counts: () => ({ opened: entry.calls.length, signatures: signatures.made, confirms: node.confirms, broadcasts: node.broadcasts }) };
}
