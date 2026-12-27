import { hasSignedRelayGrant } from '../store/database.mjs';
import { PURPOSES } from '../wallet/challenges.mjs';
import { verifyDemosSignature } from '../wallet/demos-signature.mjs';
import { hasPayGrant } from '../wallet/signed-relay-admission.mjs';

const BEFORE_APPROVAL = 'agreement_pending', AFTER_COMMITMENT = ['awaiting_approval', 'approved'];
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

// A CREATE that the wallet fetched is over once the seller has committed and the receipt of its read-back is saved.
const isSettled = (status, protocol) => AFTER_COMMITMENT.includes(status) && protocol.stage === 'seller-committed' && isObject(protocol.agreement?.anchorReceipt);

// The client consumes the challenge, saves approval and moves to approved in one transaction.
function approvalAgrees(db, operationId, accountId, wallet, row) {
  const approval = db.prepare('SELECT * FROM approvals WHERE operation_id = ?').get(operationId);
  if (row.status !== 'approved') return !approval;
  if (!approval?.id || approval.terms_hash !== row.terms_hash || approval.signer_address !== wallet
    || !Number.isFinite(Date.parse(approval.approved_at))) return false;
  const challenge = db.prepare('SELECT * FROM challenges WHERE id = ?').get(approval.challenge_id);
  if (challenge?.purpose !== PURPOSES.APPROVE_PURCHASE || challenge.account_id !== accountId
    || !challenge.consumed_at || challenge.consumed_by !== operationId) return false;
  const binding = JSON.parse(challenge.binding);
  return binding.operation === operationId && binding.address === wallet && binding.account === accountId
    && (!Object.hasOwn(binding, 'terms-hash') || binding['terms-hash'] === row.terms_hash)
    && verifyDemosSignature({ address: wallet, message: challenge.message, signature: approval.signature });
}

// Whether a relay capability exists for this purchase that is not tied to its own CREATE grant.
const hasPaymentCapableCapability = (db, operationId, accountId, wallet) => Boolean(db.prepare(`SELECT 1 FROM relay_capabilities c
  WHERE c.operation_id = ? AND NOT (
    c.account_id = ? AND lower(c.wallet) = lower(?) AND EXISTS (
      SELECT 1 FROM signed_relay_grants g
      WHERE g.capability_hash = c.capability_hash AND g.operation_id = c.operation_id
        AND g.account_id = c.account_id AND lower(g.wallet) = lower(c.wallet) AND g.kind = 'create'
    )
  ) LIMIT 1`).get(operationId, accountId, wallet));

// Whether the relay, the history or the page kept a record of this purchase's payment: a lane that is not read as unsigned,
// a payment handoff or ungranted handout event, a grant, a payment-capable relay capability or a report.
const paymentRecorded = ({ db, signedLane, operationId, accountId, wallet }) => signedLane({ operationId, kind: 'pay' }) !== 'unsigned'
  || hasPayGrant(db, operationId)
  || Boolean(db.prepare("SELECT 1 FROM operation_events WHERE operation_id = ? AND type IN ('payment_handoff','payment_handout_ungranted') LIMIT 1").get(operationId))
  || Boolean(db.prepare('SELECT 1 FROM purchase_wallet_reports WHERE operation_id = ? LIMIT 1').get(operationId))
  || hasPaymentCapableCapability(db, operationId, accountId, wallet);

/**
 * Whether no payment of a purchase was ever handed to a wallet and its Agreement CREATE was never fetched, or was fetched and is
 * read back. It reads the saved purchase, its payment coordinates, the payment events, the relay's grants and capabilities, the
 * page's reports and the delivery's `releaseRecord` and writes nothing, so the caller's transaction decides what the answer holds
 * for. A record that does not fit the status, and a field that is missing or cannot be read, answer false.
 */
export function unissuedPurchase({ db, coordinates, delivery, signedLane, accountId, operationId }) {
  try {
    const row = db.prepare("SELECT status, terms, terms_hash, state FROM operations WHERE id = ? AND account_id = ? AND kind = 'purchase'").get(operationId, accountId);
    const terms = row && JSON.parse(row.terms), wallet = terms?.buyer?.wallet;
    if (![BEFORE_APPROVAL, ...AFTER_COMMITMENT].includes(row?.status) || !isObject(terms) || typeof wallet !== 'string' || !wallet || coordinates.get(operationId)) return false;
    if (!approvalAgrees(db, operationId, accountId, wallet, row) || paymentRecorded({ db, signedLane, operationId, accountId, wallet })) return false;
    const { protocol } = JSON.parse(row.state), { complete, delivery: request } = delivery.releaseRecord({ accountId, operationId });
    if (complete !== true || !isObject(protocol)) return false;
    // The relay's grant of a CREATE is saved with the fetch of its request, so a request without a fetch has none. No later status
    // comes before that fetch.
    if (request === null || request.state === 'issued') return row.status === BEFORE_APPROVAL
      && signedLane({ operationId, kind: 'create' }) === 'unsigned' && !hasSignedRelayGrant(db, operationId);
    return request.state === 'claimed' && isSettled(row.status, protocol);
  } catch { return false; }
}
