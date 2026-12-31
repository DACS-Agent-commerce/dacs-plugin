// The shipped entry as a process of its own: what it closes, in which order, and that it ends by itself. No purchase runs here.
import assert from 'node:assert/strict';
import { chmodSync, statSync } from 'node:fs';
import { test } from 'node:test';
import { coords, startDoubles, startSellerDouble } from '../helpers/entry-observation/doubles.mjs';
import { beginBuy, purchaseEndedBefore, startEntry } from '../helpers/entry-observation/entry-child.mjs';
import { OUTWARD_REFUSALS } from '../../src/seller-output.mjs';

const ORDER = ['factory-close-start', 'factory-close-settled', 'transport-close-start', 'transport-close-settled', 'done'];
const REFUSED = { code: 'buyer_operation_refused' }, NO_NODE_KEY = { code: 'purchase_settings_missing', message: OUTWARD_REFUSALS.purchase_settings_missing }, FAILED_LINE = 'Buyer shutdown failed', BAD_PIN = { DACS_TEST_ENTRY_BAD_PIN: '1' };
const purchaseId = 'pur_' + 'a'.repeat(16), requests = { 'a Listing': coords, 'a purchase ID alone': { purchaseId } };
const ordered = events => events.filter(name => ORDER.includes(name));
const linesWith = (text, words) => text.split('\n').filter(line => line.includes(words));

/** What must hold before a test does anything: the entry's own imports are observed, one connection is wired, and nothing closed or was made. */
async function started(child, mode = 'keystore', wired = true) {
  await Promise.all([child.waitFor('entry-observation-connected'), child.waitFor('entry-observation-wired')]);
  const seen = await child.snapshot(), { redirects } = seen;
  assert.deepEqual([redirects.entryEvents, redirects.stdio, redirects.mcp, redirects.runtime], [true, true, true, mode === 'keystore']);
  assert.equal(redirects.terminal, true);
  assert.deepEqual([seen.factories, seen.ports, seen.events], [[], [], []]);
  assert.deepEqual(seen.transports.map(({ connected, closeCalls }) => [connected, closeCalls]), [[true, 0]]);
  assert.deepEqual(seen.wiring.map(({ transportIsObserved, closeCalls }) => [transportIsObserved, closeCalls]), wired ? [[true, 0]] : []);
  assert.equal(seen.handlers.dacs_buy, true);
  return seen;
}

/** Wait until the entry has ended by itself, and check the counts that hold for every ordered end. */
async function endedInOrder(child, doubles, { exit = 0, events = ORDER } = {}) {
  const end = await child.end(), { snapshot } = end;
  assert.deepEqual([end.code, end.signal], [exit, null], end.stderr);
  assert.deepEqual(ordered(snapshot.events), events);
  assert.deepEqual(snapshot.wiring.map(({ closeCalls, closeGavePromise, doneCalls }) => [closeCalls, closeGavePromise, doneCalls]), [[1, true, 1]]);
  assert.equal(snapshot.transports[0].closeCalls, 1);
  assert.equal(snapshot.transports[0].mcpCloseCallbackCalls, 1);
  assert.deepEqual([doubles.unexpected, snapshot.foreignRequests], [[], 0]);
  assert.equal(linesWith(end.stderr, FAILED_LINE).length, exit ? 1 : 0, end.stderr);
  return end;
}

/** A purchase call that a real factory refuses at the pin, after everything before the pin was good. The answer names the setting. */
async function refusedAtThePin(child) {
  const answer = await child.call('dacs_buy', coords), seen = await child.snapshot();
  assert.deepEqual([answer.isError, answer.structuredContent], [true, NO_NODE_KEY]);
  assert.equal(seen.factories.length, 1);
  assert.deepEqual([seen.factories[0].badPinRefused, seen.factories[0].built, seen.factories[0].closeCalls], [true, false, 0]);
  assert.ok(seen.factories[0].getCalls >= 1);
  return seen;
}

