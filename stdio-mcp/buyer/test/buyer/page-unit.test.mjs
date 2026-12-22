import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { approvalCard, createPageApproval, EXPIRED } from '../../src/page.mjs';
import { createFixtureSeller, createLoopbackSeller, createOfflineWallet, EVIDENCE_MODE, fixtureOffer, NETWORK } from '../../src/adapters.mjs';

const purchase = {purchaseId: 'test', terms: {listingId: 'report', seller: 'seller', payee: 'payee', price: {amount: '1'}},
  request: 'exact request <script>', feeCeiling: '0.3', capRemaining: '4', termsHash: 'a'.repeat(64), evidenceMode: 'simulated-fixture'};
const card = approvalCard(1, purchase);
const stoppedMessage = 'Writes are stopped';

function request(url, action, headers = {}, body = '', hold = false) {
  const started = Promise.withResolvers();
  let req;
  const done = new Promise((resolve, reject) => {
    req = http.request(action ? url + '/' + action : url, {agent: false, method: action ? 'POST' : 'GET', headers}, res => {
      let text = '';
      res.setEncoding('utf8').on('data', chunk => { text += chunk; });
      res.on('end', () => resolve({status: res.statusCode, headers: res.headers, text}));
    });
    req.on('error', reject);
    if (hold) req.on('continue', started.resolve);
    else req.end(body);
  });
  return hold ? started.promise.then(() => ({done, finish: () => req.end('x')})) : done;
}

// Node sends Continue when the server has received the headers and dispatches the request.
const unfinished = (url, action) => request(url, action, {expect: '100-continue', 'content-length': 1}, '', true);
const closed = url => assert.rejects(request(url), {code: 'ECONNREFUSED'});

function setup(t, options = {}) {
  t.mock.timers.enable({apis: ['setInterval', ...(options.timers ?? [])]});
  const clock = {now: 1000, stopped: false};
  const page = createPageApproval({now: () => clock.now});
  const prepare = (expiresAt = 2000, stopped = () => clock.stopped) => page.prepare({card, expiresAt, stopped});
  const writes = [];
  const lease = {write(url) { writes.push(url); return Buffer.byteLength(url); }};
  async function display(prepared, terminal = lease) {
    const link = await prepared;
    try {
      if (terminal.write(link.url) !== Buffer.byteLength(link.url)) throw Error('short write');
      link.activate();
    } catch (error) {
      link.cancel();
      throw error;
    }
    return link;
  }
  return {clock, page, prepare, writes, display, live: () => display(prepare()), witness: () => prepare(500_000, () => false)};
}

async function cancel(link) {
  link.cancel();
  await assert.rejects(link.decision, {message: 'approval_cancelled'});
}

test('KILL during pending page revokes the code and returns exact stopped message', async t => {
  const h = setup(t), witness = await h.witness();
  for (const poll of [false, true]) {
    const link = await h.live();
    h.clock.stopped = true;
    const refusal = assert.rejects(link.decision, {message: stoppedMessage});
    if (poll) t.mock.timers.tick(25);
    const response = await request(link.url, 'approve');
    assert.equal(response.status, 404);
    if (!poll) assert.equal(response.text, stoppedMessage);
    await refusal;
    await assert.rejects(h.prepare(), {message: stoppedMessage});
    h.clock.stopped = false;
  }
  await cancel(witness);
});

test('five-minute expired code cannot approve and returns exact error', async t => {
  assert.equal(EXPIRED, 'Approval expired; run prepare again');
  const h = setup(t), link = await h.display(h.prepare(Number.MAX_SAFE_INTEGER));
  h.clock.now += 300_000;
  const refusal = assert.rejects(link.decision, {message: EXPIRED});
  const response = await request(link.url, 'approve');
  assert.equal(response.status, 404);
  assert.equal(response.text, EXPIRED);
  await refusal;
  await closed(link.url);
});

