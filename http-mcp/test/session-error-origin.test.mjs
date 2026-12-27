// A seller can end its session with any code, also with one that this server uses itself. The end is told as the seller's when the
// client's own call answered it. A refusal of this server in front of that call keeps its own code and sentence. The client is the
// installed one; only its completion step is scripted, to answer an end of the session.
import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import './helpers/lift-purchase-hold.mjs';

const client = await import('@kynesyslabs/dacs-client');
const { sessionError } = await import('../src/portal/start-disposition.mjs');
const { invokeBuyerBegin } = await import('../src/sdk/switch-on.mjs');
const { linkedUser } = await import('./helpers/flows.mjs');
const { accountOf, postJson, seedHandoffPurchase, switchOnHarness } = await import('./helpers/switch-on-world.mjs');

const SELLER_TEXT = 'TEST seller text';
const OTHER_WALLET = `0x${'cd'.repeat(32)}`;
const codeOf = (call) => call.then(() => assert.fail('the call was not refused'), (error) => error);

async function world(t) {
  const calls = [];
  let h = null, answer = null;
  const purchaseClientNamespace = { ...client, createPurchaseService(options) {
    return { ...client.createPurchaseService(options), async completionRequest({ operationId }) { calls.push(operationId); throw answer(operationId); } };
  } };
  ({ h } = await switchOnHarness(t, { appOptions: { purchaseClientNamespace } }));
  const user = await linkedUser(h), accountId = accountOf(h, user), wallet = user.wallet.address;
  let count = 0;
  const seed = () => ({ accountId, wallet, ...seedHandoffPurchase(h, { accountId, wallet, key: `origin-${count++}` }) });
  const saved = (id) => h.app.services.ops.get(accountId, id);
  // The end as the client saves it before it throws.
  const end = (id, code) => {
    const { state } = saved(id);
    h.app.db.prepare('UPDATE operations SET state = ? WHERE id = ?')
      .run(JSON.stringify({ ...state, protocol: { ...state?.protocol, stage: 'bootstrap-failed', bootstrapEnd: { kind: 'failed-bootstrap', code, status: 409 } } }), id);
  };
  const pauses = (id) => h.app.db.prepare('SELECT cause FROM stop_suspensions WHERE operation_id = ?').all(id).map(({ cause }) => cause);
  return { h, calls, seed, saved, end, pauses, purchases: h.app.services.purchases,
    answers(code) { answer = (id) => { end(id, code); return new client.OperationError(code, `${code}: ${SELLER_TEXT}`); }; },
    post: ({ id, token }, route, body = {}) => postJson(h, `/portal/api/purchase/${id}/${route}`, { token, ...body }) };
}

test("a refusal of this server is told as its own beside a seller's saved end with the same code", async (t) => {
  const w = await world(t);
  const cases = [
    ['the recheck route', 'protocol/recheck', { resume: 'x' }, 'invalid_request', 'resume must be true when present'],
    ['the wallet lane route', 'native-payment/lane', {}, 'origin_mismatch', 'same-origin wallet lane reads are required'],
    ['the purchase service, before the client', 'agreement/identity', { address: OTHER_WALLET }, 'wrong_wallet', 'connect the wallet bound to this purchase'],
    ['the purchase service, at the saved Listing', 'agreement/plan', { signature: 'sig' }, 'seller_listing_unverified', 'the purchase saved no Listing to verify; nothing was signed or sent'],
  ];
  for (const [label, route, body, code, message] of cases) {
    const p = w.seed();
    const without = await w.post(p, route, body);
    assert.deepEqual(without, { status: 409, body: { error: code, message } }, `${label}: no end is saved`);
    w.end(p.id, code);
    assert.deepEqual(await w.post(p, route, body), without, `${label}: the seller's end has the same code`);
  }
  assert.deepEqual(w.calls, [], 'the client was not called');
});

test("a seller's end that the client's call just answered is told as the seller's, also with a code of this server", async (t) => {
  const w = await world(t);
  for (const code of ['seller_rate_limited', 'invalid_request', 'origin_mismatch', 'wrong_wallet', 'seller_listing_unverified', 'not_found', 'writes_stopped']) {
    const p = w.seed();
    w.answers(code);
    assert.deepEqual(await w.post(p, 'completion/request'), { status: 409, body: { error: 'seller_refused', message: 'the seller refused this request', cause: code } }, code);
    assert.deepEqual([w.calls.splice(0), w.pauses(p.id)], [[p.id], []], code);
  }
});

test('a step that a Start or the chat calls keeps the same difference at the purchase service', async (t) => {
  const w = await world(t), p = w.seed(), { accountId, wallet } = p, args = { operationId: p.id, token: p.token };
  const told = async (code, call) => {
    const error = await codeOf(call());
    assert.equal(error.code, code);
    w.end(p.id, code);
    return [error, sessionError(error, () => w.saved(p.id))];
  };
  const kill = join(w.h.dataDir, 'KILL');
  writeFileSync(kill, '');
  const [stopped, asStopped] = await told('writes_stopped', () => invokeBuyerBegin(w.purchases, { accountId, wallet, action: 'agreementBeginRequest', args: { ...args, address: wallet } }));
  rmSync(kill);
  assert.equal(asStopped, stopped, 'a begin step under the stop');
  const [closed, asClosed] = await told('not_found', () => w.purchases.verifyDeal({ accountId: 'TEST-other', operationId: p.id }));
  assert.equal(asClosed, closed, 'a check of another account');
  w.answers('not_found');
  const [ended, asEnded] = await told('not_found', () => w.purchases.completionRequest(args));
  assert.notEqual(asEnded, ended, 'the same code from the client');
  assert.deepEqual([asEnded instanceof client.SellerRefusedError, asEnded.code, asEnded.message, asEnded.status], [true, 'not_found', 'the seller refused this request', 409]);
});

test('the purchase view reads the wallet link from one recovery row', async t => {
  const { paidPurchase } = await import('./helpers/paid-readback-world.mjs');
  const p = await paidPurchase(t), { h } = p.w, { db, services } = h.app;
  const purchase = { id: p.operationId, token: services.ops.handoffTokenFor(p.operationId) };
  const prepare = db.prepare.bind(db), reads = [];
  t.mock.method(db, 'prepare', sql => {
    const statement = prepare(sql);
    if (sql === 'SELECT * FROM purchase_session_recovery WHERE operation_id = ?') {
      const get = statement.get.bind(statement);
      t.mock.method(statement, 'get', id => { reads.push(id); return get(id); });
    }
    return statement;
  });
  const result = await postJson(h, `/portal/api/purchase/${purchase.id}/view`, { token: purchase.token });
  assert.equal(result.status, 200);
  assert.equal(result.body.linkChanged, undefined);
  assert.deepEqual(reads, [purchase.id]);
});