test('closing before the first purchase creates no store', async t => {
  const doubles = await startDoubles(t);
  for (const [name, request] of Object.entries(requests)) await t.test(name, async t => {
    const child = await startEntry(t, doubles, { activation: 'testnet-tp1', flags: BAD_PIN });
    chmodSync(child.keystore, 0o000);
    const files = child.files(), { mtimeMs, ctimeMs, mode } = statSync(child.keystore);
    assert.equal((await started(child)).redirects.fees, false);
    await child.arm({ holdDone: true });
    child.endInput();
    const closed = await child.waitFor('done');
    assert.deepEqual(ordered(closed.events), ORDER);
    assert.deepEqual([closed.wiring[0].closeCalls, closed.factories], [1, []]);

    const answer = await child.callHandler('dacs_buy', request), shown = await child.callHandler('dacs_get_listing', coords), after = await child.snapshot();
    assert.deepEqual([answer.isError, answer.structuredContent], [true, REFUSED]);
    assert.deepEqual(after.buyRefusals, ['purchase_composition_closed']);
    assert.notEqual(shown.structuredContent?.purchasable, true);
    assert.deepEqual(after.ports, [], 'a Listing asked for after the close makes no checker');
    // The check comes before the first lazy import, so the call read no setting and no file.
    assert.deepEqual([after.redirects.fees, after.factories], [false, []]);
    assert.deepEqual(child.files(), files);
    const now = statSync(child.keystore);
    assert.deepEqual([now.mtimeMs, now.ctimeMs, now.mode], [mtimeMs, ctimeMs, mode]);

    child.signal('SIGTERM');
    child.signal('SIGINT');
    const again = await child.snapshot();
    assert.deepEqual([again.wiring[0].closeCalls, again.transports[0].closeCalls], [1, 1]);
    await child.release('releaseDone');
    await endedInOrder(child, doubles);
  });
});

test('closing while the first purchase is loading creates no purchase factory', async t => {
  const doubles = await startDoubles(t);
  for (const [name, request] of Object.entries(requests)) await t.test(name, async t => {
    const child = await startEntry(t, doubles, { activation: 'testnet-tp1', flags: BAD_PIN }), files = child.files();
    await started(child);
    await child.arm({ holdImport: true, holdDone: true });
    const asked = child.beginHandler('dacs_buy', request);
    assert.deepEqual((await child.waitFor('entry-observation-import-held')).factories, []);
    child.endInput();
    assert.deepEqual(ordered((await child.waitFor('done')).events), ORDER, 'both closes end while the call still loads');
    await child.release('releaseImport');
    const { result, snapshot } = await asked;
    assert.deepEqual([result.isError, result.structuredContent], [true, REFUSED]);
    assert.deepEqual([snapshot.buyRefusals, snapshot.factories], [['purchase_composition_closed'], []]);
    await child.release('releaseDone');
    assert.deepEqual((await endedInOrder(child, doubles)).snapshot.factories, []);
    assert.deepEqual(child.files(), files);
  });
});

test('closing after viewing a Listing closes its connection once', async t => {
  const doubles = await startDoubles(t), child = await startEntry(t, doubles), files = child.files();
  await started(child);
  const shown = await child.call('dacs_get_listing', coords), open = await child.snapshot();
  assert.equal(shown.isError ?? false, false, JSON.stringify(shown));
  assert.deepEqual([shown.structuredContent.purchasable, shown.structuredContent.purchaseReason], [false, 'funded_purchase_unavailable']);
  assert.deepEqual([open.ports.length, open.ports[0].closeCalls, open.factories], [1, 0, []]);
  assert.ok(open.ports[0].readyCalls >= 1);
  assert.ok(doubles.counts['node: block 2'] >= 1, 'only the reader of the port asks for block two');
  child.endInput();
  const { snapshot } = await endedInOrder(child, doubles), { events } = snapshot;
  assert.deepEqual([snapshot.ports[0].closeCalls, snapshot.ports[0].closeState, snapshot.factories], [1, 'resolved', []]);
  assert.ok(events.indexOf('port-close-settled') < events.indexOf('transport-close-start'), events.join());
  assert.deepEqual(child.files(), files);
});