test('page instant table: invalid expiries refuse; a valid one works until expiresAt - 1 only', async t => {
  const h = setup(t), listen = t.mock.method(http.Server.prototype, 'listen');
  for (const expiresAt of [undefined, null, NaN, '2000', '1700000000000', -1, 1.5, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(h.display(h.page.prepare({card, expiresAt, stopped: () => false})), {message: 'approval_expiry_invalid'});
  }
  await assert.rejects(h.prepare(0), {message: EXPIRED});
  assert.equal(listen.mock.callCount(), 0);
  assert.deepEqual(h.writes, []);
  for (const at of [1999, 2000, 2001, 9999]) {
    for (const action of [undefined, 'approve']) {
      const link = await h.live();
      h.clock.now = at;
      const decision = at < 2000 ? link.decision : assert.rejects(link.decision, {message: EXPIRED});
      const response = await request(link.url, action);
      if (at < 2000) {
        assert.equal(response.status, 200);
        if (action) assert.equal(await decision, true);
        else { assert.match(response.text, /BUY report/); await cancel(link); }
      } else {
        assert.notEqual(response.status, 200);
        await decision;
      }
      h.clock.now = 1000;
    }
  }
});

test('non-loopback Host and foreign/null/malformed Origin are refused', async t => {
  const h = setup(t), link = await h.live();
  for (const headers of [{host: 'other.invalid'}, {host: '127.0.0.1:1'}, {origin: 'https://other.invalid'},
    {origin: 'null'}, {origin: 'malformed'}]) {
    assert.equal((await request(link.url, 'approve', headers)).status, 403);
  }
  assert.equal((await request(link.url, 'deny', {origin: new URL(link.url).origin})).status, 200);
  assert.equal(await link.decision, false);
});

test('GET of a live approval link does not decide: GET then approving POST on the same link', async t => {
  const h = setup(t), witness = await h.witness(), link = await h.live();
  assert.deepEqual(h.writes, [link.url]);
  const {pathname} = new URL(link.url);
  assert.match(pathname, /^\/a\/[A-Za-z0-9_-]{43}$/);
  assert.equal((await request(link.url + 'x')).status, 404);
  assert.equal((await request(link.url, 'ack')).status, 405);
  const {status, headers, text} = await request(link.url);
  assert.equal(status, 200);
  assert.equal(headers['referrer-policy'], 'same-origin');
  assert.equal(headers['cache-control'], 'no-store');
  assert.equal(headers['x-frame-options'], 'DENY');
  assert.match(headers['content-security-policy'], /form-action 'self'; frame-ancestors 'none'/);
  assert.match(text, /exact request &lt;script&gt;/);
  assert.match(text, /<code>a{16}<\/code>/);
  for (const action of ['approve', 'deny']) assert.ok(text.includes('action="' + pathname + '/' + action + '"'));
  assert.throws(link.activate);
  assert.equal((await request(link.url, 'approve')).status, 200);
  assert.equal(await link.decision, true);
  assert.notEqual((await request(link.url, 'approve')).status, 200);
  await cancel(witness);
});

test('conflicting POSTs on one approval link: approve then deny, and deny then approve', async t => {
  const h = setup(t), witness = await h.witness();
  for (const [first, second] of [['approve', 'deny'], ['deny', 'approve']]) {
    const link = await h.live();
    assert.equal((await request(link.url, first)).status, 200);
    assert.notEqual((await request(link.url, second)).status, 200);
    assert.equal(await link.decision, first === 'approve');
  }
  await cancel(witness);
});

test('two unfinished POSTs on one approval link: only the first decides', async t => {
  const h = setup(t);
  for (const [second, expire] of [['approve', false], ['deny', false], ['deny', true]]) {
    const link = await h.live(), decisions = [];
    const settled = link.decision.then(value => decisions.push(value), error => decisions.push(error.message));
    const first = await unfinished(link.url, 'approve');
    const other = await request(link.url, second);
    assert.equal(other.status, 410);
    assert.match(other.text, /Already decided/);
    assert.deepEqual(decisions, []);
    if (expire) h.clock.now = 2000;
    first.finish();
    assert.equal((await first.done).status === 200, !expire);
    await settled;
    assert.deepEqual(decisions, [expire ? EXPIRED : true]);
    await closed(link.url);
  }
});

test('failed or short terminal write cancels an inert prepared link', async t => {
  const h = setup(t), witness = await h.witness(), wallet = createOfflineWallet();
  for (const failure of ['throw', 'short', 'abort']) {
    const link = await h.prepare();
    const effect = link.decision.then(approved => approved && wallet.start({}, 'test'));
    const refused = assert.rejects(effect, {message: 'approval_cancelled'});
    for (const action of [undefined, 'approve']) assert.equal((await request(link.url, action)).status, 404);
    if (failure === 'abort') await h.display(link);
    else await assert.rejects(h.display(link, {write(url) {
      assert.equal(url, link.url);
      if (failure === 'throw') throw Error('write failed');
      return Buffer.byteLength(url) - 1;
    }}), /write failed|short write/);
    link.cancel();
    link.cancel();
    assert.throws(link.activate);
    assert.equal((await request(link.url, 'approve')).status, 404);
    await refused;
  }
  assert.deepEqual(wallet.calls, []);
  await cancel(witness);
});

async function listenOnLoopback(t, respond) {
  const server = http.createServer(respond);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  return 'http://127.0.0.1:' + server.address().port;
}

test('page listener closes after every way an approval ends', async t => {
  const originalListen = http.Server.prototype.listen;
  const blocker = new URL(await listenOnLoopback(t, () => {}));
  const h = setup(t), listen = t.mock.method(http.Server.prototype, 'listen');
  const unref = t.mock.method(http.Server.prototype, 'unref');
  listen.mock.mockImplementationOnce(function () {
    return originalListen.call(this, Number(blocker.port), '127.0.0.1');
  });
  const failed = [h.display(h.prepare()), h.display(h.prepare())];
  await Promise.all(failed.map(pending => assert.rejects(pending, {code: 'EADDRINUSE'})));
  assert.deepEqual(h.writes, []);
  for (const end of ['approve', 'deny', 'cancel', 'stop', 'expire', 'expire prepared', 'expire activation', 'cancel prepared']) {
    h.clock.now = 1000;
    h.clock.stopped = false;
    const link = await h.prepare();
    if (!end.includes('prepared') && end !== 'expire activation') await h.display(link);
    if (['approve', 'deny'].includes(end)) {
      assert.equal((await request(link.url, end)).status, 200);
      assert.equal(await link.decision, end === 'approve');
    } else if (end.startsWith('cancel')) {
      await cancel(link);
      assert.throws(link.activate);
    } else {
      h.clock.stopped = end === 'stop';
      if (!h.clock.stopped) h.clock.now = 2000;
      const message = h.clock.stopped ? stoppedMessage : EXPIRED;
      if (end === 'expire activation') assert.throws(link.activate, {message});
      else t.mock.timers.tick(25);
      await assert.rejects(link.decision, {message});
    }
    await closed(link.url);
  }
  assert.equal(unref.mock.callCount(), 8);
  assert.equal(listen.mock.callCount(), 9);
});

test('a prepared link keeps its port when another approval ends', async t => {
  const h = setup(t), listen = t.mock.method(http.Server.prototype, 'listen');
  for (const mode of ['prepared', 'active', 'overlap', 'failed activation']) {
    h.clock.now = 1000;
    const before = listen.mock.callCount();
    const first = h.prepare();
    if (mode === 'active') await h.display(first);
    else if (mode !== 'overlap') await first;
    const [a, b] = await Promise.all([first, h.witness()]);
    assert.equal(new URL(a.url).origin, new URL(b.url).origin);
    assert.notEqual(a.url, b.url);
    assert.equal((await request(b.url)).status, 404);
    if (mode === 'failed activation') {
      h.clock.now = 2000;
      assert.throws(a.activate, {message: EXPIRED});
      await assert.rejects(a.decision, {message: EXPIRED});
    } else {
      if (mode !== 'active') await h.display(a);
      assert.equal((await request(a.url, 'approve')).status, 200);
      assert.equal(await a.decision, true);
    }
    assert.equal((await request(b.url)).status, 404);
    await h.display(b);
    assert.match((await request(b.url)).text, /BUY report/);
    assert.equal((await request(b.url, 'approve')).status, 200);
    assert.equal(await b.decision, true);
    assert.equal(listen.mock.callCount(), before + 1);
    await closed(b.url);
  }
});

test('closing the page drains pending binds and revokes an unfinished POST before a fresh page opens', async t => {
  const h = setup(t);
  const pending = h.prepare();
  await Promise.all([assert.rejects(pending), h.page.close()]);
  const page = createPageApproval({now: () => 1000});
  const link = await h.display(page.prepare({card, expiresAt: 2000, stopped: () => false}));
  const post = await unfinished(link.url, 'approve');
  const refused = assert.rejects(link.decision, {message: 'approval_cancelled'});
  await page.close();
  assert.notEqual((await post.done).status, 200);
  await refused;
  await closed(link.url);
  const fresh = createPageApproval({now: () => 1000});
  const next = await h.display(fresh.prepare({card, expiresAt: 2000, stopped: () => false}));
  assert.equal((await request(new URL(next.url).origin + new URL(link.url).pathname)).status, 404);
  await cancel(next);
});

test('a slow or oversized approval body cannot decide', async t => {
  const h = setup(t, {timers: ['setTimeout']});
  const link = await h.live();
  assert.notEqual((await request(link.url, 'approve', {}, 'x'.repeat(8193))).status, 200);
  const first = await unfinished(link.url, 'approve');
  t.mock.timers.tick(10_000);
  assert.notEqual((await first.done).status, 200);
  await cancel(link);
});

test('Start and Pay cards keep the write hashes, anchor and fee text', () => {
  const details = {...purchase, intent: {writes: [{kind: 'delegation', payloadHash: 'delegation'},
    {kind: 'identity-presentation', messageHash: 'identity'}, {kind: 'agreement-signature', agreementHash: 'agreement'},
    {kind: 'agreement-anchor', createPayloadHash: 'create', maxFeeOs: '300000000'}]}, anchor: {transactionHash: 'anchor'}};
  assert.deepEqual(approvalCard(1, details).rows.slice(-4).map(row => row[1]), ['delegation', 'identity', 'agreement', 'create max fee 0.3 DEM']);
  assert.deepEqual(approvalCard(2, details).rows.at(-1), ['Anchor tx', 'anchor']);
  assert.deepEqual(approvalCard(1, purchase), card);
});

test('a stop or expiry during binding releases the port without displaying a link', async t => {
  const h = setup(t), listen = t.mock.method(http.Server.prototype, 'listen');
  for (const stop of [true, false]) {
    const pending = h.display(h.prepare());
    h.clock.stopped = stop;
    if (!stop) h.clock.now = 2000;
    await assert.rejects(pending, {message: stop ? stoppedMessage : EXPIRED});
    assert.equal(listen.mock.calls.at(-1).this.listening, false);
    assert.deepEqual(h.writes, []);
    h.clock.stopped = false;
  }
});

test('loopback fixture refuses dot-only Listing IDs before any request instead of reading another route', async t => {
  const seen = [];
  const origin = await listenOnLoopback(t, (req, res) => {
    seen.push(req.url);
    res.setHeader('content-type', 'application/json');
    res.setHeader('x-dacs-simulation', 'simulated-fixture');
    const listingId = req.url === '/' ? '..' : req.url === '/quote/' ? '.' : decodeURIComponent(req.url.slice('/quote/'.length));
    res.end(JSON.stringify({...fixtureOffer(1000), listingId}));
  });
  const seller = createLoopbackSeller(origin);
  for (const id of ['.', '..']) await assert.rejects(seller.quote(id), {message: 'unknown_listing'});
  assert.deepEqual(seen, []);
  assert.equal((await seller.quote('report')).listingId, 'report');
  assert.deepEqual(seen, ['/quote/report']);
});

test('fixture response over 64 KiB stops reading and refuses', async t => {
  const origin = await listenOnLoopback(t, (req, res) => {
    if (req.url === '/listings') res.setHeader('x-dacs-simulation', EVIDENCE_MODE);
    res.end(JSON.stringify('x'.repeat(65535)));
  });
  const seller = createLoopbackSeller(origin);
  await assert.rejects(seller.list(), {message: 'fixture_response_too_large'});
  await assert.rejects(seller.quote('report'), {message: 'fixture_read_refused'});
});

test('fixture response past 3 s refuses at the deadline and ignores a late answer', {timeout: 8000}, async t => {
  const open = Promise.withResolvers(), aborted = Promise.withResolvers();
  const origin = await listenOnLoopback(t, (req, res) => {
    res.on('close', () => aborted.resolve(!res.writableFinished));
    res.setHeader('x-dacs-simulation', EVIDENCE_MODE);
    res.write('[');
    open.resolve(res);
  });
  const answer = createLoopbackSeller(origin).list();
  const res = await open.promise;
  await assert.rejects(answer, {message: 'fixture_timeout'});
  assert.equal(await aborted.promise, true);
  res.end(']');
  await assert.rejects(answer, {message: 'fixture_timeout'});
});

test('a late fixture response cannot supply a body after timeout', async t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const late = Promise.withResolvers();
  let signal;
  t.mock.method(globalThis, 'fetch', (_, options) => { signal = options.signal; return late.promise; });
  const answer = createLoopbackSeller('http://127.0.0.1').list();
  t.mock.timers.tick(2999);
  assert.equal(signal.aborted, false);
  t.mock.timers.tick(1);
  await assert.rejects(answer, {message: 'fixture_timeout'});
  assert.equal(signal.aborted, true);
  const cancel = t.mock.fn();
  late.resolve({ok: true, headers: new Headers({'x-dacs-simulation': EVIDENCE_MODE}), body: {cancel}});
  await assert.rejects(answer, {message: 'fixture_timeout'});
  assert.equal(cancel.mock.callCount(), 1);
});

