// The steps the relinked-purchase tests share over a start-to-delivery world: a live Start, a purchase whose Agreement CREATE was
// fetched or read back, a new link of the same wallet with or without a restart, and what is saved and asked outside the server.
//
// Import ./lift-purchase-hold.mjs before this module.
import assert from 'node:assert/strict';
import { pageWallet } from './page-wallet.mjs';

/** The refusal of a purchase action after a new link of the same wallet, and the one of a hold after a restart. */
export const CHANGED = 'recovery_generation_changed', HELD = 'recovery_held';

export const rows = (w, table) => w.h.app.db.prepare(`SELECT * FROM ${table}`).all();
/** The saved delivery of `order` with its events, and what a CREATE step would add beside it. */
export const createSide = (w, order) => ({ delivery: w.h.app.db.prepare('SELECT * FROM agreement_create_deliveries WHERE operation_id = ?').get(order.id),
  events: rows(w, 'agreement_create_events'), grants: rows(w, 'signed_relay_grants'), challenges: rows(w, 'challenges'), row: w.recovery(order) });
/** What was asked of the wallet, signed, sent to the node or asked of a seller. */
export const outside = (w) => ({ ...w.counts, relayed: w.relayed.length, walletRequests: w.counters.walletRequests, sellerRequests: w.counters.sellerRequests,
  broadcasts: w.node.broadcasts.length, confirms: w.node.confirms.length, ledger: w.ledger() });

/** Gives `order` the live Start of the page. `recovery` makes it the Start that reads a fetched CREATE back. */
export function liveStart(w, order, { recovery = false } = {}) {
  const { starts } = w.h.app.services.switchOn, issued = starts.issue(w.purchase(order).operation, w.buyer.wallet);
  if (!recovery) return issued;
  const start = Object.freeze({ ...issued, recovery: true }), { current, get } = starts;
  Object.assign(starts, { current: (id) => (id === order.id ? start : current(id)), get: (id) => (id === start.id ? start : get(id)) });
  return start;
}
/** Prepares a purchase and fetches its CREATE through the page's routes. Resolves the order with the `fetched` answer. */
export async function fetchedOrder(w, key) {
  const order = await w.issued(key), start = liveStart(w, order), { status, body } = await w.step(order, 'agreement-create/claim', await w.signedClaim(order, start));
  assert.deepEqual([status, body.delivery.state], [200, 'claimed'], JSON.stringify(body));
  return { ...order, start, fetched: body };
}
/** The same with the CREATE sent and read back, and the seller's commitment saved with `status`. */
export async function committedOrder(w, key, status) {
  const order = await fetchedOrder(w, key);
  await w.sendFetched(order.fetched, order.content);
  w.saveCommitment(order, status);
  return order;
}
/** The answer of the route that `ask` posts to. While it says that the work goes on, `again` asks for its outcome, as the page does. */
export async function finished(ask, again = ask) {
  let answer = await ask();
  for (let left = 60; answer.body.poll?.pending; left -= 1) {
    assert.ok(left > 0, 'the work did not end');
    answer = await again();
  }
  return answer;
}
/** A purchase that the page's wallet `p` paid and whose payment is verified, with the seller's commitment saved: `{ p, order, hash }`. */
export async function paidOrder(w) {
  const order = await w.handedOut('first'), p = await pageWallet(w), answer = await p.pay(order);
  const { body } = await finished(async () => ({ body: await p.report(order, answer) }), () => w.route(order, 'protocol/recheck'));
  assert.equal(body.status, 'settled_verified');
  w.saveCommitment(order, 'settled_verified', { nativePaymentLaneIssued: true });
  return { p, order, hash: answer.data.hash };
}
/** Links the wallet again, with a restart `after` or `before` that when named. Returns the code a refused action then gives. */
export async function newLink(w, restart) {
  if (restart === 'before') await w.restartApp();
  await w.relinkBuyer();
  if (restart === 'after') await w.restartApp();
  return restart ? HELD : CHANGED;
}

/** The buyer's cancel of `order`, as the tool asks for it. */
export const cancel = (w, order) => w.h.app.services.purchases.cancel({ accountId: w.buyer.accountId, operationId: order.id });
