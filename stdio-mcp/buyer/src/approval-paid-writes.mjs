// The two writes of a purchase that cost money: the Agreement's anchor CREATE under Approval 1 and the payment under
// Approval 2. Each is recorded from the preview the buyer saw, claimed once right before the wallet request, and from
// then on only read back.
import {canonicalize, contentHash, fixedPriceAgreementLogicalAddress, sha256Hex} from '@kynesyslabs/dacs';
import {PAID_WRITE_FEE_CEILING_OS, paymentFeeCeilingOs} from '@kynesyslabs/dacs-client';
import {nativeWalletLaneKey} from '@kynesyslabs/dacs-client/wallet/effect-history';
import {keylessAgreementProfile} from '@kynesyslabs/dacs-client/node-wallet';
import {assertStorageCreatePayload, DACS_STORAGE_MAX_BYTES, storageFeeOs} from '../dist/storage_tx.js';
import {beforeKey, endClaim, keptRequest, markIssued, MAX_CREATE_DATA_BYTES, previewBehind, readKeptRequest, replaceStaleIntent, requireTextSizes, stageOf} from './approval-records.mjs';
import {requireRoom} from './journal.mjs';
import {readForWrite} from './purchase-gates.mjs';

const BAD_MATERIAL = 'approval_material_invalid';
const BAD_RECORD = 'approval_intent_invalid';
const CONFLICT = 'purchase_journal_conflict';
const ISSUED = 'approval_write_issued';
const SPENT = 'approval_write_spent';
const refusedBeforeKey = code => ['paid_approval_mismatch', 'paid_approval_height'].includes(code);
const FEE_CEILING_OS = BigInt(PAID_WRITE_FEE_CEILING_OS);
const CONTENT_HASH_PROFILE = 'SDK CF-1 signed scope (top-level signature/signatures omitted)';
const DEM_AMOUNT = /^(0|[1-9][0-9]*)(?:\.([0-9]{1,9}))?$/;
const RECORD_MEMBERS = ['content', 'material', 'originalRequest'];

const TRANSACTION = ['type', 'from', 'to', 'amount', 'data', 'nonce', 'timestamp', 'transaction_fee'];
const DEBIT = ['sellerAmountDem', 'sdkGasDem', 'networkFeeDem', 'rpcFeeDem', 'additionalFeeDem', 'totalDem', 'totalOs', 'note'];
const DETAILS = ['action', 'debit', 'network', 'networkBinding', 'evidence', 'sending', 'nonce', 'nonceSource', 'observedNonce', 'feeCeilingOs'];
/** What the wallet's preview of each write looks like, member by member. */
export const WRITES = {
  'anchor-create': {
    approval: 1, action: 'immutable DACS storage anchor CREATE', nonceSource: 'anchor-plan-plus-chain',
    transaction: [...TRANSACTION, 'network', 'chainIdentity'], debit: [...DEBIT, 'storageFeeDem'],
    details: [...DETAILS, 'kind', 'artifactKind', 'jobId', 'owner', 'wallet', 'logicalAddress', 'storageAddress', 'programName', 'contentHash',
      'contentHashProfile', 'envelopeHash', 'storageBytes', 'exactStorageBytes', 'exactCreate', 'timestamp', 'chainIdentity'],
  },
  payment: {
    approval: 2, action: 'native DEM transfer', nonceSource: 'prepared-native-plus-chain',
    transaction: TRANSACTION, debit: DEBIT, details: [...DETAILS, 'from', 'to', 'amountOs', 'amountDem'],
  },
};
if (MAX_CREATE_DATA_BYTES !== DACS_STORAGE_MAX_BYTES) throw new Error('the approval records and the storage checks bound CREATE data differently');

export const hasExactly = (value, names) => Object.keys(value).length === names.length && names.every(name => Object.hasOwn(value, name));
const isCount = value => Number.isSafeInteger(value) && value >= 0;
/** The preview determines whether its exact field list includes a block height. */
export function hasWriteDetails(shown, write) {
  if (!Object.hasOwn(shown, 'referenceBlock')) return hasExactly(shown, write.details);
  return hasExactly(shown, [...write.details, 'referenceBlock']) && isCount(shown.referenceBlock) && !Object.is(shown.referenceBlock, -0);
}

