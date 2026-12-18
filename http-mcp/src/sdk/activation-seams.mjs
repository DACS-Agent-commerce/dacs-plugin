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
import * as installedClient from '@kynesyslabs/dacs-client';
import { OperationError } from '@kynesyslabs/dacs-client';

// A missing part is named by where it lives: the recorder by its subpath's own name, evidence-recorder.
const EVIDENCE_RECORDER = Object.freeze({ part: 'evidence-recorder', name: 'createPurchaseEvidenceRecorder', namespace: 'recorder' });
const NAMED_PARTS = Object.freeze([EVIDENCE_RECORDER]);
// The client's passive purchase reader has no fixed public name, so a refusal names its part alone.
const PASSIVE_READER = Object.freeze({ part: 'P19' });
// The client purchase service's passive readers, as its createPurchaseService documentation lists them, and its
// other members, each a purchase action.
export const PURCHASE_SERVICE_PASSIVE = Object.freeze(['status', 'portalOperation', 'portalEvidence', 'verifyDeal', 'planRunning']);
export const PURCHASE_SERVICE_ACTIVE = Object.freeze(['prepare', 'issueApprovalChallenge', 'approve', 'prepareHandoff', 'nativePaymentLane',
  'reportWalletResult', 'cancel', 'agreementIdentity', 'agreementPlan', 'agreementSubmit', 'completionRequest', 'completionCountersign', 'protocolRecheck']);

/**
 * Reads the named SDK purchase parts: root parts from `rootNamespace` (the
 * installed client by default) and the evidence recorder from
 * `recorderNamespace`, its subpath's namespace or null when the subpath is
 * absent. Returns a frozen `{ evidenceRecorderFactory, missing }`: the
 * evidence recorder factory or null, and the `{ part, name }` of each named
 * part that is not a function in its namespace.
 */
export function readActivationSeams(rootNamespace = installedClient, { recorderNamespace = null } = {}) {
  const namespaces = { root: rootNamespace, recorder: recorderNamespace ?? {} };
  const present = ({ name, namespace }) => typeof namespaces[namespace][name] === 'function';
  return Object.freeze({
    evidenceRecorderFactory: present(EVIDENCE_RECORDER) ? namespaces.recorder[EVIDENCE_RECORDER.name] : null,
    missing: Object.freeze(NAMED_PARTS.filter((part) => !present(part)).map(({ part, name }) => Object.freeze({ part, name }))),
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
