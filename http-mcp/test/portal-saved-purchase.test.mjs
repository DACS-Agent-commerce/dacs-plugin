// What a buyer is shown of a purchase that is already saved, with SDK purchases on and the paid purchase path held as shipped:
// the purchase page's view, its ledger and the two status tools. helpers/saved-purchase.mjs saves the purchases, so nothing
// here shows that one can be prepared. The node is a scripted double on an .invalid origin.
import test from 'node:test';
import assert from 'node:assert/strict';
import { OperationError } from '../src/operations.mjs';
import { openDatabase } from '../src/store/database.mjs';
import { databaseRows } from './helpers/database-rows.mjs';
import { linkedUser, toolRaw } from './helpers/flows.mjs';
import { purchaseOperation, purchaseService, startPortal } from './helpers/portal-world.mjs';
import { savedPurchase } from './helpers/saved-purchase.mjs';
import { postJson, recordingClient, switchOnHarness } from './helpers/switch-on-world.mjs';

const HOUR_MS = 3_600_000;
const hoursFromNow = (hours) => new Date(Date.now() + hours * HOUR_MS).toISOString();
const absentPurchase = { status: 404, body: { error: 'not_found', message: 'operation not found' } };
const stageOf = (ledger, name) => ledger.stages.find((stage) => stage.name === name);

/** The enabled server as shipped, with a linked buyer. `effects()` lists everything a read must leave as it was. */
async function savedWorld(t, env = {}) {
  const { purchaseClientNamespace, factories } = recordingClient();
  const { h, node, origins } = await switchOnHarness(t, { env: { DACS_INTENT_APPROVAL: 'on', ...env }, appOptions: { purchaseClientNamespace } });
  const user = await linkedUser(h, 'dacs.account.read dacs.purchases.write');
  const signatures = t.mock.method(user.wallet, 'signHex').mock;
  const post = ({ id, token }, route, body = {}) => postJson(h, `/portal/api/purchase/${id}/${route}`, { token, ...body });
  return {
    h, user, post,
    save: (options) => savedPurchase(h, user, options),
    stored: ({ operation }) => h.app.services.ops.get(operation.accountId, operation.id),
    raw: ({ id }, name, args = {}) => toolRaw(h, user, name, { operationId: id, ...args }),
    effects: () => ({ rows: databaseRows(h.app.db), nodeReads: [...node.reads], requests: origins.length,signatures: signatures.callCount(),
      transactions: h.chain.txs.size, nonce: h.chain.nonceOf(user.wallet.address), sessions: factories.filter((options) => !options.passiveOnly).length }),
  };
}

test('a saved purchase is shown only to its own open link, and a cancelled or elapsed one is shown as that while nothing is saved', async (t) => {
  const { h, user, post, save, stored, effects } = await savedWorld(t);
  const own = save({ key: 'own' }), other = save({ key: 'other' }), lapsed = save({ key: 'lapsed', handoffExpiresAt: hoursFromNow(-1) });
  const cancelled = save({ key: 'cancelled', status: 'cancelled' }), elapsed = save({ key: 'elapsed', approvalExpiresAt: hoursFromNow(-1) });
  assert.deepEqual([own, cancelled, elapsed].map((purchase) => stored(purchase).status), ['agreement_pending', 'cancelled', 'agreement_pending'], 'as saved');
  const before = effects();

  const changed = (own.token[0] === 'A' ? 'B' : 'A') + own.token.slice(1);
  for (const [label, body] of Object.entries({ omitted: {}, 'not a string': { token: 7 }, changed: { token: changed }, "another purchase's": { token: other.token } })) {
    assert.deepEqual(await postJson(h, `/portal/api/purchase/${own.id}/view`, body), absentPurchase, `${label} link`);
  }
  assert.deepEqual(await post(lapsed, 'view'), absentPurchase, 'ended link');
  assert.deepEqual(effects(), before, 'a refused read changes and starts nothing');

  const shown = {};
  for (const [name, purchase] of Object.entries({ own, cancelled, elapsed })) {
    const { status, body } = await post(purchase, 'view');
    assert.deepEqual([status, body.id, body.linkExpiresAt], [200, purchase.id, purchase.operation.handoffExpiresAt], name);
    shown[name] = [body.status, body.canDecline];
  }
  assert.deepEqual(shown, { own: ['agreement_pending', true], cancelled: ['cancelled', undefined], elapsed: ['expired', undefined] });
  assert.equal(stored(elapsed).status, 'agreement_pending', 'the read saves no expiry');

  for (const purchase of [cancelled, elapsed]) {
    const refused = await post(purchase, 'challenge', { address: user.wallet.address });
    assert.deepEqual([refused.status, refused.body.error], [409, 'purchase_path_held'], 'no approval is offered while the path is held');
  }
  assert.deepEqual(effects(), before);
});