test('closing after a shown Listing and a refused purchase closes both', async t => {
  const doubles = await startDoubles(t), child = await startEntry(t, doubles, { activation: 'testnet-tp1', flags: BAD_PIN });
  await started(child);
  const shown = await child.call('dacs_get_listing', coords);
  assert.equal(shown.structuredContent.purchasable, true, JSON.stringify(shown.structuredContent));
  await refusedAtThePin(child);
  child.endInput();
  const { snapshot } = await endedInOrder(child, doubles), { events } = snapshot;
  assert.deepEqual([snapshot.factories[0].closeCalls, snapshot.ports[0].closeCalls, snapshot.wiring[0].closeIsFactoryClose], [1, 1, true]);
  assert.ok(events.indexOf('port-close-start') >= 0 && events.indexOf('port-close-start') < events.indexOf('transport-close-start'), events.join());
});

test('a recursive close completes once', async t => {
  const doubles = await startDoubles(t), child = await startEntry(t, doubles, { activation: 'testnet-tp1', flags: BAD_PIN });
  await started(child);
  await refusedAtThePin(child);
  child.signal('SIGTERM');
  const { snapshot } = await endedInOrder(child, doubles);
  assert.deepEqual([snapshot.factories[0].closeCalls, snapshot.wiring[0].closeIsFactoryClose], [1, true]);
});

test('a rejected close still finishes shutdown', async t => {
  const doubles = await startDoubles(t);
  for (const which of ['factoryClose', 'transportClose']) await t.test(which, async t => {
    const child = await startEntry(t, doubles, { activation: 'testnet-tp1', flags: BAD_PIN });
    await started(child);
    await refusedAtThePin(child);
    await child.arm({ [which]: 'reject' });
    child.signal('SIGTERM');
    const { snapshot, stderr } = await endedInOrder(child, doubles, { exit: 1 });
    assert.deepEqual([snapshot.factories[0].closeCalls, snapshot.factories[0].closeState, snapshot.transports[0].closeState],
      which === 'factoryClose' ? [1, 'rejected', 'resolved'] : [1, 'resolved', 'rejected']);
    assert.doesNotMatch(stderr, /test close refused|\n\s+at /);
    assert.deepEqual(linesWith(stderr, 'dacs-buyer close'), which === 'factoryClose' ? ['dacs-buyer close: unrecognized'] : []);
  });
});

test('the entry finishes both closes before exit', async t => {
  const doubles = await startDoubles(t), ways = { 'the end of the input': child => child.endInput(), 'a closed connection': child => child.closeTransport(),
    SIGINT: child => child.signal('SIGINT'), SIGTERM: child => child.signal('SIGTERM'), SIGHUP: child => child.signal('SIGHUP'),
    'an answer that nobody reads': child => { child.closeOutput(); child.beginCall('dacs_buy', coords); } };
  for (const mode of ['keystore', 'none']) for (const [name, stop] of Object.entries(ways)) await t.test(`${name}, wallet mode ${mode}`, async t => {
    const child = await startEntry(t, doubles, { mode }), files = child.files();
    await started(child, mode);
    // Except in the first way the input stays open.
    stop(child);
    const events = name === 'a closed connection' ? null : ORDER, end = await child.end();
    const { snapshot } = await endedInOrder(child, doubles, { events: events ?? ordered(end.snapshot.events) });
    if (!events) {
      const at = event => ordered(snapshot.events).indexOf(event);
      assert.equal(at('transport-close-start'), 0);
      assert.deepEqual([...ordered(snapshot.events)].sort(), [...ORDER].sort());
      assert.ok(at('factory-close-settled') < at('done'), snapshot.events.join());
    }
    assert.deepEqual(snapshot.factories, []);
    assert.deepEqual(child.files(), files);
  });
});

test('a call that comes while the parts close makes no purchase factory, and its lost answer breaks no close', async t => {
  const doubles = await startDoubles(t), child = await startEntry(t, doubles, { activation: 'testnet-tp1', flags: BAD_PIN });
  await started(child);
  assert.equal((await child.call('dacs_get_listing', coords)).isError ?? false, false);
  await child.arm({ holdClose: true });
  child.signal('SIGTERM');
  await child.waitFor('entry-observation-close-held');
  const answer = await child.call('dacs_buy', coords), during = await child.snapshot();
  assert.deepEqual([answer.isError, answer.structuredContent], [true, REFUSED]);
  assert.deepEqual([during.buyRefusals, during.factories, during.transports[0].closeCalls], [['purchase_composition_closed'], [], 0]);

  // The app is gone, and one more call still ends: the connection is open until the parts are closed, so the server writes its answer.
  child.closeOutput();
  child.beginCall('dacs_buy', coords);
  const late = Date.now() + 30_000;
  while ((await child.snapshot()).buyRefusals.length < 2) assert.ok(Date.now() < late, 'the second call was not refused in time');
  assert.equal((await child.snapshot()).ports[0].closeState, 'pending');
  await child.release('releaseClose');
  const { snapshot } = await endedInOrder(child, doubles);
  assert.deepEqual([snapshot.factories, snapshot.ports[0].closeCalls, snapshot.ports[0].closeState], [[], 1, 'resolved']);
});

