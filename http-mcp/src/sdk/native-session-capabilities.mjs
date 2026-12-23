// The native inputs of each buyer session's protocol purchases: the seller commitment, the payment and its evidence, the
// two delivery inputs, the buyer access check and the receipt limits.
//
// Every one is made for one admitted session, over that session's own Agreement source and journal, and is never shared.
// None holds a key, signs, sends or writes when it is made. The evidence source is the only one that has to be closed.
import { OperationError } from '@kynesyslabs/dacs-client';
import { NATIVE_SESSION_PARTS } from './activation-seams.mjs';

/** The most one purchase may reserve at its seller, in OS: 200 DEM. */
export const BUYER_MANDATE_CAP_OS = '200000000000';

// The protocol inputs in the order they are checked, each with its refusal.
const CHECKED_INPUTS = Object.freeze({
  nativeSellerCommitment: ['seller_commitment_unavailable', 'read a seller commitment'],
  nativeAgreementPayment: ['seller_agent_unavailable', 'make a payment'],
  nativePaymentEvidence: ['seller_agent_unavailable', 'check a payment'],
  sellerTransport: ['seller_agent_unavailable', 'reach a seller'],
  demDeliveryContext: ['seller_agent_unavailable', 'check a delivery'],
  nativeDemDelivery: ['seller_agent_unavailable', 'check a delivery'],
});
const RETHROWN = new Set(['authority_unbound', 'profile_not_admitted']);
// The session each accepted input was made for.
const acceptedFor = new WeakMap();

const isObject = (value) => typeof value === 'object' && value !== null;
const invalid = (part, cause) => new OperationError('native_capability_invalid', `the ${part} input of this purchase session could not be made`, { part }, { cause });
const otherNetwork = () => new OperationError('network_identity_mismatch', 'the inputs of this purchase session do not name one node and network');

/**
 * Throws OperationError unless `dacsProtocol` holds, for each checked input, the very object in `made` and that object was
 * never accepted for another session than `session`. The code is seller_commitment_unavailable for the seller commitment
 * and seller_agent_unavailable for any other input; `details.input` names it. Reads no member of an input and calls nothing.
 * Only the seller transport may be null, in both: that session has none and its actions are refused.
 */
export function checkNativeInputs({ session, made, dacsProtocol }) {
  for (const [input, [code, purpose]] of Object.entries(CHECKED_INPUTS)) {
    const value = dacsProtocol[input];
    if (input === 'sellerTransport' && value === null && made[input] === null) continue;
    if (!isObject(value) || value !== made[input] || (acceptedFor.get(value) ?? session) !== session) {
      throw new OperationError(code, `this server cannot ${purpose} yet, so no purchase can start (${input})`, { input });
    }
  }
  for (const input of Object.keys(CHECKED_INPUTS)) if (made[input]) acceptedFor.set(made[input], session);
}

// The client's synchronous buyer access check: only this session's wallet, and only while its account owns it.
function walletAccess(accounts, { accountId, wallet }) {
  return Object.freeze({ assertWallet(address) {
    let admitted = false;
    try {
      admitted = address === wallet && accounts.walletOwner(wallet) === accountId;
    } catch { /* An owner that cannot be read is no owner. */ }
    if (!admitted) throw new OperationError('buyer_access_closed', 'this wallet is not a linked buyer wallet here; nothing was signed or sent');
  } });
}

// A buyer publishes no delivery; it only reads one at the address and binding its purchase expects.
function deliveryFunctions(receipts) {
  async function read({ logicalAddress, deliveryBinding } = {}) {
    if (typeof logicalAddress !== 'string' || !isObject(deliveryBinding)) return { status: 'rejected', reason: 'the delivery read scope differs' };
    const { status, artifact, receipt, reason } = await receipts.read(logicalAddress, { expectedArtifactKind: 'Deliverable', expectedDeliveryBinding: deliveryBinding });
    return status === 'present' ? { status, artifact, receipt } : { status: status ?? 'indeterminate', reason };
  }
  return { read, reconcile: read, submit: async () => ({ status: 'rejected', reason: 'the buyer publishes no seller delivery' }),
    verifyReceipt: (input) => receipts.verifyReceipt(input) };
}

/**
 * Builds the native inputs over the process's `accounts`, node connection `owner`, `stopped` check and `feeCeilingOs`.
 * `missing` and the functions of NATIVE_SESSION_PARTS are members of readActivationSeams's result. Returns a frozen
 * `{ forSession, closeSession, close }`:
 *
 * - `forSession({ session, accountId, wallet, admission, parts })` resolves the session's frozen `{ nativeSellerCommitment,
 *   nativeAgreementPayment, nativePaymentEvidence, demDeliveryContext, nativeDemDelivery, buyerAccess, receiptFeeCeilings,
 *   buyerMandateCapOs }`, made once per session key; `parts` is what the session wallet parts answered. It rejects
 *   OperationError sdk_part_missing for the first absent client function, network_identity_mismatch when the parts or the
 *   evidence source name another node or network, native_capability_invalid (`details.part`) for an input that could not be
 *   made, native_capabilities_changed when the session asks again with another binding, native_capabilities_closed after
 *   `close()`, and otherwise the client's own admission error. A failed build closes what it opened before it rejects, and a
 *   later call builds again.
 * - `closeSession(session)` detaches the session's inputs at once and resolves when its evidence source has closed.
 * - `close()` refuses later sessions and resolves when every evidence source has closed.
 *
 * Neither close rejects: an evidence source that fails to close is logged once as native_evidence_close_failed.
 */
