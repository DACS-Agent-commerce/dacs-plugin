const BEFORE_APPROVAL = 'agreement_pending', AFTER_COMMITMENT = ['awaiting_approval', 'approved'];
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

// A CREATE that the wallet fetched is over once the seller has committed and the receipt of its read-back is saved.
const isSettled = (status, protocol) => AFTER_COMMITMENT.includes(status) && protocol.stage === 'seller-committed' && isObject(protocol.agreement?.anchorReceipt);

/**
 * Whether no payment of a purchase was ever handed to a wallet and its Agreement CREATE was never fetched, or was fetched and is
 * read back. It reads the saved purchase, its payment coordinates and the delivery's `releaseRecord` and writes nothing, so the
 * caller's transaction decides what the answer holds for. A field that is missing or cannot be read answers false.
 */
export function unissuedPurchase({ db, coordinates, delivery, accountId, operationId }) {
  try {
    const row = db.prepare("SELECT status, terms, state FROM operations WHERE id = ? AND account_id = ? AND kind = 'purchase'").get(operationId, accountId);
    if (![BEFORE_APPROVAL, ...AFTER_COMMITMENT].includes(row?.status) || !isObject(JSON.parse(row.terms)) || coordinates.get(operationId)) return false;
    const { protocol } = JSON.parse(row.state), { complete, delivery: request } = delivery.releaseRecord({ accountId, operationId });
    if (complete !== true || !isObject(protocol)) return false;
    return request === null || request.state === 'issued' || (request.state === 'claimed' && isSettled(row.status, protocol));
  } catch { return false; }
}
