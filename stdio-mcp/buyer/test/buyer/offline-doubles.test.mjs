import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { createFixtureSeller, createLoopbackSeller, fixtureOffer } from '../helpers/fixture-seller.mjs';
import { createOfflineWallet } from '../helpers/simulated-wallet.mjs';

const EVIDENCE_MODE = 'simulated-fixture';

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
  assert.equal(wallet.mode, EVIDENCE_MODE);
  const started = await wallet.start({}, 'test', {sign, spend});
  assert.equal(started.reservedMaximumOs, '0');
  assert.equal(started.actualFeeOs, '0');
  assert.deepEqual(Object.values(started.writes).map(write => write.state), Array(4).fill('simulated'));
  assert.equal(wallet.calls[0].step, 'start');
  const paid = await wallet.purchase({price: {amount: '1'}}, 'test', {sign, spend});
  assert.equal(paid.kind, 'simulated-receipt');
  assert.equal(paid.network, 'demos-testnet');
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