export function createNativeSessionCapabilities({ accounts, owner, stopped, feeCeilingOs, missing, logger, ...functions }) {
  const absent = NATIVE_SESSION_PARTS.find(({ part, name, member }) => missing.some((entry) => entry.part === part && entry.name === name) || typeof functions[member] !== 'function');
  const { keylessEvidenceSource, admitTp1Authority, createDevnetNativeCommitmentCapability, createNativePaymentEvidenceConsumer,
    createDemDeliveryContextRouteCaller, createNativeDemDeliveryCapability, createAuthenticatedReceiptReader } = functions;
  const receiptFeeCeilings = Object.freeze({ payFeeCeilingOs: feeCeilingOs, anchorFeeCeilingOs: feeCeilingOs });
  const entries = new Map(), disposals = new Set();
  let closed = false;

  // Closes the entry's evidence source once, after its build has settled.
  function dispose(entry) {
    if (!entry.disposal) {
      entry.disposal = entry.built.catch(() => {}).then(() => entry.source?.close()).catch((error) => {
        try { logger.warn('native_evidence_close_failed', { cause: error?.code ?? 'unknown' }); } catch { /* A failed log line must not fail the close. */ }
      }).finally(() => disposals.delete(entry.disposal));
      disposals.add(entry.disposal);
    }
    return entry.disposal;
  }

  function deliveryInputs({ authority, binding, sourceCapability }) {
    try {
      const demDeliveryContext = createDemDeliveryContextRouteCaller({ authority, binding });
      const receipts = createAuthenticatedReceiptReader({ rpcUrl: sourceCapability.pins.endpoint, sourceCapability });
      const nativeDemDelivery = createNativeDemDeliveryCapability({ authority, binding, ...deliveryFunctions(receipts) });
      if (isObject(demDeliveryContext) && isObject(nativeDemDelivery)) return { demDeliveryContext, nativeDemDelivery };
    } catch (error) {
      throw RETHROWN.has(error?.code) ? error : invalid('delivery', error);
    }
    throw invalid('delivery');
  }

  async function build(entry, { accountId, wallet, admission, parts: { journal, sourceCapability, rpcUrl } }) {
    if (absent) throw new OperationError('sdk_part_missing', `sdk_part_missing: ${absent.part} ${absent.name}`, { part: absent.part, name: absent.name });
    const { pins } = sourceCapability, { binding, currentLocal } = admission;
    if (!URL.canParse(rpcUrl) || new URL(rpcUrl).href !== pins.endpoint) throw otherNetwork();
    const authority = await admitTp1Authority({ binding, currentLocal });
    const nativeSellerCommitment = createDevnetNativeCommitmentCapability({ authority, binding });
    const delivery = deliveryInputs({ authority, binding, sourceCapability });
    const evidence = (await keylessEvidenceSource({ admission, owner, journal, stopped, feeCeilingOs }))?.evidenceSourceCapability;
    if (!isObject(evidence)) throw invalid('evidence');
    entry.source = evidence;
    if (['endpoint', 'network', 'chainIdentity'].some((pin) => evidence.pins?.[pin] !== pins[pin])) throw otherNetwork();
    let nativePaymentEvidence;
    try {
      nativePaymentEvidence = createNativePaymentEvidenceConsumer({ rpcUrl: evidence.pins.endpoint, sourceCapability: evidence });
    } catch (error) {
      throw error instanceof TypeError ? invalid('evidence', error) : error;
    }
    if (!isObject(nativePaymentEvidence)) throw invalid('evidence');
    return Object.freeze({ nativeSellerCommitment, nativeAgreementPayment: sourceCapability, nativePaymentEvidence, ...delivery,
      buyerAccess: walletAccess(accounts, { accountId, wallet }), receiptFeeCeilings, buyerMandateCapOs: BUYER_MANDATE_CAP_OS });
  }

  async function forSession({ session, ...inputs }) {
    if (closed) throw new OperationError('native_capabilities_closed', 'the purchase sessions are closed');
    const existing = entries.get(session);
    if (existing) {
      if (existing.binding !== inputs.admission.binding) throw new OperationError('native_capabilities_changed', 'this purchase session was admitted again, so its inputs are not handed on');
      return existing.result;
    }
    const entry = { binding: inputs.admission.binding, source: null };
    entries.set(session, entry);
    entry.built = build(entry, inputs);
    entry.result = entry.built.catch(async (error) => {
      if (entries.get(session) === entry) entries.delete(session);
      await dispose(entry);
      throw error;
    });
    return entry.result;
  }

  function closeSession(session) {
    const entry = entries.get(session);
    entries.delete(session);
    return entry ? dispose(entry) : Promise.resolve();
  }

  async function close() {
    closed = true;
    for (const session of [...entries.keys()]) closeSession(session);
    await Promise.all([...disposals]);
  }

  return Object.freeze({ forSession, closeSession, close });
}
