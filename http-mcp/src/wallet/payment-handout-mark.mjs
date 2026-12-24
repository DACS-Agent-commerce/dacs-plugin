// How the server knows whether a payment without a grant was ever given to a page. All of it is kept as events of the purchase:
//
// - `payment_handout_marked` { markId }: a request that gives its payment out only together with a grant is about to ask the client.
// - `payment_handoff`: the client's own event. It saves the payment, its status and this event in one transaction, once.
// - `payment_handout_ungranted`: a marked payment is about to go to a page without a grant. From then on no mark of this purchase
//   says anything, whichever request or server start wrote it. It is saved before the answer leaves, so without it none left.
// - `payment_handout_closed`: every mark saved so far gets no grant any more.
import { newId } from '../util/ids.mjs';
import { transaction } from '../store/database.mjs';

const MARKED = 'payment_handout_marked', UNGRANTED = 'payment_handout_ungranted', CLOSED = 'payment_handout_closed', HANDED = 'payment_handoff';

/** Whether the client handed this purchase's payment out: its saved transfer, its own event or a status after the handout. */
export function paymentHandedOut(db, operationId) {
  return Boolean(
    db.prepare('SELECT 1 FROM write_coordinates WHERE operation_id=?').get(operationId)
    || db.prepare(`SELECT 1 FROM operation_events WHERE operation_id=? AND type='${HANDED}'`).get(operationId)
    || db.prepare(`SELECT 1 FROM operations WHERE id=? AND kind='purchase'
      AND status NOT IN ('agreement_pending','awaiting_approval','approved','agreement_rejected','terms_changed','superseded','expired','cancelled')`).get(operationId),
  );
}

const hasPayGrant = (db, operationId) => Boolean(db.prepare("SELECT 1 FROM signed_relay_grants WHERE operation_id=? AND kind='pay'").get(operationId));

function eventsOf(db, operationId) {
  const rows = db.prepare(`SELECT seq, type, json_extract(data, '$.markId') AS markId FROM operation_events
    WHERE operation_id=? AND type IN ('${MARKED}','${UNGRANTED}','${CLOSED}','${HANDED}') ORDER BY seq`).all(operationId);
  const of = type => rows.filter(row => row.type === type);
  return { marked: of(MARKED), ungranted: of(UNGRANTED), closed: of(CLOSED), handed: of(HANDED) };
}

/**
 * Whether the saved history shows that a payment handed out without a grant never reached a page: the one handout came after
 * a mark, and no answer gave the payment out without a grant. Database errors and unreadable events throw.
 */
export function handoutMarked(db, operationId) {
  const { marked, ungranted, handed } = eventsOf(db, operationId);
  return handed.length === 1 && ungranted.length === 0 && marked.length > 0 && marked[0].seq < handed[0].seq
    && Boolean(db.prepare('SELECT 1 FROM write_coordinates WHERE operation_id=?').get(operationId));
}

/** Creates the synchronous writers and the grant's check over the purchase events. Database errors throw. */
export function createHandoutMarks({ db, now }) {
  const insert = db.prepare(`INSERT INTO operation_events (operation_id, seq, at, type, data)
    SELECT ?, COALESCE(MAX(seq), 0) + 1, ?, ?, ? FROM operation_events WHERE operation_id = ?`);
  const save = (operationId, type, data = {}) => insert.run(operationId, new Date(now()).toISOString(), type, JSON.stringify(data), operationId);
  return Object.freeze({
    /**
     * Saves a mark with a fresh id and returns the id, or returns null when the payment is already handed out. The client's
     * handout is one write transaction of the same database, so it comes wholly before this one, which then sees it, or after.
     */
    mark: operationId => transaction(db, () => {
      if (paymentHandedOut(db, operationId)) return null;
      const markId = newId('mark');
      save(operationId, MARKED, { markId });
      return markId;
    }),
    /**
     * Whether an answer may give the handed-out payment to a page without a grant. True once it is saved that no mark counts any
     * more; a payment without a mark reads unknown already and needs nothing saved. False once the marks are closed for a cancel.
     */
    ungranted: operationId => transaction(db, () => {
      const { marked, ungranted, closed } = eventsOf(db, operationId), last = marked.at(-1);
      if (!last || ungranted.length > 0) return true;
      if (closed.some(({ seq }) => seq > last.seq)) return false;
      save(operationId, UNGRANTED);
      return true;
    }),
    /** Whether the handed-out payment has no grant yet and the mark `markId` came before its handout and is not closed. */
    grantable(operationId, markId) {
      if (typeof markId !== 'string' || hasPayGrant(db, operationId)) return false;
      const { marked, closed, handed } = eventsOf(db, operationId), mark = marked.find(row => row.markId === markId);
      return Boolean(mark) && handed.length === 1 && mark.seq < handed[0].seq && closed.every(({ seq }) => seq < mark.seq);
    },
    /** Closes the marks saved so far when the payment has no grant. The database refuses a grant for a closed mark. */
    close: operationId => transaction(db, () => {
      const { marked, closed } = eventsOf(db, operationId), last = marked.at(-1);
      if (!last || hasPayGrant(db, operationId) || closed.some(({ seq }) => seq > last.seq)) return;
      save(operationId, CLOSED);
    }),
  });
}