test('fixture redirect refuses without following its target', async t => {
  const seen = [];
  const origin = await listenOnLoopback(t, (req, res) => {
    seen.push(req.url);
    res.writeHead(302, {location: '/target'}).end();
  });
  await assert.rejects(createLoopbackSeller(origin).list(), TypeError);
  assert.deepEqual(seen, ['/listings']);
});

test('non-loopback fixture address refuses before request', t => {
  const fetch = t.mock.method(globalThis, 'fetch', () => assert.fail('unexpected fetch'));
  for (const origin of ['http://fixture.invalid', 'https://127.0.0.1', 'http://u@127.0.0.1', 'http://[::1]/path',
    'http://127.0.0.1/?q', 'http://127.0.0.1/#f']) {
    assert.throws(() => createLoopbackSeller(origin), {message: 'fixture_url_refused'});
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test('offline Start and Pay return simulated results with no spend or network', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', () => assert.fail('unexpected fetch'));
  const sign = t.mock.fn(assert.fail), spend = t.mock.fn(assert.fail);
  const wallet = createOfflineWallet();
  assert.equal(EVIDENCE_MODE, 'simulated-fixture');
  assert.equal(NETWORK, 'demos-testnet');
  assert.equal(wallet.mode, EVIDENCE_MODE);
  const started = await wallet.start({}, 'test', {sign, spend});
  assert.equal(started.reservedMaximumOs, '0');
  assert.equal(started.actualFeeOs, '0');
  assert.deepEqual(Object.values(started.writes).map(write => write.state), Array(4).fill('simulated'));
  assert.equal(wallet.calls[0].step, 'start');
  const paid = await wallet.purchase(purchase.terms, 'test', {sign, spend});
  assert.equal(paid.kind, 'simulated-receipt');
  assert.equal(paid.actualSpendOs, '0');
  assert.equal(paid.transactionHash, null);
  assert.equal(wallet.calls[1].step, 'purchase');
  for (const spy of [fetch, sign, spend]) assert.equal(spy.mock.callCount(), 0);
});

test('the fixture seller renews its default offer only at expiry', async () => {
  let time = 1000;
  const seller = createFixtureSeller(undefined, {now: () => time});
  const offer = fixtureOffer(time), fixed = createFixtureSeller(offer, {now: () => time});
  assert.deepEqual(await seller.list(), [offer]);
  time = offer.expiresAt - 1;
  assert.deepEqual(await seller.quote(offer.listingId), offer);
  time++;
  assert.deepEqual(await seller.list(), [fixtureOffer(time)]);
  assert.deepEqual(await fixed.list(), [offer]);
});

test('an unreadable approval card returns a bad request without disclosing its link', {timeout: 2000}, async t => {
  const h = setup(t);
  const link = await h.display(h.page.prepare({card: {...card, digest: undefined}, expiresAt: 2000, stopped: () => false}));
  const response = await request(link.url);
  assert.equal(response.status, 400);
  assert.equal(response.text, 'Bad request');
  await cancel(link);
});

test('the fixture returns a list of any length within the byte limit and refuses a body that is not a list', async t => {
  let body = Array(101).fill(fixtureOffer(1000));
  const origin = await listenOnLoopback(t, (_req, res) => {
    res.setHeader('x-dacs-simulation', EVIDENCE_MODE);
    res.end(JSON.stringify(body));
  });
  const seller = createLoopbackSeller(origin);
  assert.deepEqual(await seller.list(), body);
  body = {listings: body};
  await assert.rejects(seller.list(), {message: 'invalid_listings'});
});