test('a refused purchase still closes the factory', async t => {
  const doubles = await startDoubles(t), child = await startEntry(t, doubles, { activation: 'testnet-tp1', flags: BAD_PIN }), files = child.files();
  await started(child);
  await refusedAtThePin(child);
  child.endInput();
  const { snapshot } = await endedInOrder(child, doubles);
  assert.deepEqual([snapshot.factories.length, snapshot.factories[0].closeCalls, snapshot.wiring[0].closeIsFactoryClose], [1, 1, true]);
  assert.deepEqual([child.linksWritten(), snapshot.permitEntries], [0, 0]);
  assert.deepEqual([doubles.counts, child.files()], [{}, files], 'no page, key, store or request');
});

test('a client that leaves during the start gets the same ordered shutdown', async t => {
  const doubles = await startDoubles(t);
  await t.test('its disconnect came before anything listened to it', async t => {
    const child = await startEntry(t, doubles, { activation: 'testnet-tp1', flags: { ...BAD_PIN, DACS_TEST_ENTRY_OBSERVATION_LEFT_EARLY: '1' } }), files = child.files();
    assert.equal((await started(child)).leftBeforeListener, true);
    const answer = await child.callHandler('dacs_buy', coords);
    assert.deepEqual([answer.structuredContent, (await child.snapshot()).buyRefusals], [REFUSED, ['purchase_composition_closed']]);
    child.signal('SIGTERM');
    const { snapshot } = await endedInOrder(child, doubles);
    assert.deepEqual([snapshot.factories, child.files()], [[], files]);
  });
  await t.test('its input ended before the entry was loaded', async t => {
    const child = await startEntry(t, doubles, { connects: false }), files = child.files();
    child.endInput();
    const { snapshot } = await endedInOrder(child, doubles);
    assert.deepEqual([snapshot.factories, child.files()], [[], files]);
  });
});

test('a stop signal before the connection stands ends the process with nothing opened', async t => {
  const doubles = await startDoubles(t);
  for (const mode of ['keystore', 'none']) for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) await t.test(`${signal}, wallet mode ${mode}`, async t => {
    const child = await startEntry(t, doubles, { mode, activation: 'testnet-tp1', connects: false, flags: { DACS_TEST_ENTRY_OBSERVATION_HOLD_CONNECT: '1' } }), files = child.files();
    await child.waitFor('entry-observation-connecting');
    child.signal(signal);
    const end = await child.end(), { snapshot } = end;
    // No handler stands yet, so the signal itself ends the process. There is nothing to close.
    assert.deepEqual([end.code, end.signal], [null, signal], end.stderr);
    assert.deepEqual([snapshot.wiring, snapshot.factories, snapshot.ports, snapshot.events], [[], [], [], []]);
    assert.deepEqual([doubles.counts, doubles.unexpected, snapshot.foreignRequests, child.files()], [{}, [], 0, files]);
  });
});

test('the observer cannot shut down the entry', async t => {
  const doubles = await startDoubles(t), child = await startEntry(t, doubles, { flags: { DACS_TEST_ENTRY_OBSERVATION_NO_WIRING: '1' } });
  await started(child, 'keystore', false);
  child.signal('SIGTERM');
  const { code, signal, snapshot } = await child.end();
  assert.deepEqual([code, signal], [null, 'SIGTERM']);
  assert.deepEqual([snapshot.events, snapshot.wiring, snapshot.transports[0].closeCalls], [[], [], 0]);
});