test('a saved purchase past its approval window reads expired in the view and in its ledger, with its own history', async (t) => {
  const { h, post, save, stored, effects } = await savedWorld(t, { DACS_SHOWCASE_LEDGER: '1' });
  const open = save({ key: 'open' }), elapsed = save({ key: 'elapsed', approvalExpiresAt: hoursFromNow(-1) });
  for (const [purchase, reason] of [[open, 'TEST the open purchase'], [elapsed, 'TEST the elapsed purchase']]) h.app.services.ops.record(purchase.id, 'handoff_refused', { reason });
  const before = effects();

  const read = async (purchase) => {
    const { status, body } = await post(purchase, 'view');
    assert.equal(status, 200);
    assert.equal(body.linkExpiresAt, purchase.operation.handoffExpiresAt);
    assert.equal(Object.hasOwn(body, 'autoAdvance'), false);
    const { showcaseProgress: ledger } = body;
    return { page: body.status, ledger: ledger.status, negotiate: stageOf(ledger, 'Negotiate').state, history: stageOf(ledger, 'Settle').evidence.filter((row) => row.label === 'handoff_refused').map((row) => row.reason) };
  };
  assert.deepEqual(await read(elapsed), { page: 'expired', ledger: 'expired', negotiate: 'expired', history: ['TEST the elapsed purchase'] });
  const pending = await read(open);
  assert.deepEqual([pending.page, pending.ledger, pending.history], ['agreement_pending', 'agreement_pending', ['TEST the open purchase']]);
  assert.notEqual(pending.negotiate, 'expired', 'the control still has its approval window');
  assert.equal(stored(elapsed).status, 'agreement_pending');
  assert.deepEqual(effects(), before);
});

test('a purchase whose payment is unclear is never shown as unpaid, failed or expired, and three reads of it save nothing', async (t) => {
  const { post, raw, save, stored, effects } = await savedWorld(t, { DACS_SHOWCASE_LEDGER: '1' });
  const txHash = 'd'.repeat(64);
  const unclear = save({ status: 'payment_uncertain', approvalExpiresAt: hoursFromNow(-1), txHash });
  const before = effects();

  const status = await raw(unclear, 'get_purchase_status'), view = await post(unclear, 'view');
  assert.deepEqual(effects(), before, 'the status tool and the page ask no node');
  const verified = await raw(unclear, 'verify_deal', { txHash });
  assert.deepEqual(effects(), { ...before, nodeReads: [...before.nodeReads, 'getBlockByNumber'], requests: before.requests + 1 }, 'the recheck asks the node once');
  for (const { isError, content, structuredContent: answer } of [status, verified]) {
    assert.ok(!isError, content[0].text);
    assert.deepEqual([answer.operationId, answer.status, answer.approvalUrl], [unclear.id, 'payment_uncertain', null]);
    assert.doesNotMatch(content.map((part) => part.text).join('\n'), /not paid|unpaid|failed|expired/i);
  }
  const { verification } = verified.structuredContent;
  assert.deepEqual([verification.outcome, verification.observation.status], ['readback_only', 'unavailable'], 'an unreadable payment is not reported as missing');
  assert.deepEqual([view.status, view.body.status, view.body.evidence.reportedTxHash, view.body.canDecline], [200, 'payment_uncertain', txHash, undefined]);
  const { showcaseProgress: ledger } = view.body, settle = stageOf(ledger, 'Settle');
  assert.deepEqual([ledger.status, settle.state], ['payment_uncertain', 'unknown']);
  assert.ok(settle.reason.endsWith('Original operation is readback-only; do not pay again.'), settle.reason);
  assert.deepEqual(ledger.stages.filter(({ state }) => ['failed', 'expired', 'cancelled'].includes(state)), []);
  assert.equal(stored(unclear).status, 'payment_uncertain');
});

test('a refused status read is answered as that refusal, never with the stored status', async (t) => {
  const { service } = purchaseService({ operation: purchaseOperation('op-relay', 'payment_uncertain') });
  const db = openDatabase(':memory:'), portal = await startPortal({ db, purchases: service });
  t.after(async () => { await portal.close(); db.close(); });
  assert.deepEqual([(await portal.post('view')).status, (await portal.post('view')).body.status], [200, 'payment_uncertain'], 'the control can be read');
  for (const [code, http] of [['not_configured', 503], ['not_found', 404]]) {
    service.status = () => { throw new OperationError(code, 'TEST the status cannot be read'); };
    assert.deepEqual(await portal.post('view'), { status: http, body: { error: code, message: 'TEST the status cannot be read' } });
  }
});
