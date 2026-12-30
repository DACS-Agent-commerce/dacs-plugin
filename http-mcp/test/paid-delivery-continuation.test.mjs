// The installed purchase service settles a fixture transfer. Only the protocol step that asks the seller is scripted.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';
import './helpers/lift-purchase-hold.mjs';

const { paidPurchase, until } = await import('./helpers/paid-readback-world.mjs');
const { postJson } = await import('./helpers/switch-on-world.mjs');

async function purchase(t, answer) {
  const realNow = Date.now, reports = [];
  let elapsed = 0;
  t.mock.method(Date, 'now', () => realNow() + elapsed);
  const p = await paidPurchase(t, { settings: { intentApproval: 'on', portalAutoAdvance: 'off' },
    async delivery(operation) {
      reports.push([operation.id, p.services().coordinates.get(operation.id).reportedTxHash]);
      await answer(reports.length, save);
    } });
  const { operationId: id, accountId } = p, token = p.services().ops.handoffTokenFor(id);
  const read = () => p.services().ops.get(accountId, id);
  function save(changes) {
    const { state } = read();
    p.w.h.app.db.prepare('UPDATE operations SET state = ?, updated_at = ? WHERE id = ?')
      .run(JSON.stringify({ ...state, protocol: { ...state.protocol, ...changes } }), new Date(Date.now()).toISOString(), id);
  }
  const approvals = () => p.w.h.app.db.prepare('SELECT * FROM approvals WHERE operation_id = ?').all(id);
  const original = approvals();
  const post = (path, body = {}) => postJson(p.w.h, '/portal/api/purchase/' + id + '/' + path, { token, ...body });
  const check = () => p.services().switchOn.routeInputs.portal.restartCheck;
  return { p, post, reports, save, read, check, advance(ms) { elapsed += ms; },
    async pass(ms) {
      elapsed += ms;
      await check().retryPaid(new AbortController().signal, 20);
      await check().drain();
    },
    unchanged() {
      const { coordinates, ops } = p.services();
      const saved = coordinates.get(id);
      assert.deepEqual([saved.handoffs, saved.reportedTxHash], [1, p.signed.hash]);
      for (const report of reports) assert.deepEqual(report, [id, p.signed.hash]);
      assert.equal(ops.history(id).filter(e => e.type === 'settled_verified').length, 1);
      assert.deepEqual(approvals(), original);
      assert.deepEqual([p.node.sent, p.w.captured.walletRequests], [[], []]);
    } };
}

const pending = { stage: 'payment-observed', delivery: null };
const delivered = { stage: 'delivered', delivery: { status: 'delivered' } };
const handoff = (status, error, answerClass) => ({ payment: { route: DACS_SELLER_HTTP_PATHS.payments, revision: 1,
  stage: 'answered', answerClass, refusal: { status, error, message: 'untrusted seller text' } } });

for (const restart of [false, true]) test(`unreachable seller returns after a disconnect, 502, 503 and timeout without a page${restart ? ' across restart' : ''}`, async t => {
  const w = await purchase(t, (n, save) => {
    if (n === 1) save({ ...pending, attempts: [{ step: 'native-evidence', outcome: 'held', reason: 'connection lost' }] });
    else if (n <= 3) save({ delegatedCommandHandoffs: handoff(n === 2 ? 502 : 503, 'unavailable', 'unknown') });
    else if (n === 4) throw Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' });
    else save(delivered);
  });
  assert.equal((await w.p.verify()).verification.outcome, 'verified');
  await w.pass(15_000);
  assert.equal(w.reports.length, 2);
  if (restart) assert.equal(await w.p.restart(), 'verified');
  assert.equal(w.reports.length, 2);
  for (const ms of [30_000, 60_000, 120_000]) await w.pass(ms);
  assert.equal(w.read().state.protocol.stage, 'delivered');
  await w.pass(300_000);
  assert.equal(w.reports.length, 5);
  w.unchanged();
});

test('the server continues past handoff, seller access and delivery deadline without extending the page', async t => {
  const w = await purchase(t, (n, save) => save(n === 1 ? pending : delivered));
  await w.p.verify();
  const live = await w.post('view');
  assert.equal(live.status, 200);
  assert.match(live.body.evidence.protocol.next, /Paid\. We are still telling the seller\./);
  assert.doesNotMatch(live.body.evidence.protocol.next, /check again|press|click/i);
  const deadline = Date.now() + 1_000;
  w.advance(Date.parse(w.read().handoffExpiresAt) - Date.now() + 1_000);
  w.save({ sessionCommandCapability: { expiresAt: deadline }, agreement: { artifact: { terms: { deadline } }, terms: { deadline } } });
  assert.ok(Date.now() > deadline);
  const ended = await w.post('view');
  assert.equal(ended.status, 200);
  assert.equal(ended.body.linkReadbackOnly, true);
  assert.match(ended.body.evidence.next, /still telling the seller/i);
  assert.equal((await w.post('protocol/recheck', { resume: true })).status, 404);
  assert.notEqual((await w.post('approve')).status, 200);
  await w.pass(15_000);
  assert.equal(w.read().state.protocol.stage, 'delivered');
  assert.equal(w.reports.length, 2);
  w.unchanged();
});

test('a definite signed refusal is shown and neither the timer nor the page reports it again', async t => {
  const w = await purchase(t, (n, save) => save(n === 1 ? pending : { delegatedCommandHandoffs: handoff(403, 'refused', 'definite') }));
  await w.p.verify();
  await w.pass(15_000);
  const view = await w.post('view');
  assert.equal(view.status, 200);
  assert.match(view.body.evidence.protocol.next, /seller refused/);
  assert.doesNotMatch(view.body.evidence.protocol.next, /still telling|untrusted|check again/i);
  assert.equal((await w.post('protocol/recheck')).status, 200);
  await w.pass(300_000);
  assert.equal(w.reports.length, 2);
  w.unchanged();
});

