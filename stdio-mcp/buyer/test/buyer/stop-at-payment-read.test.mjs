// A stop file before, during and after the read of an open payment by the first purchase call of a server, taken away in the same process or before
// a restart. The shipped server and factory run; the node, the seller and the Directory are doubles, and the seller's connector is the client's own.
import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, mock, test } from 'node:test';
import { createPaymentWorld, PAYMENTS } from '../helpers/start-payment-world.mjs';

const world = await createPaymentWorld({ after, mock }), { node, seller } = world, stopFile = join(world.stateDir, 'STOP');
const id = await world.pay(0, { mode: 'hidden', leaves: true });
world.keep('open');

const [{ listingId, version, seller: party }] = world.requests, FORMS = [{ listingId, version, seller: party }, { purchaseId: id }];
const PAID = { mark: 'done', released: true, settlements: 1, isWhole: true };
const STOPPED = { class: 'suspended', code: 'writes_stopped', cause: 'writes_stopped', retry: 'none', transportInvoked: null }, OPEN = { class: 'unknown', code: 'settled_verified', retry: 'none', transportInvoked: null };
const BUY_AGAIN = /buy (it )?again|new_purchase|new purchase|explicit-new/i;
const raise = () => writeFileSync(stopFile, ''), lift = () => rmSync(stopFile, { force: true });
const delivers = (first = () => {}) => seller.answer(PAYMENTS, () => { first(); return { status: 'settled', delivery: { status: 'delivered' }, evidenceAddress: null, evidenceHash: null }; });
/** Raise the stop once, at the first read of the node for which `isIt` says so. */
const raiseAt = isIt => { node.onRead = name => { if (isIt(name)) { node.onRead = () => {}; raise(); } }; };

/** The payment that is open again, included by the node, with a seller that delivers when it is asked. */
function reopened() {
  lift();
  node.onRead = () => {};
  world.restore('open');
  node.include();
  world.register([id]);
  delivers();
  return world.left();
}
/** What the purchase shows of itself, read without asking anyone, and how often the seller was asked by then. */
async function shown({ call }) {
  const { structuredContent: view } = await call('dacs_purchase_status', { purchaseId: id });
  assert.doesNotMatch(JSON.stringify(view), BUY_AGAIN);
  return { status: view.status, stage: view.stage, outcome: view.outcome, asked: seller.asked.length };
}
/** One purchase call: its answer never tells the person to buy again. */
async function repeat({ call }, args) {
  const { isError = false, structuredContent: view } = await call('dacs_buy', args);
  assert.doesNotMatch(JSON.stringify(view), BUY_AGAIN);
  return isError ? view.code : { status: view.status, stage: view.stage, outcome: view.outcome, asked: seller.asked.length };
}

/** Each moment of the stop, with what the purchase shows while the stop is there and how often the seller was and will be asked in all. */
const HELD = { status: 'settled_verified', stage: 'seller-committed', outcome: STOPPED, asked: 0 }, ARRIVED = { status: 'settled_verified', stage: 'native-payment-evidence-held', outcome: OPEN, asked: 1 };
const MOMENTS = {
  'before the start': { set: raise, during: null, asked: 1 },
  'at the first read of the payment': { set: () => raiseAt(name => name === 'getTransactionStatus'), during: HELD, asked: 1 },
  'at the read of its transaction': { set: () => raiseAt(name => name === 'getTxByHash'), during: HELD, asked: 1 },
  'while the seller gives its answer': { set: () => delivers(raise), during: null, asked: 2 },
  'after the answer of the seller': { set: () => { let isAsked = false; delivers(() => { isAsked = true; }); raiseAt(name => isAsked && name === 'getTxByHash'); }, during: ARRIVED, asked: 1 },
};
for (const [moment, { set, during, asked }] of Object.entries(MOMENTS)) for (const isRestarted of [false, true]) {
  test(`a stop ${moment}, taken away ${isRestarted ? 'before a restart' : 'in the same process'}: nothing is asked meanwhile, then the delivery is asked for and arrives, with one payment`, async () => {
    const left = reopened();
    let server = await world.server();
    set();
    for (const args of FORMS) assert.equal(await repeat(server, args), 'writes_stopped');
    const held = await shown(server);
    if (during) assert.deepEqual(held, during);
    assert.equal(held.asked, asked - (moment.startsWith('after') ? 0 : 1), 'no call asks the seller while the stop is there');

    delivers();
    if (isRestarted) { await server.close(); server = await world.server(); }
    lift();
    // Since af0efb91, dacs_purchase_status checks the chain when the payment may be out; if the factory is not open yet, opening it also asks the seller once.
    const isColdOpen = moment === 'before the start';
    assert.deepEqual(await shown(server), isColdOpen ? { ...ARRIVED, asked } : held,
      isColdOpen ? 'opening an open payment on status settles it and asks the seller once' : 'reading the status asks nobody');
    for (const args of [...FORMS, ...FORMS]) assert.deepEqual(await repeat(server, args), { ...ARRIVED, asked });
    assert.deepEqual(await shown(server), { ...ARRIVED, asked });
    await server.close();
    assert.deepEqual([world.left(), node.broadcasts, world.payment(id)], [left, 2, PAID], 'nothing more was signed, confirmed or sent, and the amount is settled once');
  });
}
