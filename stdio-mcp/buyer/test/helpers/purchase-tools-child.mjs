// One admitted process, with a new factory, purchase store and scripted seller per scenario.
import assert from 'node:assert/strict';
import { chmodSync, cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { expectResult } from './tool-client.mjs';

const client = import.meta.resolve('@kynesyslabs/dacs-client');
const state = './dacs/purchase-admission-state.mjs';
assert.equal((await import(new URL(state, client))).PURCHASE_ADMISSION, 'testnet-tp1');
assert.equal((await import('../../src/activation.mjs')).STDIO_PURCHASE_ACTIVATION, 'testnet-tp1');
const { requests: sellerRequests } = await import('./seller-connector-hook.mjs');
const { createFactoryWorld, observed, forget } = await import('./factory-world.mjs');
const { doubles } = await import('./purchase-doubles.mjs');
const { isPaymentFeeRead } = await import('./world-effects.mjs');
const { DACS_SELLER_HTTP_PATHS } = await import('@kynesyslabs/dacs/wire');
const { createBuyerServer } = await import('../../src/server.mjs');
const { PURCHASE_ROW_TTL_MS } = await import('../../src/purchase-store.mjs');
const { firstPurchaseKey } = await import('../../src/purchase-id.mjs');
const { assertNoLeaks, capturePurchaseSecrets, createOutputCapture, scanForLeaks } = await import('./tool-boundary-world.mjs');

/** An independent public client, with only its purchase admission held. */
async function heldClient(t) {
  const installed = dirname(dirname(fileURLToPath(client)));
  const dir = mkdtempSync(join(tmpdir(), 'held-client-')), copy = join(dir, 'client');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  cpSync(installed, copy, { recursive: true });
  chmodSync(copy, 0o700);
  symlinkSync(dirname(dirname(installed)), join(dir, 'node_modules'));
  const entry = pathToFileURL(join(copy, 'src/index.mjs')), file = new URL(state, entry);
  const original = readFileSync(file, 'utf8');
  chmodSync(file, 0o600);
  writeFileSync(file, original.replace("PURCHASE_ADMISSION = 'testnet-tp1'", "PURCHASE_ADMISSION = 'held'"));
  assert.equal((await import(file)).PURCHASE_ADMISSION, 'held');
  // The concrete SQLite transaction is checked by identity. Both clients use that installed module.
  const store = './seams/purchase-store-not-wired.mjs';
  const shared = registerHooks({ resolve(specifier, context, next) {
    const resolved = next(specifier, context);
    return resolved.url === new URL(store, entry).href ? { ...resolved, url: new URL(store, client).href } : resolved;
  } });
  try { return await import(entry); } finally { shared.deregister(); }
}

/** Load one adapter with the held fixture. Its status reader uses the same saved operation. */
async function heldReader(inputs, service) {
  const target = new URL('../../src/buyer-adapter.mjs?held', import.meta.url).href;
  const fixture = new URL('../fixtures/activation-held.mjs', import.meta.url).href;
  const hook = registerHooks({ resolve(specifier, context, next) {
    if (context.parentURL === target && specifier === './activation.mjs') return { url: fixture, shortCircuit: true };
    return next(specifier, context);
  } });
  try {
    const { createBuyerAdapter } = await import(target);
    const reader = createBuyerAdapter({ ...inputs, service });
    assert.equal(reader.diagnostics().activation, 'held');
    return reader;
  } finally { hook.deregister(); }
}

function capture(t) {
  const output = createOutputCapture(), surfaces = { views: [], tools: [], errors: [], console: [] };
  t.after(() => { t.mock.restoreAll(); output.restore(); });
  for (const key of Object.getOwnPropertyNames(console)) {
    if (key === 'Console' || key.startsWith('_') || typeof console[key] !== 'function') continue;
    t.mock.method(console, key, (...args) => { surfaces.console.push(args); });
  }
  return { surfaces, output };
}

async function serve(t, adapter, surfaces) {
  const methods = [];
  const record = method => async input => {
    methods.push(method);
    try {
      const view = await adapter[method](input);
      surfaces.views.push(view);
      return view;
    } catch (error) {
      surfaces.errors.push(error);
      throw error;
    }
  };
  const unused = () => assert.fail('unexpected discovery call');
  const buyer = { buy: record('buy'), resume: record('resume'), status: record('status') };
  const server = createBuyerServer({ buyer, directoryClient: { search: unused }, getListing: unused, projectListing: unused });
  const [host, peer] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'purchase-check', version: '1' });
  t.after(async () => { await client.close(); await server.close(); });
  await server.connect(host);
  await client.connect(peer);
  return async (method, input, isError = false) => {
    const index = methods.length;
    const name = method === 'status' ? 'dacs_purchase_status' : 'dacs_buy';
    const result = await client.callTool({ name, arguments: input }, undefined, { timeout: 510_000 });
    surfaces.tools.push(result);
    assert.equal(methods[index], method);
    expectResult(result, result.structuredContent, isError);
    return result.structuredContent;
  };
}

