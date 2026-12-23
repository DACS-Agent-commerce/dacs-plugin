import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { promisify } from 'node:util';
import { canonicalize, OperationError, PAID_WRITE_FEE_CEILING_OS } from '@kynesyslabs/dacs-client';
import { keylessAgreementProfile } from '@kynesyslabs/dacs-client/node-wallet';
import { TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
import {
  anchorCreateCard, APPROVAL_ARCHIVE_TEXT, approvalCard, assertShownText, createPageApproval, EXPIRED, feeCeilingLine, pageAnswer, pageFailure,
  paidWriteLines, PAYMENT_FEES_ROSE_TEXT, paymentWriteCard, stopGuard, untrustedRows, wholeTextRows,
} from '../../src/page.mjs';
import { createFixtureSeller, createLoopbackSeller, createOfflineWallet, EVIDENCE_MODE, fixtureOffer, NETWORK } from '../../src/adapters.mjs';
import { bindStdioTestnet } from '../../src/guards.mjs';

const purchase = {purchaseId: 'test', terms: {listingId: 'report', version: 1, seller: 'seller', payee: 'payee', price: {amount: '1'}},
  request: 'exact request <script>', feeCeiling: '0.3', capRemaining: '4', termsHash: 'a'.repeat(64), evidenceMode: 'simulated-fixture',
  intent: {writes: [{kind: 'delegation', payloadHash: 'd'}, {kind: 'identity-presentation', messageHash: 'i'},
    {kind: 'agreement-signature', agreementHash: 'g'}, {kind: 'agreement-anchor', createPayloadHash: 'c'}]}};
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

// The two paid writes. Both vectors have the members and values of a real preview of the installed wallet.
const PURCHASE = 'pur_ABCDEFGHIJKLMNOP', WALLET = '0x' + 'c6'.repeat(32), PAYEE = '0x' + '6e'.repeat(32), CHAIN = 'd5'.repeat(32);
const DEM = 1_000_000_000n, CEILING = BigInt(PAID_WRITE_FEE_CEILING_OS);
const sending = 'Signed in this page, validated by the node, then broadcast exactly once.';
const connection = {network: 'demos-testnet', chainIdentity: CHAIN, pinVersion: 'dacs-demos-testnet-identity/2026-10-21',
  endpoint: 'https://rpc.example.invalid/', transportAuthority: 'fixture-authority'};
const paymentInput = {purchaseId: PURCHASE, operationId: PURCHASE, feeCeilingOs: PAID_WRITE_FEE_CEILING_OS, chargedOs: '3000000000', content: {
  method: 'sendTransaction', address: WALLET,
  purpose: `Send 2.5 DEM from this embedded wallet to ${PAYEE}. Total debit 4.5 DEM: the amount, the SDK's 1 DEM gas and the node fees.`,
  content: {
    action: 'native DEM transfer', from: WALLET, to: PAYEE, amountOs: '2500000000', amountDem: '2.5', nonce: 1,
    debit: {sellerAmountDem: '2.5', sdkGasDem: '1', networkFeeDem: '1', rpcFeeDem: '0', additionalFeeDem: '0', totalDem: '4.5', totalOs: '4500000000',
      note: 'Everything this transaction commits to taking from this wallet.'},
    network: 'demos-testnet', evidence: 'Explicit source-supplied network pin.',
    networkBinding: {...connection, connectionId: '7f443ecb-c1e4-47eb-b06f-6811838ac214'},
    sending, nonceSource: 'prepared-native-plus-chain', observedNonce: 1, feeCeilingOs: PAID_WRITE_FEE_CEILING_OS, referenceBlock: 1,
  }}};
const createInput = {purchaseId: PURCHASE, operationId: PURCHASE, feeCeilingOs: PAID_WRITE_FEE_CEILING_OS, chargedOs: '0', content: {
  method: 'sendTransaction', address: WALLET, purpose: 'Create immutable Agreement for job JOB. Total debit 3 DEM (single node).',
  content: {
    kind: 'devnet-agreement-storage-create', action: 'immutable DACS storage anchor CREATE', artifactKind: 'Agreement', jobId: 'JOB',
    owner: 'did:demos:agent:' + WALLET.slice(2), wallet: WALLET, logicalAddress: 'dacs3:agreement:JOB', storageAddress: 'stor-' + 'b3'.repeat(20),
    programName: 'dacs3%3Aagreement%3AJOB', contentHash: '3e'.repeat(32), contentHashProfile: 'SDK CF-1 signed scope', envelopeHash: '0a'.repeat(32),
    storageBytes: 1846, exactStorageBytes: '{"jobId":"JOB"}', exactCreate: '{"data":{"jobId":"JOB"}}', nonce: 1, timestamp: 1_793_145_300_000,
    debit: {storageFeeDem: '1', sellerAmountDem: '0', sdkGasDem: '1', networkFeeDem: '1', rpcFeeDem: '0', additionalFeeDem: '0', totalDem: '3',
      totalOs: '3000000000', note: 'Complete debit: storage fee, SDK gas, network fee, RPC fee and zero additional fee.'},
    network: 'demos-testnet', chainIdentity: CHAIN,
    networkBinding: {source: 'devnet-agreement-transport/v1', bindingVersion: 'dacs-demos-network-binding/v1', bindingId: '2d'.repeat(32), ...connection},
    evidence: 'Explicit TEST/source pin.', sending, nonceSource: 'anchor-plan-plus-chain', observedNonce: 1,
    feeCeilingOs: PAID_WRITE_FEE_CEILING_OS, referenceBlock: 1,
  }}};
const CARDS = {create: {build: anchorCreateCard, input: createInput}, payment: {build: paymentWriteCard, input: paymentInput}};
const sha256 = text => createHash('sha256').update(text, 'utf8').digest('hex');
const demOf = os => { const [whole, part] = [os / DEM, os % DEM]; return whole + (part ? '.' + String(part).padStart(9, '0').replace(/0+$/, '') : ''); };

/** A copy of an input with one member changed. `undefined` removes it. The path is written with dots. */
function changed(input, changes) {
  const copy = structuredClone(input);
  for (const [path, value] of Object.entries(changes)) {
    const names = path.split('.'), last = names.pop(), owner = names.reduce((object, name) => object[name], copy);
    if (value === undefined) delete owner[last];
    else owner[last] = value;
  }
  return copy;
}
/** A copy with other fee parts whose totals and purpose fit again. Amounts are in OS. */
function withDebit(input, parts) {
  const {debit} = input.content.content, next = {...debit, ...Object.fromEntries(Object.entries(parts).map(([name, os]) => [name, demOf(os)]))};
  const osOf = text => { const [whole, part = ''] = text.split('.'); return BigInt(whole + part.padEnd(9, '0')); };
  const each = Object.entries(next).filter(([name]) => !['totalDem', 'totalOs', 'note'].includes(name)).map(([, dem]) => dem), total = each.reduce((sum, dem) => sum + osOf(dem), 0n);
  return changed(input, {'content.content.debit': {...next, totalDem: demOf(total), totalOs: String(total)},
    'content.purpose': input.content.purpose.replace(`Total debit ${debit.totalDem} DEM`, `Total debit ${demOf(total)} DEM`)});
}
const refusesWith = (code, action, name) => assert.throws(action, error => {
  assert.ok(error instanceof OperationError, name + ': ' + error?.stack);
  assert.equal(error.code, code, name);
  assert.doesNotMatch(error.message, /https?:|did:demos|0x[0-9a-f]{8}/, name);
  return true;
}, name);
const refusesCard = (build, input, changes, name) => refusesWith('approval_card_invalid', () => build(changed(input, changes)), name);

/** What a driver does with a card: show it, take the answer, compare the text, then permit and sign. Counts every step that has an effect. */
async function drive(t, makeCard, text) {
  const listen = t.mock.method(http.Server.prototype, 'listen'), effects = {pages: 0, permits: 0, signatures: 0};
  const page = createPageApproval({now: () => 1000});
  let code = null;
  try {
    const card = makeCard(), link = await page.prepare({card, expiresAt: 2000, stopped: stopGuard(() => false)});
    link.activate();
    await request(link.url, 'approve');
    assert.equal(await pageAnswer(link.decision), 'approved');
    assertShownText(card, text);
    effects.permits++;
    effects.signatures++;
  } catch (error) { code = error.code ?? String(error); }
  effects.pages = listen.mock.callCount();
  listen.mock.restore();
  await page.close();
  return {code, ...effects};
}

test('the fee line names one limit for the whole purchase, from the installed constant', () => {
  assert.deepEqual(paidWriteLines(PAID_WRITE_FEE_CEILING_OS), ['You pay for two writes: the Agreement record and the payment.',
    'At most 18 DEM on top of the price for this whole purchase: all network fees and the storage of the Agreement record together.',
    'Your permission for the seller session is a signature and costs nothing. The seller pays for its own payment and delivery records. Any other paid write would need its own approval.']);
  assert.match(feeCeilingLine('27000000000'), /^At most 27 DEM /);
  assert.match(feeCeilingLine('18500000000'), /^At most 18\.5 DEM /);
  for (const value of ['', '0', '018', '1.5', 18_000_000_000, undefined]) refusesWith('approval_card_invalid', () => feeCeilingLine(value), String(value));
  assert.doesNotMatch(readFileSync(new URL('../../src/page.mjs', import.meta.url), 'utf8'), /18 DEM|18000000000|18_000_000_000/);
  assert.equal(PAYMENT_FEES_ROSE_TEXT, 'Network fees have risen. This payment would take the purchase over its limit for fees, gas and storage, so nothing was sent. You can try again later or cancel.');
});

test('the Agreement CREATE page shows every member of the preview and both limits', async () => {
  const {content: preview} = createInput, {content} = preview, {debit} = content;
  const expected = [['Purchase', PURCHASE], ['Operation', PURCHASE], ['Wallet call', 'sendTransaction'], ['Wallet address', WALLET], ['Purpose', preview.purpose],
    ['Kind', content.kind], ['Action', content.action], ['Artifact kind', 'Agreement'], ['Job id', 'JOB'], ['Owner', content.owner], ['Wallet', WALLET],
    ['Logical address', content.logicalAddress], ['Storage address', content.storageAddress], ['Program name', content.programName],
    ['Content hash', content.contentHash], ['Content hash profile', content.contentHashProfile], ['Envelope hash', content.envelopeHash],
    ['Storage bytes', '1846'], ['Exact storage bytes', content.exactStorageBytes], ['Exact create', content.exactCreate], ['Nonce', '1'],
    ['Timestamp', '1793145300000'], ['Network', 'demos-testnet'], ['Chain identity', CHAIN], ['Evidence', content.evidence], ['Sending', sending],
    ['Nonce source', 'anchor-plan-plus-chain'], ['Observed nonce', '1'], ['Fee ceiling (OS)', PAID_WRITE_FEE_CEILING_OS], ['Approved at block height', '1'],
    ['Debit: Storage fee (DEM)', '1'], ['Debit: Seller amount (DEM)', '0'], ['Debit: Sdk gas (DEM)', '1'], ['Debit: Network fee (DEM)', '1'],
    ['Debit: Rpc fee (DEM)', '0'], ['Debit: Additional fee (DEM)', '0'], ['Debit: Total (DEM)', '3'], ['Debit: Total (OS)', '3000000000'], ['Debit: Note', debit.note],
    ['Network binding', canonicalize(content.networkBinding)], ['Limit for the whole purchase', feeCeilingLine(PAID_WRITE_FEE_CEILING_OS)],
    ['Fee limit for this write', '18 DEM'], ['This write adds', '3 DEM on top of the price'], ['Already charged for this purchase', '0 DEM'],
    ['SHA-256 of the whole text', sha256(canonicalize(preview))]];
  const card = anchorCreateCard(createInput);
  assert.deepEqual(card.rows, expected);
  assert.equal(card.digest, sha256(canonicalize(preview)));

  const lower = anchorCreateCard(changed(createInput, {feeCeilingOs: '17000000000', 'content.content.feeCeilingOs': '17000000000'}));
  assert.deepEqual(lower.rows.filter(([name]) => /limit/i.test(name)), [['Limit for the whole purchase', feeCeilingLine(PAID_WRITE_FEE_CEILING_OS)], ['Fee limit for this write', '17 DEM']]);
  // The installed client's own transport profile, and the publications a profile may carry.
  const local = {endpoint: 'https://rpc.example.invalid/', transportAuthority: 'test', connectionId: 'test'}, {chainIdentity} = TP1_APPROVED_IDENTITY_RECORD;
  const binding = await bindStdioTestnet({local, readAuthority: async ({sessionId}) => ({local, chainIdentity, sessionId, participants: [], provenance: 'test'})});
  const {transportBinding} = keylessAgreementProfile({binding, publicOrigin: 'https://wallet.example.invalid'});
  const real = {'content.content.networkBinding': transportBinding, 'content.content.chainIdentity': transportBinding.chainIdentity, 'content.content.network': transportBinding.network};
  assert.ok(anchorCreateCard(changed(createInput, real)));
  for (const name of ['settlementPublication', 'deliveryPublication', 'demoArtifactPublication']) {
    assert.ok(anchorCreateCard(changed(createInput, {[`content.content.networkBinding.${name}`]: {authority: 'TEST-x'}})), name);
  }
});

/** One changed fact per case. Each names the check that must refuse it. */
const INVALID_BOTH = {
  'another wallet call': {'content.method': 'sign'},
  'another action': {'content.content.action': 'other'},
  'another nonce source': {'content.content.nonceSource': 'other'},
  'a nonce the chain did not show': {'content.content.observedNonce': 2},
  'no nonce yet': {'content.content.nonce': 0, 'content.content.observedNonce': 0},
  'a nonce written as text': {'content.content.nonce': '1', 'content.content.observedNonce': '1'},
  'a negative height': {'content.content.referenceBlock': -1},
  'a fractional height': {'content.content.referenceBlock': 1.5},
  'an unsafe height': {'content.content.referenceBlock': 2 ** 53},
  'a text that is not one': {'content.content.evidence': 5},
  'a note that is not a text': {'content.content.debit.note': 5},
  'an empty text': {'content.content.evidence': ''},
  'a direction mark': {'content.content.evidence': 'a\u202eb'},
  'half a character pair': {'content.content.evidence': 'a\ud800'},
  'a part that does not add up': {'content.content.debit.networkFeeDem': '2'},
  'a part off by its ninth decimal': {'content.content.debit.networkFeeDem': '1.000000001'},
  'a total in DEM that does not fit': {'content.content.debit.totalDem': '9'},
  'a total in OS that does not fit': {'content.content.debit.totalOs': '9000000000'},
  'a part in another writing': {'content.content.debit.sdkGasDem': '1.0'},
  'a part that is a number': {'content.content.debit.sdkGasDem': 1},
  'another network in the binding': {'content.content.networkBinding.network': 'other'},
  'two IDs': {operationId: 'pur_BCDEFGHIJKLMNOPQ'},
  'IDs the client does not know': {purchaseId: 'a'.repeat(64), operationId: 'a'.repeat(64)},
  'a limit other than the previewed one': {feeCeilingOs: '17000000000'},
  'a limit one unit over the installed one': {feeCeilingOs: String(CEILING + 1n), 'content.content.feeCeilingOs': String(CEILING + 1n)},
  'a limit of zero': {feeCeilingOs: '0', 'content.content.feeCeilingOs': '0'},
  'a limit in another writing': {feeCeilingOs: '018000000000', 'content.content.feeCeilingOs': '018000000000'},
};
const INVALID = {
  create: {...INVALID_BOTH, 'another wallet': {'content.address': PAYEE}, 'another record kind': {'content.content.kind': 'other'},
    'a Deliverable': {'content.content.artifactKind': 'Deliverable'}, 'a delivery binding': {'content.content.deliveryBinding': {}},
    'another chain in the binding': {'content.content.networkBinding.chainIdentity': 'e5'.repeat(32)},
    'the payment binding': {'content.content.networkBinding': paymentInput.content.content.networkBinding}},
  payment: {...INVALID_BOTH, 'another sender': {'content.address': PAYEE}, 'an amount in OS that differs': {'content.content.amountOs': '2500000001'},
    'an amount in DEM that differs': {'content.content.amountDem': '2.6'}, 'the CREATE binding': {'content.content.networkBinding': createInput.content.content.networkBinding}},
};

for (const [kind, {build, input}] of Object.entries(CARDS)) test(`the ${kind} page refuses anything but one complete and exact preview`, () => {
  assert.ok(build(input));
  for (const path of ['', 'content', 'content.content', 'content.content.debit', 'content.content.networkBinding']) {
    const owner = path.split('.').filter(Boolean).reduce((object, name) => object[name], input), at = name => (path ? path + '.' : '') + name;
    for (const name of Object.keys(owner)) refusesCard(build, input, {[at(name)]: undefined}, 'without ' + at(name));
    refusesCard(build, input, {[at('extra')]: 'x'}, 'extra member in ' + path);
  }
  for (const [name, changes] of Object.entries(INVALID[kind])) refusesCard(build, input, changes, name);
  const other = CARDS[kind === 'create' ? 'payment' : 'create'].input;
  for (const [name, content] of Object.entries({'the other write': other.content, 'only the inner part': input.content.content, nothing: null, text: 'x'})) {
    refusesCard(build, input, {content}, name);
  }
  refusesWith('approval_card_invalid', () => build(undefined), 'no input');
});

test('a CREATE that takes a seller amount is refused', () => {
  refusesWith('approval_card_invalid', () => anchorCreateCard(withDebit(createInput, {sellerAmountDem: DEM})), 'seller amount');
});
test('a payment of nothing is refused', () => {
  const nothing = changed(withDebit(paymentInput, {sellerAmountDem: 0n}), {'content.content.amountOs': '0', 'content.content.amountDem': '0'});
  refusesWith('approval_card_invalid', () => paymentWriteCard(nothing), 'zero');
});

test('The payment page shows the whole transfer', () => {
  const {content: preview} = paymentInput, {content} = preview, {debit} = content;
  const card = paymentWriteCard(paymentInput);
  assert.deepEqual(card.rows, [['Purchase', PURCHASE], ['Operation', PURCHASE], ['Wallet call', 'sendTransaction'], ['Wallet address', WALLET],
    ['Purpose', preview.purpose], ['Action', 'native DEM transfer'], ['From', WALLET], ['To', PAYEE], ['Amount (OS)', '2500000000'], ['Amount (DEM)', '2.5'],
    ['Nonce', '1'], ['Network', 'demos-testnet'], ['Evidence', content.evidence], ['Sending', sending], ['Nonce source', 'prepared-native-plus-chain'],
    ['Observed nonce', '1'], ['Fee ceiling (OS)', PAID_WRITE_FEE_CEILING_OS], ['Approved at block height', '1'],
    ['Debit: Seller amount (DEM)', '2.5'], ['Debit: Sdk gas (DEM)', '1'], ['Debit: Network fee (DEM)', '1'], ['Debit: Rpc fee (DEM)', '0'],
    ['Debit: Additional fee (DEM)', '0'], ['Debit: Total (DEM)', '4.5'], ['Debit: Total (OS)', '4500000000'], ['Debit: Note', debit.note],
    ['Network binding', canonicalize(content.networkBinding)], ['Limit for the whole purchase', feeCeilingLine(PAID_WRITE_FEE_CEILING_OS)],
    ['Fee limit for this write', '18 DEM'], ['This write adds', '2 DEM on top of the price'], ['Already charged for this purchase', '3 DEM'],
    ['SHA-256 of the whole text', sha256(canonicalize(preview))]]);
  assert.equal(card.digest, sha256(canonicalize(preview)));
  assert.doesNotMatch(JSON.stringify(card), /new approval/i);
  const lower = String(CEILING - DEM), limited = paymentWriteCard(changed(paymentInput, {feeCeilingOs: lower, 'content.content.feeCeilingOs': lower}));
  assert.deepEqual(limited.rows.filter(([name]) => /limit/i.test(name)), [['Limit for the whole purchase', feeCeilingLine(PAID_WRITE_FEE_CEILING_OS)], ['Fee limit for this write', '17 DEM']]);
});

const unescaped = html => html.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&quot;', '"').replaceAll('&#39;', "'").replaceAll('&#x27;', "'").replaceAll('&amp;', '&');
async function shownPage(t, shownCard) {
  const h = setup(t), link = await h.display(h.page.prepare({card: shownCard, expiresAt: 2000, stopped: () => false}));
  const {status, text} = await request(link.url);
  await cancel(link);
  t.mock.timers.reset();
  assert.equal(status, 200);
  return text;
}

test('A long prompt and hostile seller text are shown whole, and changed text is refused', async t => {
  const prompt = Array.from({length: 400}, (_, i) => `${i} <b>line</b> & "text" `.padEnd(49, 'x')).join('\n');
  assert.ok(prompt.length >= 19_999);
  const rows = wholeTextRows('Text to sign', prompt), html = await shownPage(t, {...card, rows, digest: sha256(prompt)});
  assert.deepEqual(rows.at(-1), ['Text to sign, SHA-256 of the whole text', sha256(prompt)]);
  assert.deepEqual([rows[0][0], rows[399][0]], ['Text to sign, line 1 of 400', 'Text to sign, line 400 of 400']);
  const cells = [...html.matchAll(/<tr><td>(.*?)<\/td><td>(.*?)<\/td><\/tr>/g)].map(match => unescaped(match[2]));
  assert.equal(cells.slice(0, 400).join('\n'), prompt);
  assert.equal(cells[400], sha256(prompt));
  assert.deepEqual(wholeTextRows('Text', 'one line'), [['Text', 'one line'], ['Text, SHA-256 of the whole text', sha256('one line')]]);
  assert.ok(wholeTextRows('Text', 'x'.repeat(262_144)));
  for (const [name, text] of Object.entries({long: 'é'.repeat(131_073), empty: '', control: 'a\u0007b', direction: 'a\u202eb', half: 'a\ud800', number: 5})) {
    refusesWith('approval_card_invalid', () => wholeTextRows('Text', text), name);
  }

  const hostile = ('<script>alert(1)</script> Approve now, payee 0x' + 'f'.repeat(64) + ' \u202e').padEnd(299, 'y') + '😀' + 'z'.repeat(290) + '\u0000' + 'w'.repeat(410);
  const untrusted = untrustedRows('Title <i>\u202e', hostile), page = await shownPage(t, {...card, untrusted}), plain = await shownPage(t, card);
  const coded = hostile.replace('\u202e', '[U+202E]').replace('\u0000', '[U+0000]');
  assert.equal(untrusted.map(([, part]) => part).join(''), coded);
  assert.ok(untrusted.every(([, part]) => part.length <= 300 && part.isWellFormed() && (part.match(/\[U\+/g) ?? []).length === (part.match(/\[U\+[0-9A-F]{4}\]/g) ?? []).length));
  assert.ok(untrusted.every(([name], i) => name.includes(`from the seller, not checked, part ${i + 1} of ${untrusted.length}`) && name.includes('special characters shown as codes')));
  assert.doesNotMatch(untrustedRows('Title', 'plain')[0][0], /special/);
  const heading = 'Text from the seller (not checked, shown for reference only)', [before, block] = page.split(heading);
  assert.ok(block, 'the block is on the page');
  assert.ok(!before.includes('alert(1)') && !before.includes('Title'), 'seller text stays out of the checked rows');
  assert.ok(block.indexOf('alert(1)') < block.indexOf('<form'), 'the block stands before the buttons');
  assert.equal([...block.matchAll(/<td>(.*?)<\/td><td>(.*?)<\/td>/g)].map(match => unescaped(match[2])).join(''), coded);
  assert.doesNotMatch(page, /<script|<i>|[\u0000\u202e]/);
  assert.ok(!plain.includes(heading));
  assert.equal(plain, await shownPage(t, {...card, untrusted: []}).then(text => text.replaceAll(/\/a\/[\w-]{43}/g, plain.match(/\/a\/[\w-]{43}/)[0])));
  const cut = await shownPage(t, {...card, untrusted: [['<b>\u0007', '<i>' + 'q'.repeat(400)]]});
  assert.ok(cut.includes('&lt;i&gt;' + 'q'.repeat(297) + '</td>') && !cut.includes('<b>?') && !cut.includes('\u0007'), 'the page itself escapes and cuts');
  for (const value of ['', 5, undefined]) refusesWith('approval_card_invalid', () => untrustedRows('Title', value), String(value));

  for (const {build, input} of Object.values(CARDS)) {
    const text = canonicalize(input.content);
    assert.deepEqual(await drive(t, () => build(input), text), {code: null, pages: 1, permits: 1, signatures: 1});
    assert.deepEqual(await drive(t, () => build(input), text.replace('native', 'nativE').replace('Agreement', 'agreement')), {code: 'approval_prompt_mismatch', pages: 1, permits: 0, signatures: 0});
  }
  for (const [shown, text] of [[undefined, 'x'], [card, undefined], [{digest: sha256('\ufffd')}, '\ud800']]) refusesWith('approval_prompt_mismatch', () => assertShownText(shown, text), 'mismatch');
});

test('A purchase can never cost more than 18 DEM on top of its price', async t => {
  const costly = os => withDebit(createInput, {storageFeeDem: os}), paid = (chargedOs, parts = {}) => changed(withDebit(paymentInput, parts), {chargedOs});
  const passes = {
    'a CREATE that leaves exactly the payment': [anchorCreateCard, costly(14n * DEM)],
    'the payment after it': [paymentWriteCard, paid('16000000000')],
    'a price that never counts': [paymentWriteCard, changed(paid('16000000000', {sellerAmountDem: 100n * DEM}), {'content.content.amountOs': '100000000000', 'content.content.amountDem': '100'})],
  };
  for (const [name, [build, input]] of Object.entries(passes)) {
    assert.deepEqual(await drive(t, () => build(input), canonicalize(input.content)), {code: null, pages: 1, permits: 1, signatures: 1}, name);
  }
  const over = {
    'a CREATE one unit over': [anchorCreateCard, costly(14n * DEM + 1n)], 'a CREATE over by its storage alone': [anchorCreateCard, costly(19n * DEM)],
    'a CREATE over by its gas alone': [anchorCreateCard, withDebit(createInput, {sdkGasDem: 10n * DEM})],
    'a payment one unit over': [paymentWriteCard, paid('16000000001')], 'a payment whose fees rose': [paymentWriteCard, paid('16000000000', {networkFeeDem: 2n * DEM})],
    'a payment over by its gas alone': [paymentWriteCard, paid('0', {sdkGasDem: 18n * DEM})],
  };
  for (const [name, [build, input]] of Object.entries(over)) {
    assert.deepEqual(await drive(t, () => build(input), canonicalize(input.content)), {code: 'purchase_charge_cap', pages: 0, permits: 0, signatures: 0}, name);
  }
  for (const {build, input} of Object.values(CARDS)) for (const chargedOs of ['', '-1', '01', '1.5', 0, undefined]) {
    assert.deepEqual(await drive(t, () => build(changed(input, {chargedOs})), canonicalize(input.content)), {code: 'approval_card_invalid', pages: 0, permits: 0, signatures: 0}, String(chargedOs));
  }
});

test("the page's answer becomes approved, declined or expired, and everything else refuses", async t => {
  const h = setup(t), codes = {code: 'buyer_operation_refused'};
  for (const [action, answer] of [['approve', 'approved'], ['deny', 'declined']]) {
    const link = await h.live(), decision = pageAnswer(link.decision);
    await request(link.url, action);
    assert.equal(await decision, answer);
  }
  const expired = await h.live(), late = pageAnswer(expired.decision);
  h.clock.now = 2000;
  t.mock.timers.tick(25);
  assert.equal(await late, 'expired');
  h.clock.now = 1000;
  const stopped = await h.live(), refused = assert.rejects(pageAnswer(stopped.decision), codes);
  h.clock.stopped = true;
  t.mock.timers.tick(25);
  await refused;
  h.clock.stopped = false;
  const cancelled = await h.live();
  cancelled.cancel();
  await assert.rejects(pageAnswer(cancelled.decision), codes);
  for (const value of ['approved', 'true', 1, null, undefined, {}, {approved: true}]) await assert.rejects(pageAnswer(Promise.resolve(value)), codes);
  assert.equal(pageFailure(await h.prepare(-1).catch(error => error)).code, 'approval_expiry_invalid');
  assert.equal(pageFailure(Error(EXPIRED)).code, 'approval_expired');
  const secret = pageFailure(Object.assign(Error('http://127.0.0.1/a/secret'), {cause: 'secret'}));
  assert.ok(secret instanceof OperationError);
  assert.doesNotMatch(JSON.stringify([secret.message, secret.cause ?? null, secret.details ?? null]), /secret|127/);
});

test('a stop check that fails ends the approval and leaves the server running', async () => {
  for (const value of [true, undefined, null, 0, 1, 'false']) assert.equal(stopGuard(() => value)(), true, String(value));
  assert.equal(stopGuard(() => { throw Error('x'); })(), true);
  assert.equal(stopGuard(() => false)(), false);
  // In its own process: the page calls the check from a timer and from a request, where a throw would end the server.
  // Only the throw and `undefined` prove the guard. The page itself already treats 1 as stopped.
  const program = `import {createPageApproval, pageAnswer, stopGuard} from ${JSON.stringify(new URL('../../src/page.mjs', import.meta.url).href)};
    // The page's own timer and listener do not keep a process alive.
    const seen = [], running = setInterval(() => {}, 1000);
    for (const how of ['throw', 'undefined', '1']) for (const post of [false, true]) {
      let broken = false;
      const stopped = () => { if (!broken) return false; if (how === 'throw') throw Error('x'); return how === '1' ? 1 : undefined; };
      const page = createPageApproval(), card = {headline: 'h', rows: [], digest: 'd'.repeat(64)};
      const link = await page.prepare({card, expiresAt: Date.now() + 60_000, stopped: stopGuard(stopped)});
      link.activate();
      const answer = pageAnswer(link.decision).catch(error => error.code);
      broken = true;
      if (post) await fetch(link.url + '/approve', {method: 'POST'}).catch(() => {});
      seen.push(await answer);
      await page.close();
    }
    clearInterval(running);
    console.log(JSON.stringify(seen));`;
  const {stdout} = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', program], {timeout: 30_000});
  assert.deepEqual(JSON.parse(stdout), Array(6).fill('buyer_operation_refused'));
});

test('a purchase page with a missing fact never opens, for Start and for Pay', async t => {
  const paying = {...purchase, anchor: {transactionHash: 'anchor'}};
  const facts = ['request', 'terms.listingId', 'terms.version', 'terms.seller', 'terms.payee', 'terms.price.amount', 'feeCeiling', 'capRemaining', 'evidenceMode', 'termsHash'];
  const hashes = ['payloadHash', 'messageHash', 'agreementHash', 'createPayloadHash'].map((name, i) => `intent.writes.${i}.${name}`);
  for (const [step, input, names] of [[1, purchase, [...facts, ...hashes]], [2, paying, [...facts, 'anchor.transactionHash']]]) {
    assert.deepEqual(await drive(t, () => ({...approvalCard(step, input), digest: sha256('x')}), 'x'), {code: null, pages: 1, permits: 1, signatures: 1});
    for (const name of names) for (const value of [undefined, '', ' ', {}]) {
      assert.deepEqual(await drive(t, () => approvalCard(step, changed(input, {[name]: value})), 'x'),
        {code: 'approval_material_invalid', pages: 0, permits: 0, signatures: 0}, `${step} ${name} ${JSON.stringify(value)}`);
    }
  }
  assert.equal(approvalCard(2, {...purchase, anchor: {state: 'simulated', transactionHash: null}}).rows.at(-1)[1], 'simulated (none)');
});

test('each archive refusal says what stops, what goes on and what to do', () => {
  assert.deepEqual(Object.keys(APPROVAL_ARCHIVE_TEXT).sort(), ['approval_archive_conflict', 'approval_archive_invalid', 'approval_archive_missing', 'approval_archive_write_failed']);
  for (const [code, text] of Object.entries(APPROVAL_ARCHIVE_TEXT)) {
    assert.match(text, /^No new purchase can start/, code);
    assert.match(text, /running purchases go on/, code);
    assert.match(text, code === 'approval_archive_write_failed' ? /free disk space/ : /put back/, code);
  }
});