/** A DEM amount as the wallet writes it, in OS. Any other text throws. */
function osOfDem(text) {
  const [, whole, fraction = ''] = DEM_AMOUNT.exec(text);
  return BigInt(whole + fraction.padEnd(9, '0'));
}
/** Whether a write may name this fee limit. The approval records accept only canonical positive amounts, so the upper bound is left to check. */
export const withinFeeCeiling = limitOs => BigInt(limitOs) <= FEE_CEILING_OS;
/**
 * Whether this is the limit that the SDK gives the payment of a saved purchase: what its signed CREATE left of the installed one. The SDK's own
 * refusal, when too little is left or the cost of the CREATE cannot be read, passes unchanged.
 */
export const isPaymentLimit = (operation, limitOs) => limitOs === paymentFeeCeilingOs(operation, PAID_WRITE_FEE_CEILING_OS);
/** The parts add up to the total, and what is left after the approved amount is a fee within the write's own limit. */
function debitCovers({note, totalDem, totalOs, ...parts}, amountOs, limitOs) {
  const total = Object.values(parts).reduce((sum, part) => sum + osOfDem(part), 0n), feeOs = total - amountOs;
  return typeof note === 'string' && totalOs === String(total) && osOfDem(totalDem) === total && feeOs >= 0n && feeOs <= BigInt(limitOs);
}
/** The transaction carries nothing beyond what the wallet's own planner writes, and proposes no fee of its own. */
function plainTransaction({content}, names, address) {
  const {from_ed25519_address: sender = address, ...rest} = content, {rpc_address: relay, ...fees} = content.transaction_fee;
  return hasExactly(rest, names) && sender === address && content.from === address && relay === null &&
    hasExactly(fees, ['network_fee', 'rpc_fee', 'additional_fee']) && Object.values(fees).every(fee => fee === 0 || fee === '0');
}

/**
 * Create the paid half of the approval guard from the guard's own functions. Only `createApprovalGuard` calls this.
 * - record(owner, input) and refresh(owner, input) resolve {revision} once the previewed write reads back as `approved`.
 * - claim(owner, input) resolves {revision} once it reads back as `issued`, an order record as `claimed`. Only withdraw undoes a claim, and only of
 *   a payment. A payment first gets room by moving finished approvals, and refuses purchase_history_full, still `approved`, when the rest of its
 *   purchase does not fit.
 * - startSending({phase}) resolves once a claimed order record reads back as `issued`. It does nothing for a payment or a signature.
 * - withdraw(owner, {...input, refusal}) resolves {revision} once this step's claim of a payment reads back as `approved` again. It needs two
 *   proofs that nothing was signed. The wallet's gate asks finalCheck right before the key, and no such check passed since the claim, or only
 *   one or two sign checks did and the wallet then refused before the key (`refusal` is paid_approval_mismatch or paid_approval_height).
 *   Under the wallet lane lock there must be no transfer claim and the journal must match its snapshot plus, at most, the client's
 *   uncalled record for this payment key. Otherwise it refuses approval_write_unclaimed or approval_write_unproven and the claim stays.
 *   The next claim needs a refresh first.
 * - checkClaimed(step, open, phase) throws unless the step claimed its write, its state fits the phase and nothing was saved since.
 * - read(owner, selector) returns the frozen {operationId, content, originalRequest, writeState} of an open write, with claimTried when a saved payment cannot be taken over.
 * Every refusal throws a coded error and grants nothing.
 */