test('a purchase ending before approval reports its code or message', async () => {
  for (const [call, reason] of [
    [async () => ({ structuredContent: { outcome: { code: 'outcome_unknown' } } }), 'outcome_unknown'],
    [async () => ({ structuredContent: { code: 'buyer_operation_refused' } }), 'buyer_operation_refused'],
    [async () => { throw Object.assign(new Error('closed'), { code: -32000 }); }, '-32000'],
    [async () => { throw new Error('call timed out'); }, 'call timed out'],
    [async () => ({ structuredContent: { message: 'refused' } }), 'refused'],
  ]) {
    const result = await beginBuy({ call }, coords);
    assert.equal(purchaseEndedBefore(result, 'first approval').message, `the purchase ended before first approval (${reason})`);
  }
});

test('the first approval marker uses the time limit of its entry', async t => {
  const limitMs = 240_000;
  const child = await startEntry(t, await startDoubles(t), { limitMs });
  await started(child);
  const timer = t.mock.method(globalThis, 'setTimeout');
  const marker = child.waitFor('entry-observation-link-written', 1);
  timer.mock.restore();
  child.endInput();
  await assert.rejects(marker, /the entry ended before entry-observation-link-written/);
  assert.equal(timer.mock.calls[0].arguments[1], limitMs);
});

test('the node and seller keep connections open between requests', async t => {
  const { node } = await startDoubles(t);
  const errors = [];
  const seller = await startSellerDouble(t, errors, (_raw, response) => response.end());
  const headers = [];
  for (const address of [node, seller]) {
    const reply = await fetch(address, { method: 'POST', body: JSON.stringify({ method: 'nodeCall', params: [{ message: 'getNetworkInfo' }] }) });
    await reply.text();
    headers.push([reply.headers.get('connection'), reply.headers.get('keep-alive')]);
  }
  assert.deepEqual(errors, []);
  assert.deepEqual(headers, [['keep-alive', null], ['keep-alive', null]]);
});

test('the Directory double serves the first page for the requested seller', async t => {
  const doubles = await startDoubles(t);
  const page = new URL('/api/dacs/listings', doubles.directory);
  page.search = new URLSearchParams({ profile: 'dacs-v0.1', limit: '50', primaryClaim: coords.seller });
  assert.equal((await fetch(page)).status, 200);
  for (const [name, value] of [['cursor', 'next'], ['limit', '1']]) {
    const other = new URL(page);
    other.searchParams.set(name, value);
    assert.equal((await fetch(other)).status, 404);
  }
  assert.equal(doubles.unexpected.length, 2);
});

test('the seller accepts one MiB and counts the request limit in bytes', async t => {
  const errors = [], sizes = [];
  const seller = await startSellerDouble(t, errors, (raw, response) => {
    sizes.push(Buffer.byteLength(raw));
    response.writeHead(204).end();
  });
  const body = 'é'.repeat(512 * 1024);
  assert.equal((await fetch(seller, { method: 'POST', body })).status, 204);
  const reply = await fetch(seller, { method: 'POST', body: body + 'a' });
  assert.equal(reply.status, 500);
  assert.deepEqual(await reply.json(), { close: true });
  assert.deepEqual(errors, ['request body too large']);
  assert.deepEqual(sizes, [1024 * 1024]);
});

test('the request log uses only the names of the doubles and their planned requests', async t => {
  const doubles = await startDoubles(t);
  const body = JSON.stringify({ method: 'nodeCall', params: [{ message: 'other-message' }] });
  await (await fetch(doubles.node, { method: 'POST', body })).text();
  await (await fetch(new URL('/other-path?query=other-value', doubles.directory))).text();
  assert.deepEqual(doubles.unexpected, ['node: unexpected', 'directory: unexpected']);
  assert.deepEqual(doubles.counts, {});
});

test('the node double counts the request limit in bytes', async t => {
  const doubles = await startDoubles(t);
  const body = JSON.stringify({ method: 'nodeCall', params: [{ message: 'getNetworkInfo' }], padding: 'é'.repeat(512 * 1024) });
  const reply = await fetch(doubles.node, { method: 'POST', body });
  assert.deepEqual(await reply.json(), { result: 400, response: 'error', require_reply: false, extra: '' });
  assert.equal(doubles.unexpected.length, 1);
  assert.deepEqual(doubles.counts, {});
});
