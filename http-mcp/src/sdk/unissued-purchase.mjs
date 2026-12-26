import { hasSignedRelayGrant } from '../store/database.mjs';
import { hasPayGrant } from '../wallet/signed-relay-admission.mjs';

const BEFORE_APPROVAL = 'agreement_pending', AFTER_COMMITMENT = ['awaiting_approval', 'approved'];
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

// A CREATE that the wallet fetched is over once the seller has committed and the receipt of its read-back is saved.
const isSettled = (status, protocol) => AFTER_COMMITMENT.includes(status) && protocol.stage === 'seller-committed' && isObject(protocol.agreement?.anchorReceipt);

// Whether the relay or the page kept a record of this purchase's payment: a lane that is not read as unsigned, a grant or a report.
const paymentRecorded = ({ db, signedLane, operationId }) => signedLane({ operationId, kind: 'pay' }) !== 'unsigned' || hasPayGrant(db, operationId)
  || Boolean(db.prepare('SELECT 1 FROM purchase_wallet_reports WHERE operation_id = ? LIMIT 1').get(operationId));

/**
 * Whether no payment of a purchase was ever handed to a wallet and its Agreement CREATE was never fetched, or was fetched and is
 * read back. It reads the saved purchase, its payment coordinates, the relay's grants, the page's reports and the delivery's
 * `releaseRecord` and writes nothing, so the caller's transaction decides what the answer holds for. A record that does not fit
 * the status, and a field that is missing or cannot be read, answer false.
 */
export function unissuedPurchase({ db, coordinates, delivery, signedLane, accountId, operationId }) {
  try {
    const row = db.prepare("SELECT status, terms, state FROM operations WHERE id = ? AND account_id = ? AND kind = 'purchase'").get(operationId, accountId);
    if (![BEFORE_APPROVAL, ...AFTER_COMMITMENT].includes(row?.status) || !isObject(JSON.parse(row.terms)) || coordinates.get(operationId)) return false;
    if (paymentRecorded({ db, signedLane, operationId })) return false;
    const { protocol } = JSON.parse(row.state), { complete, delivery: request } = delivery.releaseRecord({ accountId, operationId });
    if (complete !== true || !isObject(protocol)) return false;
    // The relay's grant of a CREATE is saved with the fetch of its request, so a request without a fetch has none. No later status
    // comes before that fetch.
    if (request === null || request.state === 'issued') return row.status === BEFORE_APPROVAL
      && signedLane({ operationId, kind: 'create' }) === 'unsigned' && !hasSignedRelayGrant(db, operationId);
    return request.state === 'claimed' && isSettled(row.status, protocol);
  } catch { return false; }
}