function checkScans(secret, surfaces, output) {
  for (const form of ['token', 'tokenHex', 'approvalUrl', 'fragment']) {
    const planted = form === 'approvalUrl' ? { stderr: secret[form] } : { view: { outcome: { cause: secret[form] } } };
    assert.ok(scanForLeaks(planted, [secret]).some(hit => hit.form === form), form);
  }
  assertNoLeaks({ ...surfaces, ...output.snapshot() }, [secret]);
}

/** Observe the client and the adapter inputs while keeping the factory's readers intact. */
function observePurchases(t) {
  const calls = [];
  function trace(real, ...names) {
    const wrapped = { ...real };
    for (const name of names) wrapped[name] = (...args) => {
      calls.push([name, ...args]);
      return real[name](...args);
    };
    return wrapped;
  }
  const original = doubles.change;
  t.after(() => { doubles.change = original; delete observed.change.createBuyerAdapter; });
  doubles.change = (name, real) => {
    if (name === 'createPurchaseOperations') return trace(real, 'findByKey', 'get', 'history', 'handoffTokenFor', 'createIdempotent');
    if (name === 'createPurchaseService') return trace(real, 'prepare', 'prepareHandoff');
    return real;
  };
  observed.change.createBuyerAdapter = (build, inputs) => build(trace(inputs, 'getListing', 'purchasesOf', 'openStarts'));
  return { calls };
}