export function createPaidWrites({
  journal, binding, currentStep, stored, checkNow, checkCovered, checkNetwork, commit, insertIntent, makeRoom, approvedOperation, agreementMessage,
  challengeApproved, refuse, demand, same, matches, walletRows,
}) {
  /** The network declaration a CREATE carries, taken from the bound transport and never from the payload. It does not hold the origin. */
  const {transportBinding: declared} = keylessAgreementProfile({binding, publicOrigin: new URL(binding.local.endpoint).origin});
  const {network, chainIdentity, pinVersion, endpoint, transportAuthority} = declared;
  /** A CREATE transfers nothing itself and goes to the address its own data names, on the bound network. */
  const onlyCreates = ({content: {to, amount, data: [, create], ...named}}) =>
    amount === 0 && to === create.storageAddress && matches(declared, named, ['network', 'chainIdentity']);

  /** What each write must agree on with the approval, the saved purchase and the bound network. */
  const TERMS = {
    'anchor-create'({shown, material: {createPreimage: create}, approved, operation}) {
      const {plan} = operation.state.protocol.planned, {address, buyer, jobId} = approved, logicalAddress = fixedPriceAgreementLogicalAddress(jobId);
      assertStorageCreatePayload(create, {
        deployer: address, logicalAddress, nonce: shown.nonce, contentHash: plan.agreementHash, envelopeHash: shown.envelopeHash,
        sizeBytes: shown.storageBytes, maxFeeOs: FEE_CEILING_OS, networkBinding: declared, contentHashOf: contentHash,
        envelopeHashOf: data => sha256Hex(canonicalize(data)),
      });
      const storageOs = storageFeeOs(create.data), {storageAddress, programName} = create;
      const expected = {jobId, owner: buyer, wallet: address, logicalAddress, storageAddress, programName, contentHash: plan.agreementHash,
        contentHashProfile: CONTENT_HASH_PROFILE, chainIdentity, networkBinding: declared};
      return agreementMessage(plan, approved) && matches(expected, shown, Object.keys(expected)) && same(JSON.parse(shown.exactCreate), create) &&
        same(JSON.parse(shown.exactStorageBytes), create.data) && osOfDem(shown.debit.sellerAmountDem) === 0n &&
        osOfDem(shown.debit.storageFeeDem) === storageOs && debitCovers(shown.debit, storageOs, shown.feeCeilingOs);
    },
    payment({shown, approved, operation, connectionId}) {
      const {address, payee, priceOs, challenge} = approved, price = BigInt(priceOs);
      const expected = {from: address, to: payee, amountOs: priceOs,
        networkBinding: {network, chainIdentity, pinVersion, endpoint, transportAuthority, connectionId}};
      return challengeApproved(challenge, operation, approved) && matches(expected, shown, Object.keys(expected)) &&
        osOfDem(shown.amountDem) === price && osOfDem(shown.debit.sellerAmountDem) === price &&
        debitCovers(shown.debit, price, approved.feeCeilingOs);
    },
  };

  /** Run one comparison. A failure inside it, a missing member included, refuses with `code`. */
  function requireMatch(code, compare) {
    let result;
    try { result = compare(); } catch (cause) { refuse(code, cause); }
    demand(result, code);
    return result;
  }
  /** Before a payment is recorded, refreshed or claimed: its approval still holds exactly the limit that the CREATE left. Reading one back needs no limit. */
  function checkLimit({purchaseId, approval}, approved) {
    if (approval !== 2) return;
    const operation = requireMatch(BAD_MATERIAL, () => approvedOperation(purchaseId, approved));
    demand(isPaymentLimit(operation, approved.feeCeilingOs), BAD_MATERIAL);
  }
  /** Compare a complete write with the approval, the saved purchase and the bound network. */
  function checkWrite({purchaseId, approval, kind}, {content: {address, content: shown}, material, originalRequest}, approved, connectionId) {
    const write = WRITES[kind];
    requireMatch(BAD_RECORD, () => {
      const [request] = originalRequest.params, transaction = approval === 2 ? request : request.transaction;
      return plainTransaction(transaction, write.transaction, approved.address) && (approval === 2 || onlyCreates(transaction));
    });
    requireMatch(BAD_MATERIAL, () => address === approved.address && hasWriteDetails(shown, write) && hasExactly(shown.debit, write.debit) &&
      shown.action === write.action && shown.nonceSource === write.nonceSource && shown.network === network &&
      ['evidence', 'sending'].every(name => typeof shown[name] === 'string') &&
      // The SDK gives each write its own limit. A payment's was approved with it, and a CREATE's came with its request.
      shown.feeCeilingOs === material.feeCeilingOs && withinFeeCeiling(shown.feeCeilingOs) &&
      (approval === 1 || shown.feeCeilingOs === approved.feeCeilingOs) &&
      TERMS[kind]({shown, material, approved, operation: approvedOperation(purchaseId, approved), connectionId}));
  }

  /** Every check of a method's scope. The input may hold only `members` besides it. */
  function open(owner, {purchaseId, approval, kind, operationId, ...others}, members = []) {
    demand(Object.hasOwn(WRITES, kind ?? '') && WRITES[kind].approval === approval && Object.keys(others).every(name => members.includes(name)),
      'approval_write_unknown');
    const step = currentStep(), stage = stageOf(kind), {approved, slots} = checkNow(step, stage);
    demand(owner === step.owner, 'purchase_lane_owner_required');
    demand(purchaseId === step.purchaseId && operationId === step.operationId && approval === step.approval, 'approval_binding_invalid');
    checkLimit(step, approved);
    return {step, stage, slot: `${approval}:${kind}`, approved, slots, selector: {purchaseId, approval, kind}};
  }
  /** Copy the caller's objects before the first await, so later changes to them have no effect, and compare the copy. */
  function checkedCopy({slot, selector, ...scope}, {operationId, content, material, originalRequest}) {
    requireMatch(BAD_RECORD, () => originalRequest.method === 'sendTransaction' && originalRequest.params.length === 1 && hasExactly(originalRequest, ['method', 'params']));
    const kept = keptRequest({slot, request: {method: 'preparedWrite', operationId, content}, material, originalRequest});
    requireTextSizes(selector.kind, {request: kept.request, originalRequest: kept.originalRequest, ...kept.material});
    const texts = Object.entries(kept.material).map(([name, text]) => [name, JSON.parse(text)]);
    const copy = {content: JSON.parse(kept.request).content, material: Object.fromEntries(texts), originalRequest: JSON.parse(kept.originalRequest)};
    const check = ({approved}) => {
      checkWrite(selector, copy, approved, binding.local.connectionId);
      checkLimit(selector, approved);
    };
    check(scope);
    return {kept, check};
  }
  /** Require the stored write to be exactly this one, in this state and at this revision. */
  function readBack(owner, {step, selector}, kept, writeState, revision) {
    const saved = readKeptRequest(journal.approvalView(owner), selector);
    demand(journal.liveView().revision === revision && saved.writeState === writeState && saved.bindingHash === step.bindingHash &&
      matches(saved, kept, ['requestHash', 'materialHashes', 'originalRequestHash']), CONFLICT);
  }

  /** Look at the network once more, check everything again, save the previewed write and require it to read back. */
  async function save(owner, scope, {kept, check}, write, isTaken = false) {
    const {step, stage, slot, selector: {purchaseId}} = scope;
    await makeRoom(owner, purchaseId);
    const {revision} = journal.liveView();
    await checkNetwork(step);
    const now = checkNow(step, stage);
    demand(now.slots[slot]?.requestHash === scope.slots[slot]?.requestHash, SPENT);
    demand(journal.liveView().revision === revision, CONFLICT);
    check(now);
    const saved = await write({purchaseId, slot, kept});
    // The wallet's handle is used up by a permit, so the same bytes again would be a second write and not a repeat.
    // A kept payment that this step takes over had no claim, so its bytes may be the same.
    demand(!saved.unchanged || isTaken, SPENT);
    readBack(owner, scope, kept, 'approved', saved.revision);
    check(checkNow(step, stage));
    step.paid = {slot, stage, kept, check, claimTried: false, claimRevision: null, savedRevision: null, recorded: null, passed: [], isWithdrawn: false, withdrawnReason: null};
    return {revision: saved.revision};
  }
  async function record(owner, input) {
    const scope = open(owner, input, RECORD_MEMBERS);
    return save(owner, scope, checkedCopy(scope, input), intent => insertIntent(owner, intent));
  }

  /** Require the write this very step recorded, before any claim of it. */
  function unclaimed({step: {paid}, slot}) {
    demand(paid?.slot === slot, SPENT);
    demand(!paid.claimTried, ISSUED);
    return paid;
  }
  /** Keep each payment attempt on this connection until the journal proves it ended before issue. */
  const triedClaims = new Map();
  function paymentClaimFailure(purchaseId) {
    const marker = triedClaims.get(purchaseId);
    if (marker) return marker.held ? 'held' : null;
    const step = currentStep();
    return step?.purchaseId === purchaseId && step.paid?.claimTried ? 'unclaimed' : null;
  }
  /**
   * Whether the stored payment was approved in an earlier step, of this process or of one before it, and has no claim. A claim is saved before
   * the wallet is asked, as `issued`, and is taken back only with proof, so nothing was signed for it. An unresolved attempt stays held.
   * An order record is never taken over. The stored preview itself stays unusable until it is refreshed here.
   * Refresh and claim preserve no clock across a restart. Signing requires the original process's start time or refuses with unavailable.
   */
  function isKeptUnclaimed(owner, {slots, slot, selector}) {
    if (slots[slot]?.writeState !== 'approved') return false;
    return read(owner, selector).content.content.networkBinding.connectionId !== undefined && !triedClaims.has(selector.purchaseId);
  }
  async function refresh(owner, input) {
    const scope = open(owner, input, RECORD_MEMBERS), isTaken = !scope.step.paid && isKeptUnclaimed(owner, scope);
    if (!isTaken) unclaimed(scope);
    // Withdrawing a claim proves no signature, but cannot give a new step the client's one-time wallet guard.
    else demand(approvedOperation(scope.selector.purchaseId, scope.approved).state?.protocol?.nativePaymentLaneIssued !== true, SPENT);
    let preview;
    // A preview that does not match the approval is another write than the recorded one.
    try { preview = checkedCopy(scope, input); } catch (cause) { refuse(SPENT, cause); }
    const keptSlot = scope.slots[scope.slot];
    demand(keptSlot, SPENT);
    demand(!previewBehind(JSON.parse(keptSlot.request).content.content, JSON.parse(preview.kept.request).content.content), BAD_RECORD);
    const shown = JSON.parse(preview.kept.request).content.content;
    const isWithdrawnSame = Boolean(scope.step.paid?.isWithdrawn) && (!Object.hasOwn(shown, 'referenceBlock') || refusedBeforeKey(scope.step.paid.withdrawnReason));
    return save(owner, scope, preview, intent => commit(owner, section => replaceStaleIntent(section, intent), intent.purchaseId), isTaken || isWithdrawnSame);
  }

  /** Mark a payment and its purchase entry in one save, so that a stop can never leave one mark without the other. */
  async function issuePayment(owner, purchaseId, issue, marker) {
    const {revision} = await journal.updateUnderOwner(owner, document => {
      const {approvals, useIntents, entries} = document;
      Object.assign(document, issue({approvals, useIntents}));
      demand(Object.hasOwn(entries, purchaseId) && entries[purchaseId].payment === 'approved', 'purchase_journal_write_refused');
      entries[purchaseId].payment = 'issued';
      document.active = purchaseId;
      // Its result, a stop, an unknown result and a renewal must all still find room once it may be out.
      requireRoom(document, purchaseId);
      marker.issuing = true;
    });
    const saved = await readForWrite(journal, true);
    demand(saved.revision === revision && saved.active === purchaseId && saved.entries[purchaseId].payment === 'issued'
      && saved.useIntents[purchaseId]?.['2:payment']?.writeState === 'issued', CONFLICT);
    return {revision};
  }
  async function claim(owner, input) {
    const step = currentStep(), paid = step?.paid;
    if (paid?.stage !== 'payment') return attempt(owner, input);
    // Only a fresh preview can start another attempt after withdrawal.
    if (paid.isWithdrawn) { open(owner, input); refuse(SPENT); }
    const {purchaseId} = step, previous = triedClaims.get(purchaseId), first = !previous && !paid.claimTried;
    const marker = {issuing: false, held: previous?.held ?? false};
    const payment = input?.kind === 'payment' && input.purchaseId === purchaseId && input.operationId === step.operationId && input.approval === 2;
    triedClaims.set(purchaseId, marker);
    try { return await attempt(owner, input, marker); } catch (error) {
      // Only this attempt can give up its place, and only for a later step with a fresh preview.
      if (!payment) throw error;
      paid.claimTried = true;
      marker.held = true;
      if (first && !marker.issuing && step.owner === owner && journal.isLive(owner)) {
        try {
          const {revision, entries, active, useIntents} = await readForWrite(journal, true);
          readBack(owner, {step, selector: {purchaseId, approval: 2, kind: 'payment'}}, paid.kept, 'approved', revision);
          if (active === null && entries[purchaseId]?.payment === 'approved' && triedClaims.get(purchaseId) === marker
            && matches(useIntents, journal.approvalView(owner).useIntents, [purchaseId])
            && currentStep() === step && step.paid === paid && paid.savedRevision === null && paid.claimRevision === null
            && !paid.isWithdrawn && !paid.passed.length) {
            triedClaims.delete(purchaseId);
          }
        } catch { /* Without matching saved records the attempt stands. */ }
      }
      throw error;
    }
  }
  async function attempt(owner, input, marker) {
    const scope = open(owner, input), {step, stage, slot, selector} = scope, {purchaseId, kind} = selector;
    unclaimed(scope);
    // The move comes before every check of this claim, because it can take seconds and changes the revision.
    if (kind === 'payment') await makeRoom(owner, purchaseId);
    // Without a copy of what the wallet recorded before, this claim can never be taken back.
    const recorded = kind === 'payment' && walletRows ? await walletRows(rows => rows).catch(() => null) : null;
    const paid = unclaimed(scope);
    demand(!paid.isWithdrawn, SPENT);
    paid.recorded = recorded;
    paid.approved = scope.approved;
    // The step tries this claim once.
    paid.claimTried = true;
    const {revision: before} = journal.liveView();
    if (journal.liveView().withheldOrders?.length) await readForWrite(journal, kind === 'payment');
    await checkNetwork(step);
    // An order record is saved as `issued` only by startSending. Until then the journal says that no request of it has started.
    const writeState = kind === 'payment' ? 'issued' : 'claimed';
    // These checks run inside the save, so nothing can happen between them and the write.
    const issue = section => {
      const now = checkNow(step, stage), issued = markIssued(section, {purchaseId, slot, writeState});
      demand(journal.liveView().revision === before, CONFLICT);
      // A refresh can fail after its save. This step then never checked the stored preview to the end.
      demand(now.slots[slot].requestHash === paid.kept.requestHash, SPENT);
      paid.check(now);
      return issued;
    };
    const {revision} = await (kind === 'payment' ? issuePayment(owner, purchaseId, issue, marker) : commit(owner, issue, purchaseId));
    paid.savedRevision = revision;
    readBack(owner, scope, paid.kept, writeState, revision);
    checkNow(step, stage);
    paid.claimRevision = revision;
    return {revision};
  }

  /** Save that the claimed order record may be out, before its first request. A payment is saved so with its claim, and a signature is no request. */
  async function startSending({phase}) {
    const step = currentStep(), {slot, stage, kept, check, claimRevision = null} = step?.paid ?? {};
    if (phase === 'sign' || stage !== 'anchor' || step.paid.isSending) return;
    const {owner, purchaseId, approval} = step;
    const {revision} = await commit(owner, section => {
      const now = checkNow(step, stage);
      demand(claimRevision !== null && journal.liveView().revision === claimRevision, 'approval_write_unclaimed');
      check(now);
      return endClaim(section, {purchaseId, slot, writeState: 'issued'});
    }, purchaseId);
    readBack(owner, {step, selector: {purchaseId, approval, kind: 'anchor-create'}}, kept, 'issued', revision);
    Object.assign(step.paid, {claimRevision: revision, isSending: true});
  }

  // The client's one-time guard can add one payment key after the claim. Check the
  // saved approval and the complete transaction before accepting any uncalled state.
  function addedUncalledKey(owner, {purchaseId, operationId, paid}, rows, refusal) {
    if (rows.length !== paid.recorded.length + 1) return false;
    const {approved} = stored(owner, purchaseId, 2);
    if (!same(approved, paid.approved)) return false;
    const {status, state: {protocol}} = approvedOperation(purchaseId, approved);
    const [payload] = JSON.parse(paid.kept.originalRequest).params, {from, to, amount, nonce} = payload.content;
    const requestHash = sha256Hex(canonicalize(payload)), createHash = protocol.agreement.anchorReceipt.transactionRef.value;
    if (status !== 'payment_handoff' || protocol.nativePaymentLaneIssued !== true || protocol.nativePaymentRequestHash !== requestHash
      || from !== paid.approved.address || to !== paid.approved.payee || String(amount) !== paid.approved.priceOs) return false;
    const lane = nativeWalletLaneKey({network, chainIdentity}, from);
    const key = 'devnet/payment-key/' + sha256Hex(canonicalize([lane, nonce, to, String(amount)]));
    const row = rows.find(([name]) => name === key)?.[1];
    if (!row || paid.recorded.some(([name]) => name === key) || !same(rows.filter(([name]) => name !== key), paid.recorded)) return false;
    const own = {operationId, createHash, requestHash, nonce};
    if (same(row, {...own, stage: 'prepared'})) return true;
    if (typeof row.causeCode === 'string' && row.causeCode.length > 0
      && same(row, {...own, stage: 'key-closed', code: 'payment_refused_before_signature', causeCode: row.causeCode})) return true;
    // A local clock refusal can leave a taken request with no passed check. It can only proceed to cancellation.
    const call = row.call;
    return paid.passed.length === 0 && ['approval_expired', 'unavailable'].includes(refusal)
      && call?.stage === 'request-taken' && beforeKey(call) && call.requestHash === requestHash && call.nonce === nonce
      && same(row, {...own, call});
  }

  async function withdraw(owner, {purchaseId, approval, kind, operationId, refusal}) {
    const step = currentStep(), paid = step?.paid, expectedRevision = paid?.savedRevision ?? null;
    demand(kind === 'payment' && owner === step?.owner && purchaseId === step.purchaseId && operationId === step.operationId && approval === step.approval &&
      paid?.slot === `${approval}:${kind}` && expectedRevision !== null, 'approval_write_unclaimed');
    // From here on no check of this claim passes, so a request that still runs cannot reach the key.
    paid.claimRevision = paid.savedRevision = null;
    const isUnsigned = () => paid.passed.length === 0 ||
      (paid.passed.length <= 2 && paid.passed.every(phase => phase === 'sign') && refusedBeforeKey(refusal));
    if (!walletRows || !paid.recorded || !isUnsigned()) refuse('approval_write_unproven');
    return walletRows(async rows => {
      requireMatch('approval_write_unproven', () => rows && (same(rows, paid.recorded) || addedUncalledKey(owner, step, rows, refusal)));
      const {revision} = await journal.withdrawPaymentClaim(owner, {purchaseId, expectedRevision, isProven: isUnsigned});
      readBack(owner, {step, selector: {purchaseId, approval, kind}}, paid.kept, 'approved', revision);
      Object.assign(paid, {claimTried: false, isWithdrawn: true, withdrawnReason: refusal});
      triedClaims.delete(purchaseId);
      return {revision};
    });
  }

  function checkClaimed(step, {slots}, phase) {
    const {slot, stage, claimRevision = null} = step.paid ?? {}, wanted = stage === 'anchor' && phase === 'sign' ? 'claimed' : 'issued';
    demand(claimRevision !== null && slots[slot]?.writeState === wanted && journal.liveView().revision === claimRevision, 'approval_write_unclaimed');
    checkCovered(step, [stage]);
  }

  function read(owner, selector) {
    const {request: {operationId, content}, material, originalRequest, writeState} = readKeptRequest(journal.approvalView(owner), selector);
    const {approved} = stored(owner, selector.purchaseId, selector.approval);
    // Each process has its own connection, and reading back authorizes nothing, so the saved connection is not compared.
    requireMatch(BAD_RECORD, () => { checkWrite(selector, {content, material, originalRequest}, approved, content.content.networkBinding.connectionId); return true; });
    const claimTried = selector.kind === 'payment' && writeState === 'approved' && triedClaims.has(selector.purchaseId);
    return Object.freeze({operationId, content, originalRequest, writeState, ...(claimTried && {claimTried})});
  }
  return {record, refresh, claim, paymentClaimFailure, startSending, withdraw, checkClaimed, read};
}
