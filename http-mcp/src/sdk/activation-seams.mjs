// The SDK purchase parts the plugin reads from the client namespace, and the
// refusal object handed on in place of a purchase reader or service when a
// part is absent or SDK purchases are off.
//
// A part is read by name from a namespace, never by a named import, so an
// absent part is reported as missing instead of failing the module load. Only
// parts with a fixed public name are listed here. The evidence recorder is
// read only from its package subpath's namespace
// (@kynesyslabs/dacs-client/purchase/evidence-recorder), which the caller
// imports and passes in; an export of the same name at the client root is not it.
// The keyless purchase source is read from the node-wallet subpath's namespace, the installed one unless the caller
// passes another; it is listed last, so an earlier part keeps its place as the first one missing.
import * as installedClient from '@kynesyslabs/dacs-client';
import { OperationError } from '@kynesyslabs/dacs-client';
import * as installedNodeWallet from '@kynesyslabs/dacs-client/node-wallet';

const NAMED_PARTS = Object.freeze([
  { part: 'fee ceiling', name: 'PAID_WRITE_FEE_CEILING_OS', namespace: 'root', kind: 'decimal-string' },
  { part: 'evidence-recorder', name: 'createPurchaseEvidenceRecorder', namespace: 'recorder', kind: 'function' },
  { part: 'wallet bridge', name: 'createPurchaseWalletBridge', namespace: 'bridge', kind: 'function' },
  { part: 'keyless-purchase-source', name: 'createKeylessPurchaseSource', namespace: 'nodeWallet', kind: 'function' },
].map(Object.freeze));
// The passive readers refuse while purchases are off, the startup binding failed or the client lacks the reader.
const PASSIVE_READER = Object.freeze({ part: 'P19' });
// The client purchase service's passive readers, as its createPurchaseService documentation lists them, and its
// other members, each a purchase action.
export const PURCHASE_SERVICE_PASSIVE = Object.freeze(['status', 'portalOperation', 'portalEvidence', 'verifyDeal', 'planRunning', 'nativePaymentLaneRead']);
export const PURCHASE_SERVICE_ACTIVE = Object.freeze(['prepare', 'issueApprovalChallenge', 'approve', 'prepareHandoff', 'nativePaymentLane',
  'reportWalletResult', 'cancel', 'agreementIdentity', 'agreementPlan', 'agreementSubmit', 'completionRequest', 'completionCountersign', 'protocolRecheck', 'retireUnsentAgreementPlan']);

/**
 * The root supplies the fee ceiling. Factories belong to their own subpaths.
 * Config omits bridgeNamespace. The app supplies it, using null when the
 * subpath is unavailable, so only the app checks the bridge.
 * `nodeWalletNamespace` defaults to the installed node-wallet subpath; null or a
 * namespace without the function lists the keyless purchase source as missing.
 * Returns a frozen `{ feeCeilingOs, evidenceRecorderFactory, walletBridgeFactory,
 * keylessPurchaseSource, missing }`: each part found, or null, and the frozen
 * `{ part, name }` of every part not found, in the order listed above.
 */
export function readActivationSeams(rootNamespace = installedClient, { recorderNamespace = null, bridgeNamespace, nodeWalletNamespace = installedNodeWallet } = {}) {
  const namespaces = { root: rootNamespace, recorder: recorderNamespace, bridge: bridgeNamespace, nodeWallet: nodeWalletNamespace };
  const missing = [];
  const found = {};
  for (const { part, name, namespace, kind } of NAMED_PARTS) {
    if (namespace === 'bridge' && bridgeNamespace === undefined) continue;
    const value = namespaces[namespace]?.[name];
    const valid = kind === 'decimal-string' ? typeof value === 'string' && /^[1-9][0-9]*$/.test(value) : typeof value === 'function';
    if (valid) found[namespace] = value;
    else missing.push(Object.freeze({ part, name }));
  }
  return Object.freeze({
    feeCeilingOs: found.root ?? null,
    evidenceRecorderFactory: found.recorder ?? null,
    walletBridgeFactory: found.bridge ?? null,
    keylessPurchaseSource: found.nodeWallet ?? null,
    missing: Object.freeze(missing),
  });
}

/**
 * Builds a frozen object with one method per listed name. A `passive` name
 * throws OperationError `not_configured` at the call, as the passive readers
 * it stands in for answer synchronously; the message is
 * `sdk_part_missing: <part> <name>` of `missing`, the absent part the read
 * needs (`<part>` alone when it has no public name). An `active` name is async
 * and rejects OperationError `sdk_purchases_off`. The methods keep no state
 * and call nothing.
 *
 * Throws TypeError when a name is listed as both passive and active.
 */
export function createRefusalObject({ passive, active, missing }) {
  const both = passive.filter((name) => active.includes(name));
  if (both.length > 0) throw new TypeError(`listed as both passive and active: ${both.join(', ')}`);
  const missingText = missing.name ? `${missing.part} ${missing.name}` : missing.part;
  const refusal = {};
  for (const name of passive) {
    refusal[name] = () => {
      throw new OperationError('not_configured', `sdk_part_missing: ${missingText}`, { part: missing.part, name: missing.name });
    };
  }
  for (const name of active) {
    refusal[name] = async () => {
      throw new OperationError('sdk_purchases_off', 'SDK purchases are off on this server, so this purchase action is refused');
    };
  }
  return Object.freeze(refusal);
}

/**
 * Returns the purchase service handed to routes and tools while SDK purchases
 * are off: a refusal object with the client purchase service's member names.
 * Its passive readers throw `not_configured` naming the passive reader's part;
 * every purchase action rejects `sdk_purchases_off`.
 */
export function createPurchasesOff() {
  return createRefusalObject({ passive: PURCHASE_SERVICE_PASSIVE, active: PURCHASE_SERVICE_ACTIVE, missing: PASSIVE_READER });
}

/**
 * The listing verifier handed to get_listing while SDK purchases are off: no
 * verifier is built, and `verify` rejects OperationError `not_configured` with
 * details `{ reason: 'sdk_purchases_off' }`.
 */
export const LISTING_VERIFICATION_OFF = Object.freeze({
  async verify() {
    throw new OperationError('not_configured', 'listing verification is off while SDK purchases are off', { reason: 'sdk_purchases_off' });
  },
});