async function purchase(t, scenario) {
  forget();
  const { surfaces, output } = capture(t);
  const decline = scenario === 'decline', repeat = scenario === 'repeat' || scenario === 'repeat-reads';
  let withheld = scenario === 'resume' || scenario === 'stop', stop = false, checks = 0;
  const nodeCalls = [];
  let directoryReads = 0;
  let w, secret, id, held, pageError, call, inputs, trace;
  // Keep the scripted seller's deadlines independent of the speed of the test machine.
  const elapsed = performance.now.bind(performance), start = elapsed();
  t.mock.method(performance, 'now', () => start + (elapsed() - start) / 100);
  w = await createFactoryWorld(t, {
    connector: 'real',
    onDirectory() { directoryReads++; },
    chain(message) {
      nodeCalls.push(message);
      trace?.calls.push(['node', message]);
      if (withheld && isPaymentFeeRead(message, w)) throw new TypeError('no payment quote');
      if (scenario === 'expiry' && w?.node.broadcasts === 2 && ['getTransactionStatus', 'getTxByHash'].includes(message)) {
        throw new TypeError('no payment readback');
      }
    },
    async answer({ number }) {
      try {
        if (number === 4 && scenario === 'expiry') w.node.isLost = true;
        if (number === 1) {
          [{ id }] = inputs.purchasesOf(w.request);
          if (trace) {
            assert.ok(listingReads().listing > 0 && directoryReads > 0);
            assert.ok(trace.calls.some(([name]) => name === 'prepare'));
            assert.ok(trace.calls.some(([name]) => name === 'createIdempotent'));
          }
          if (decline) {
            secret = await capturePurchaseSecrets(inputs, id);
            assert.equal(secret.status, 'agreement_pending');
            assert.equal((await call('status', { purchaseId: id })).purchaseId, id);
            const { options } = doubles.factories.createPurchaseService;
            // The diagnostic reader needs the same operations and clock, with no active protocol.
            held = (await heldClient(t)).createPurchaseService({ ...options, protocol: null });
            assert.equal(held.status(inputs.accountId, id, secret.token).operation.id, id);
            return 'deny';
          }
        }
        if (number === 3 && !secret) {
          secret = await capturePurchaseSecrets(inputs, id);
          assert.equal(secret.status, 'awaiting_approval');
        }
        if (number === 3 && repeat) {
          const before = counts();
          const status = await call('status', { purchaseId: id });
          assert.deepEqual([status.purchaseId, status.status], [id, 'awaiting_approval']);
          const open = await repeatBuy('open');
          assert.deepEqual([open.purchaseId, open.outcome.code], [id, 'purchase_in_progress']);
          assert.deepEqual(counts(), before, 'open repeat leaves signatures, sends and pages unchanged');
        }
        return 'approve';
      } catch (error) {
        pageError = error;
        return 'deny';
      }
    },
  });
  const openService = observed.change.buildPurchaseService;
  observed.change.buildPurchaseService = (build, options) => openService(build, { ...options, stopped() {
    checks++;
    if (stop) throw new Error('stop read unavailable');
    return options.stopped();
  } });
  const counts = () => ({ ...w.effects(), pages: w.links.length });
  const repeats = {};
  if (scenario === 'repeat-reads') trace = observePurchases(t);
  const { adapter, readers } = await w.factory.get();
  [inputs] = observed.calls.createBuyerAdapter[0].args;
  const listingReads = () => ({
    listing: trace.calls.filter(([name]) => name === 'getListing').length, directory: directoryReads,
    storage: nodeCalls.filter(name => name === 'getStorageProgram' || name === 'storage-program').length,
  });
  const unchanged = () => ({
    ...counts(), ...listingReads(), seller: sellerRequests.length, rows: trace.rows.get().n,
    reservations: w.reserved(), reserves: trace.reserve.mock.callCount(),
  });
  async function repeatBuy(phase) {
    if (!trace) return call('buy', w.request);
    const before = unchanged();
    const start = trace.calls.length;
    const view = await call('buy', w.request);
    assert.deepEqual(unchanged(), before, phase);
    repeats[phase] = trace.calls.slice(start);
    return view;
  }
  // The seller has the payment but has no delivery ready for the buyer yet.
  w.sellers[0].refuse(DACS_SELLER_HTTP_PATHS.payments, { status: 409, error: 'payment_pending', message: 'Delivery pending' });
  call = await serve(t, adapter, surfaces);
  try {
    if (trace) {
      const { args: [{ db }], made } = observed.calls.buildPurchaseService[0];
      assert.equal(inputs.readers.operationByKey, made.readers.operationByKey);
      assert.equal(inputs.readers.operationByKey, readers.operationByKey);
      trace.rows = db.prepare("SELECT count(*) AS n FROM operations WHERE kind = 'purchase'");
      assert.equal(trace.rows.get().n, 0);
      trace.reserve = t.mock.method(inputs.ledger, 'reserveKeyed');
      trace.calls.length = 0;
      directoryReads = 0;
    }
    const bought = await call('buy', w.request);
    await Promise.all(w.visits);
    if (pageError) throw pageError;
    assert.equal(bought.purchaseId, id);
    if (repeat) assert.equal(bought.status, 'settled_verified');
    const saved = readers.operation(id), byId = { purchaseId: id };
    if (decline) {
      assert.deepEqual([bought.status, bought.outcome.code, w.node.broadcasts], ['cancelled', 'approval_declined', 0]);
      const { options } = doubles.factories.createPurchaseService;
      assert.equal(options.ops.getByHandoff(id, secret.token), null);
      assert.throws(() => held.status(inputs.accountId, id, secret.token), error => {
        surfaces.errors.push(error);
        return error.code === 'not_found';
      });
      const read = await serve(t, await heldReader(inputs, held), surfaces);
      const view = await read('status', byId);
      assert.deepEqual([view.purchaseId, view.status, w.node.broadcasts], [id, 'cancelled', 0]);
    } else {
      const { agreement, sellerReceipt } = saved.state.protocol;
      assert.ok(agreement?.anchorReceipt?.transactionRef.value, 'the authenticated order is saved, status ' + bought.status);
      assert.equal(sellerReceipt.agreementHash, agreement.hash);
      if (withheld) {
        assert.deepEqual([bought.status, w.links.length, w.node.broadcasts], ['awaiting_approval', 2, 1]);
        secret = await capturePurchaseSecrets(inputs, id);
        assert.equal(secret.status, 'awaiting_approval');
        const before = counts(), reserved = w.reserved();
        const view = await call('status', byId);
        assert.deepEqual([view.purchaseId, view.status], [id, 'awaiting_approval']);
        assert.deepEqual(counts(), before);
        withheld = false;
        stop = scenario === 'stop';
        checks = 0;
        const continued = await call('resume', byId);
        if (pageError) throw pageError;
        if (stop) {
          assert.deepEqual([continued.outcome.code, continued.outcome.cause], ['writes_stopped', 'stop_check_failed']);
          assert.ok(checks > 0, 'the client checked the stop');
          assert.deepEqual(counts(), { ...before, pages: 3 }, 'a failed stop check leaves payment unsigned and unsent');
          // Only the already executed order settles during the continuation.
          const order = reserved.find(row => row.purchaseId === id && row.stage === 'anchor');
          const journal = JSON.parse(readFileSync(w.keystorePath + '.purchases.json', 'utf8'));
          const intents = journal.settlementIntents.filter(row => row.key === order.key);
          assert.equal(intents.length, 1);
          const [{ settlementId, historySeq, state, release }] = intents;
          assert.deepEqual([settlementId, state, release], [id + ':anchor:' + historySeq + ':executed', 'done', true]);
          assert.deepEqual([order.released, order.settlements], [false, []]);
          order.released = true;
          order.revision++;
          order.settlements.push({ id: settlementId, prior: order.remaining, retained: order.parts, released: true, revision: order.revision });
          assert.deepEqual(w.reserved(), reserved);
        } else {
          assert.deepEqual([continued.purchaseId, continued.status], [id, 'settled_verified']);
        }
      }
      if (scenario === 'expiry') {
        assert.ok(['payment_handoff', 'broadcast_reported', 'payment_uncertain'].includes(saved.status));
        assert.equal(bought.outcome.class, 'unknown');
        assert.deepEqual([w.sigs.transactions, w.node.broadcasts], [2, 2]);
        const before = counts(), reserved = w.reserved(), { db } = doubles.factories.createPurchaseService.options;
        const payment = reserved.find(row => row.stage === 'payment');
        assert.equal(payment.released, false);
        assert.deepEqual(payment.remaining, payment.parts);
        const hold = w.factory.heldStep(id);
        const issued = () => JSON.parse(readFileSync(w.keystorePath + '.purchases.json', 'utf8')).entries[id].payment;
        assert.equal(issued(), 'issued');
        // The public portal checks the stored deadline before asking the operations reader.
        const row = db.prepare('SELECT handoff_expires_at FROM operations WHERE id = ?').get(id);
        const expiry = Date.parse(row.handoff_expires_at);
        assert.equal(PURCHASE_ROW_TTL_MS, 2_592_000_000);
        assert.ok(expiry >= Date.parse(saved.createdAt) + PURCHASE_ROW_TTL_MS);
        let now = expiry - 1;
        w.clock.now = () => now;
        t.mock.method(Date, 'now', w.clock.now);
        const portal = () => inputs.service.portalOperation(id, secret.token);
        assert.equal(portal().id, id);
        now = expiry;
        // portalOperation runs with scope='readback', which stays open for open payments past handoff_expires_at; live actions still refuse.
        assert.equal(portal().id, id);
        await assert.rejects(() => inputs.service.prepareHandoff({ operationId: id, token: secret.token }), error => {
          surfaces.errors.push(error);
          return error.code === 'not_found';
        });
        const requests = nodeCalls.length;
        const view = await call('resume', byId);
        assert.deepEqual([view.purchaseId, view.status, view.outcome.class], [id, saved.status, 'unknown']);
        assert.deepEqual(counts(), before, 'expired handoff has no active calls');
        // The passive check also reads the executed order's storage program once.
        assert.deepEqual(nodeCalls.slice(requests).filter(name => !/^get[A-Z]/.test(name)), ['storage-program'], 'only passive node reads');
        assert.equal(w.factory.heldStep(id), hold);
        assert.equal(issued(), 'issued');
        assert.deepEqual(w.reserved(), reserved);
      } else if (!stop) {
        assert.equal(readers.operation(id).status, 'settled_verified');
        const before = counts();
        assert.deepEqual([before.pages, before.transactions, before.broadcasts], [4, 2, 2], 'one order and one payment');
        for (const method of ['status', repeat ? 'buy' : 'resume']) {
          const view = method === 'buy' ? await repeatBuy('settled') : await call(method, byId);
          assert.deepEqual([view.purchaseId, view.status], [id, 'settled_verified']);
          assert.deepEqual(counts(), before, 'a completed purchase stays paid once');
        }
        if (trace) {
          assert.equal(saved.idempotencyKey, firstPurchaseKey(w.request));
          assert.equal(trace.rows.get().n, 1);
          assert.ok(trace.reserve.mock.callCount() > 0 && sellerRequests.length > 0);
          const { savePurchase } = await import('./buyer-world.mjs');
          const { id: other, request } = savePurchase({ job: w.request, accountId: inputs.accountId, ops: doubles.factories.createPurchaseOperations.made },
            saved, 'other-listing', { asked: { version: 2 } });
          assert.equal(readers.operationByKey(firstPurchaseKey(request)).id, other);
          const prior = unchanged();
          assert.equal((await call('buy', request, true)).code, 'idempotency_conflict');
          assert.deepEqual(unchanged(), prior);
        }
      }
    }
  } catch (error) {
    t.diagnostic(JSON.stringify({ scenario, ...counts() }));
    throw error;
  } finally {
    await Promise.all(w.visits);
    await w.factory.close();
  }
  checkScans(secret, surfaces, output);
  if (trace) {
    const { accountId } = inputs, idempotencyKey = firstPurchaseKey(w.request);
    const lookup = ['findByKey', accountId, 'purchase', idempotencyKey];
    const reads = held => [lookup, ['purchasesOf', w.request], ...held,
      ['prepare', { accountId, ...w.request, idempotencyKey, protocol: 'dacs-sr2-wallet-agreement' }],
      ['node', 'getBlockByNumber'], lookup];
    const result = [['get', accountId, id], ['history', id]];
    // For an open approval the adapter first reads its history, to see whether a check holds it. The client reads the handoff token
    // for the link, and the adapter discards the link.
    // Only the open order needs the additional saved operation and history for its next step.
    assert.deepEqual(repeats, { open: [...reads([['history', id]]), ['handoffTokenFor', id], ...result, ...result], settled: [...reads([]), ...result] });
  }
}

const scenario = process.argv[2];
test(scenario, async t => {
  await purchase(t, scenario);
  process.send('purchase checks complete');
});
