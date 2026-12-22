import test from 'node:test';
import assert from 'node:assert/strict';
import { createSdkWalletSession } from '../../public/portal/embedded-wallet/sdk-provider.mjs';
import { createTp1Pin, readTp1Transport } from '../../public/portal/embedded-wallet/tp1-pin.mjs';
import { createStopStateReader, STOP_STATE_PATH } from '../../public/portal/embedded-wallet/stop-state.mjs';
import { createFakeClock, settle } from '../helpers/wallet-fence-doubles.mjs';
import { authority, transport } from '../helpers/portal-tp1.mjs';
import { messages } from '../helpers/tp1-messages.mjs';

async function readback(t) {
  const wallet = await messages(t);
  wallet.session.setRelayAccess('test relay');
  const calls = [];
  const state = { calls, clock: wallet.clock,
    read: () => wallet.session.request({ method: 'readNativeTransfer', params: [{ hash: 'ab'.repeat(32) }] }) };
  globalThis.fetch.mock.mockImplementation((url, init) => {
    if (url === wallet.profile.authorityUrl) return Response.json(authority());
    calls.push({ url, ...init });
    return state.answer(init);
  });
  return state;
}

test('native readback aborts stalled and oversized replies without retry', async t => {
  const state = await readback(t);
  state.answer = () => new Promise(() => {});
  const stalled = state.read();
  await settle();
  const [request] = state.calls;
  assert.equal(request.signal.aborted, false);
  state.clock.advance(10000);
  assert.equal(request.signal.aborted, true);
  assert.deepEqual((await stalled).error, { code: 'network_binding_unavailable',
    message: 'the network binding did not answer in time; nothing is retried' });
  state.answer = () => new Response(new Uint8Array(262145).fill(255));
  assert.deepEqual((await state.read()).error, { code: 'network_binding_unavailable',
    message: 'the network binding answered with more data than is allowed; nothing is retried' });
  assert.equal(state.calls.length, 2);
  assert.equal(state.calls[1].signal.aborted, true);
});

test('native readback refuses redirects and honors status with relay access but no authentication', async t => {
  const state = await readback(t);
  state.answer = () => new Response('{"disposition":"pending"}'.padEnd(262144), { status: 299 });
  assert.deepEqual((await state.read()).data, { disposition: 'pending' });
  state.answer = () => Response.json({ error: 'relay_access_denied' }, { status: 403 });
  assert.equal((await state.read()).error.code, 'relay_access_denied');
  state.answer = init => {
    if (init.redirect === 'error') throw new TypeError('redirect');
    return Response.json({});
  };
  assert.equal((await state.read()).success, false);
  assert.equal(state.calls.length, 3);
  for (const request of state.calls) {
    assert.equal(request.url, transport(location.origin).bindingUrl);
    assert.deepEqual([request.method, request.credentials, request.redirect], ['POST', 'same-origin', 'error']);
    assert.equal(JSON.parse(request.body).phase, 'readback');
    assert.deepEqual(request.headers, { 'content-type': 'application/json', 'x-dacs-relay-access': 'test relay' });
  }
});

function readers(fetchImpl) {
  const clock = createFakeClock();
  const timing = { fetchImpl, setTimer: clock.setTimer, clearTimer: cancel => cancel() };
  const profile = readTp1Transport(transport(location.origin), location.origin, 'fixture');
  const pin = createTp1Pin({ ...timing, transport: profile, clock });
  return { clock, pin, stop: createStopStateReader({ ...timing, clock: clock.now }) };
}

test('authority and stop streams are cancelled at their deadlines', async () => {
  for (const reader of ['pin', 'stop']) {
    let signal, cancelled = false;
    const { pin, stop, clock } = readers((url, init) => {
      signal = init.signal;
      return new Response(new ReadableStream({ cancel() { cancelled = true; } }));
    });
    const answer = reader === 'pin' ? assert.rejects(pin.refresh(), { code: 'tp1_authority_timeout' }) : stop();
    await settle();
    clock.advance(9999);
    assert.equal(signal.aborted, false);
    clock.advance(1);
    assert.ok(signal.aborted && cancelled);
    if (reader === 'stop') assert.equal(await answer, true);
    else await answer;
    assert.throws(() => pin.digest());
  }
});

test('authority uses an uncached GET and stop uses POST with separate byte caps and failure rules', async () => {
  const calls = [];
  let extra = 0;
  const { pin, stop } = readers((url, init) => {
    calls.push({ url, ...init });
    if (url === transport(location.origin).authorityUrl && init.method === 'GET') {
      return new Response(JSON.stringify(authority({ observedAt: 0 })).padEnd(4096 + extra));
    }
    if (url === STOP_STATE_PATH && init.method === 'POST') return new Response('{"stopped":false}'.padEnd(256 + extra));
    return new Response('', { status: 404 });
  });
  assert.equal((await pin.ensure()).observedAt, 0);
  assert.equal(await stop(), false);
  extra++;
  await assert.rejects(pin.refresh(), { code: 'tp1_authority_failed' });
  assert.equal(await stop(), true);
  assert.throws(() => pin.digest());
  assert.equal(calls.length, 4);
  assert.equal(calls[0].cache, 'no-store');
  for (const call of calls) assert.deepEqual([call.redirect, call.credentials], ['error', 'same-origin']);
  assert.ok(calls[2].signal.aborted && calls[3].signal.aborted);
});

test('ambiguous stop replies and late successful reads cannot authorize work', async () => {
  for (const text of ['{"stopped":true,"stopped":false}', '{"stopped":false,"extra":1}', '{"stopp\\u0065d":false}']) {
    assert.equal(await readers(() => new Response(text)).stop(), true);
  }
  let now = 0;
  const stop = createStopStateReader({ clock: () => now, fetchImpl() {
    now = 10000;
    return Response.json({ stopped: false });
  } });
  assert.equal(await stop(), true);
});

test('devnet and simulated sessions keep their own post and connect methods without opening clock storage', async () => {
  const { network, rpcUrl, bindingUrl } = transport(location.origin);
  for (const transactionTransport of [{ profile: 'devnet-native', network, rpcUrl, bindingUrl },
    { profile: 'simulated-loopback', network, rpcUrl }]) {
    let opened = 0, demos;
    class Runtime {
      connectWallet() { demos = this; }
      getAddress() { return '0x' + 'a'.repeat(64); }
      _doPost() {}
      connect() {}
    }
    const session = createSdkWalletSession({ DemosCtor: Runtime, validateMnemonic: () => true, transactionTransport,
      indexedDB: { open() { opened++; } } });
    const account = await session.importMnemonic('test wallet');
    assert.equal(account.network, network);
    assert.equal(demos._doPost, Runtime.prototype._doPost);
    assert.equal(demos.connect, Runtime.prototype.connect);
    assert.equal(opened, 0);
  }
});