test('a page recheck and a second server cannot overlap a report in either direction', async t => {
  let finish;
  const w = await purchase(t, (n, save) => {
    if (n === 1) return save(pending);
    return new Promise(resolve => { finish = resolve; });
  });
  await w.p.verify();
  const logs = [], other = await w.p.secondServer(logs);
  await until(() => w.p.outcomes(logs).includes('verified'));
  const check = other.services.switchOn.routeInputs.portal.restartCheck;
  t.mock.timers.enable({ apis: ['setInterval'] });
  const page = w.post('protocol/recheck');
  await until(() => Boolean(finish));
  try {
    for (let i = 0; i < 30; i++) {
      w.advance(10_000);
      t.mock.timers.tick(10_000);
    }
    w.advance(1);
    await check.retryPaid(new AbortController().signal, 20);
    assert.equal(w.reports.length, 2);
  } finally { finish(); await page; }
  finish = null;
  await check.retryPaid(new AbortController().signal, 20);
  await until(() => Boolean(finish));
  try {
    const response = await w.post('protocol/recheck');
    assert.equal(response.status, 200);
    assert.equal(w.reports.length, 3);
  } finally { finish(); await check.drain(); }
  w.unchanged();
});

const hour = 3_600_000, week = 7 * 24 * hour;
const review = { step: 'native-evidence', outcome: 'held', retryLateReport: 'seller-review' };
const marked = { ...pending, attempts: [review] };
function schedule(w) {
  return JSON.parse(w.p.w.h.app.db.prepare('SELECT value FROM meta WHERE key = ?').get('delivery/' + w.p.operationId).value);
}

test('the buyer can ask during the hour and after day seven without restarting automatic reports', async t => {
  const w = await purchase(t, (_, save) => save(marked));
  await w.p.verify();
  const view = await w.post('view'), id = w.p.operationId;
  assert.deepEqual([view.status, view.body.status, w.read().state.protocol.stage], [200, 'settled_verified', pending.stage]);
  const text = `The seller has to check this payment. Do not pay again. Keep your order number: ${id}.`;
  assert.equal(view.body.evidence.next, text);
  assert.equal(view.body.evidence.protocol.next, text);
  const included = w.p.services().coordinates.get(id).observation.observation.includedAt;
  const first = schedule(w);
  assert.equal(first.end, included + week);
  await w.pass(20 * 60_000);
  assert.equal(w.reports.length, 1);
  assert.equal((await w.post('protocol/recheck')).status, 200);
  assert.equal(w.reports.length, 2);
  const afterClick = schedule(w);
  assert.ok(afterClick.nextAt >= first.nextAt + 20 * 60_000);
  assert.equal(await w.p.restart(), 'verified');
  assert.deepEqual(schedule(w), afterClick);
  await w.pass(45 * 60_000);
  assert.equal(w.reports.length, 2, 'the page answer moved the hour forward');
  await w.pass(15 * 60_000);
  assert.equal(w.reports.length, 3);
  await w.pass(first.end - Date.now() + 1);
  assert.equal(w.reports.length, 3);
  assert.equal((await w.post('protocol/recheck')).status, 200);
  assert.equal(w.reports.length, 4);
  assert.equal(schedule(w).nextAt, first.end);
  await w.pass(hour);
  assert.equal(w.reports.length, 4);
  w.unchanged();
});

test('delivery after seller review restores the delivered page and ends automatic reports', async t => {
  const w = await purchase(t, (n, save) => save(n === 1 ? marked : delivered));
  await w.p.verify();
  await w.pass(hour);
  const view = await w.post('view');
  assert.deepEqual([view.status, view.body.status, w.read().state.protocol.stage], [200, 'settled_verified', 'delivered']);
  assert.deepEqual(w.read().state.protocol.delivery, delivered.delivery);
  assert.doesNotMatch(view.body.evidence.protocol.next ?? '', /seller has to check|still telling|seller refused/i);
  assert.doesNotMatch(view.body.evidence.next ?? '', /seller has to check|still telling|seller refused/i);
  await w.pass(hour);
  assert.equal(w.reports.length, 2);
  w.unchanged();
});

test('a signed refusal takes precedence even if the last attempt still carries seller review', async t => {
  const w = await purchase(t, (n, save) => save(n === 1 ? marked : { delegatedCommandHandoffs: handoff(403, 'refused', 'definite') }));
  await w.p.verify();
  await w.pass(hour);
  const view = await w.post('view');
  assert.equal(view.status, 200);
  assert.equal(view.body.evidence.protocol.next, `Paid. The seller refused the payment report. Do not pay again. Keep your order number: ${w.p.operationId}.`);
  assert.equal((await w.post('protocol/recheck')).status, 200);
  await w.pass(hour);
  assert.equal(w.reports.length, 2);
  w.unchanged();
});

test('an unsigned 408 on the page clears seller review and reinstates the short gap', async t => {
  const w = await purchase(t, (n, save) => save(n === 1 ? marked : { attempts: [review, { ...review, retryLateReport: 'unsigned-408' }] }));
  await w.p.verify();
  assert.equal((await w.post('protocol/recheck')).status, 200);
  assert.equal(schedule(w).delay, 15_000);
  const view = await w.post('view');
  assert.equal(view.body.evidence.protocol.next, `Paid. We are still telling the seller. Do not pay again. Keep your order number: ${w.p.operationId}.`);
  await w.pass(15_000);
  assert.equal(w.reports.length, 3);
  assert.equal(schedule(w).delay, 30_000);
  w.unchanged();
});
