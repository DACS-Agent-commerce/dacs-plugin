// The native wallet relay admits only the wallet bound to a live purchase handoff, through a capability minted
// with the handoff. The mounted route uses keyless views. Direct fixtures exercise the header and body checks.
import './helpers/purchase-admission-hook.mjs';
import './helpers/lift-purchase-hold.mjs';
import { setAdmission } from './helpers/purchase-admission-double.mjs';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const client = await import('@kynesyslabs/dacs-client');
const { createPortalRouter } = await import('../src/portal/routes.mjs');
const { createAgreementCreateEvidenceRouter } = await import('../src/portal/agreement-create-evidence.mjs');
const { createAgreementCreateRouter } = await import('../src/portal/agreement-create-routes.mjs');
const { openDatabase } = await import('../src/store/database.mjs');
const { RELAY_LIVE_LIMIT, RELAY_PHASES, RelayAccessError, createRelayAccess } = await import('../src/wallet/relay-access.mjs');
const { databaseRows } = await import('./helpers/database-rows.mjs');
const { assertForwarded, mountedRelay, retainCreate, signedCreate, BINDING_PATH, BUYER, HOUR, OTHER_WALLET, RPC_PATH, START, TX_HASH, nodeRead, openHeldTransport, readback, release, leasedRelease, seedPurchase, startRelay, testClock } = await import('./helpers/relay-world.mjs');
const { purchaseOperation, purchaseService, startPortal } = await import('./helpers/portal-world.mjs');

let held, fixture;
before(async () => { held = await openHeldTransport(); });
after(async () => { await held?.close(); });

async function relayWorld(t, { purchases = [{ operationId: 'op-relay' }], wrapAccess = (access) => access } = {}) {
  const db = openDatabase(':memory:');
  let relay;
  t.after(async () => { try { await relay?.close(); } finally { db.close(); } });
  for (const purchase of purchases) seedPurchase(db, purchase);
  const clock = testClock();
  const access = createRelayAccess({ db, now: clock.now }), signedIn = { account: 'acct-relay' };
  relay = await startRelay({ db, transport: held.transport, clock, relayAccess: wrapAccess(access), requestAccount: async () => signedIn.account });
  const sentBefore = held.nodeRequests.length;
  return {
    db, clock, relay, access, signedIn,
    mint: (operationId = 'op-relay', phases = RELAY_PHASES) => access.mint({ operationId, phases }).capability,
    nodeRequestsSent: () => held.nodeRequests.length - sentBefore,
  };
}

// What each answer shows about how far the call went.
const refusedByRelay = (answer) => answer.status === 403 && answer.body?.error === 'relay_access_denied';
const readFromRetainedRecord = answer => answer.status === 200 && answer.body.hash === fixture.stage.hash && answer.body.noResend;

async function bound(t) {
  fixture ??= await signedCreate();
  const admitted = [], selected = [];
  const routerFactories = { agreementCreate: createAgreementCreateRouter, evidence: createAgreementCreateEvidenceRouter, portal(options) {
    return createPortalRouter({ ...options,
      relayAccess: { ...options.relayAccess, admit(input) { admitted.push(input.phase); return options.relayAccess.admit(input); } },
      nativeTransportFor(...args) { selected.push(args[0].operationId); return options.nativeTransportFor(...args); } });
  } };
  const w = await mountedRelay(t, { appOptions: { routerFactories,
    purchaseClientNamespace: { ...client, createPurchaseService: () => ({ prepare() {} }) } } });
  const capability = w.purchase('op-relay', fixture.wallet);
  await w.bind('op-relay');
  await retainCreate(w.h, 'op-relay', fixture);
  const checks = [];
  const delivery = w.sdk().delivery, verify = delivery.hasReadbackHash;
  delivery.hasReadbackHash = input => { checks.push(input.hash); return verify(input); };
  w.node.reads.length = 0;
  return { ...w, admitted, selected, checks, capability, body: { phase: 'readback', address: fixture.wallet, hash: fixture.stage.hash } };
}
const settles = () => new Promise((resolve) => setImmediate(resolve));
async function until(condition) {
  for (let turn = 0; turn < 1000 && !condition(); turn += 1) await settles();
  assert.ok(condition(), 'the awaited state was not reached');
}

async function assertExpired(relay, path, body, capability) {
  const rows = databaseRows(relay.db), sent = held.nodeRequests.length;
  const answer = await relay.post(path, body, capability);
  assert.ok(refusedByRelay(answer));
  assert.equal(answer.body.cause, undefined);
  assert.equal(databaseRows(relay.db), rows);
  assert.equal(held.nodeRequests.length, sent);
}

test("a relay call carrying a live capability for the purchase's bound wallet is forwarded once to the client's native transport", async (t) => {
  const w = await bound(t);
  const rows = databaseRows(w.h.app.db);
  assert.ok(readFromRetainedRecord(await w.post(BINDING_PATH, w.body, w.capability)));
  assert.equal(databaseRows(w.h.app.db), rows);
  for (const body of [release(fixture.wallet), leasedRelease(fixture.wallet)]) assert.ok(refusedByRelay(await w.post(BINDING_PATH, body, w.capability)));
  assert.equal((await w.post(RPC_PATH, nodeRead, w.capability)).status, 200);
  assert.equal(w.selected.length, 2);
  assert.equal(w.node.reads.filter(name => name === 'getNetworkInfo').length, 2);
  assert.deepEqual(w.checks, [w.body.hash, w.body.hash]);
  // A fixed registered transport also takes lease releases.
  const fixed = await relayWorld(t);
  const capability = fixed.mint();
  await assertForwarded(held, fixed.relay, capability, BINDING_PATH, readback());
  await assertForwarded(held, fixed.relay, capability, BINDING_PATH, release());
  await assertForwarded(held, fixed.relay, capability, BINDING_PATH, leasedRelease());
  await assertForwarded(held, fixed.relay, capability, RPC_PATH, nodeRead);
  assert.equal(fixed.nodeRequestsSent(), 1);
});

test("a relay call with no capability, an unknown one or another purchase's capability is refused relay_access_denied and forwards nothing", async (t) => {
  const w = await relayWorld(t, { purchases: [{ operationId: 'op-relay' }, { operationId: 'op-other', accountId: 'acct-other', wallet: OTHER_WALLET }] });
  const unknown = createHash('sha256').update('never minted').digest('base64url');
  const answers = [];
  for (const capability of [undefined, '', 'too-short', `${unknown}=`, unknown]) {
    answers.push(await w.relay.post(BINDING_PATH, readback(), capability), await w.relay.post(BINDING_PATH, release(), capability), await w.relay.post(RPC_PATH, nodeRead, capability));
  }
  // Another purchase's capability for this purchase's wallet (an RPC read names no wallet and no purchase).
  const other = w.mint('op-other');
  w.signedIn.account = 'acct-other';
  answers.push(await w.relay.post(BINDING_PATH, readback(), other), await w.relay.post(BINDING_PATH, release(), other));
  w.signedIn.account = 'acct-relay';
  // A phase outside the capability's set.
  answers.push(await w.relay.post(BINDING_PATH, release(), w.mint('op-relay', ['readback'])), await w.relay.post(RPC_PATH, nodeRead, w.mint('op-relay', ['readback'])));
  for (const answer of answers) assert.ok(refusedByRelay(answer), JSON.stringify(answer));
  assert.equal(new Set(answers.map((answer) => JSON.stringify(answer.body))).size, 1, 'every refusal has the same body');
  const capability = w.mint();
  assert.deepEqual(await w.relay.post(BINDING_PATH, readback(), capability, { origin: 'https://elsewhere.test' }), { status: 403, body: { error: 'wrong_origin' } });
  assert.deepEqual(await w.relay.post(BINDING_PATH, { ...readback(), consumedByHash: TX_HASH }, capability), { status: 400, body: { error: 'invalid_params' } });
  assert.equal(w.nodeRequestsSent(), 0);
});

test('a capability past its handoff expiry is refused, and readback with it answers only from the retained record', async (t) => {
  const w = await bound(t);
  w.clock.at += HOUR;
  assert.ok(refusedByRelay(await w.post(RPC_PATH, nodeRead, w.capability)));
  for (const phase of ['bind', 'release']) assert.ok(refusedByRelay(await w.post(BINDING_PATH, { phase, address: fixture.wallet }, w.capability)));
  assert.ok(refusedByRelay(await w.post(BINDING_PATH, leasedRelease(fixture.wallet), w.capability)));
  assert.equal(w.selected.length, 0);
  assert.ok(readFromRetainedRecord(await w.post(BINDING_PATH, w.body, w.capability)));
  assert.throws(() => w.mint('op-relay', RELAY_PHASES), RelayAccessError);
  const fixed = await relayWorld(t);
  const capability = fixed.mint();
  fixed.clock.at = START + HOUR;
  await assertExpired(fixed.relay, RPC_PATH, nodeRead, capability);
  await assertExpired(fixed.relay, BINDING_PATH, { phase: 'bind', address: BUYER }, capability);
  // Readback goes to the transport's passive retained-record read.
  await assertForwarded(held, fixed.relay, capability, BINDING_PATH, readback());
  // Releasing a lease never signs or resends, so it still reaches a fixed transport.
  await assertForwarded(held, fixed.relay, capability, BINDING_PATH, release());
  await assertForwarded(held, fixed.relay, capability, BINDING_PATH, leasedRelease());
  assert.throws(() => fixed.mint(), RelayAccessError, 'a handoff past its expiry gets no capability');
  assert.equal(fixed.nodeRequestsSent(), 0);
});

test("a relay body naming a wallet other than the capability's wallet is refused before the transport is called", async (t) => {
  const w = await relayWorld(t);
  const capability = w.mint();
  for (const body of [readback(OTHER_WALLET), release(OTHER_WALLET), readback(BUYER.toUpperCase().replace('0X', '0x')), { phase: 'readback', hash: TX_HASH }]) {
    assert.ok(refusedByRelay(await w.relay.post(BINDING_PATH, body, capability)), JSON.stringify(body));
  }
  assert.equal(w.nodeRequestsSent(), 0);
});

test('a relay call whose stored operation is not a purchase is refused relay_access_denied', async (t) => {
  const w = await relayWorld(t);
  const capability = w.mint();
  w.db.prepare("UPDATE operations SET kind = 'identity' WHERE id = 'op-relay'").run();
  assert.equal(w.access.admit({ presented: capability, wallet: BUYER, phase: 'readback' }).live, false);
  const answer = await w.relay.post(BINDING_PATH, readback(), capability);
  assert.ok(refusedByRelay(answer), JSON.stringify(answer));
  assert.equal(answer.body.cause, undefined);
  assert.equal(w.nodeRequestsSent(), 0);
});

test('capabilities are stored hashed and survive restart, and a pre-restart capability works only inside its window', async (t) => {
  const w = await bound(t);
  const path = w.h.config.databasePath;
  w.sdk().relayAccess.revokeOperation('op-relay');
  // Minted by another process, which then exits.
  const mintScript = `
    const { openDatabase } = await import(${JSON.stringify(pathToFileURL(join(import.meta.dirname, '../src/store/database.mjs')).href)});
    const { createRelayAccess, RELAY_PHASES } = await import(${JSON.stringify(pathToFileURL(join(import.meta.dirname, '../src/wallet/relay-access.mjs')).href)});
    const db = openDatabase(${JSON.stringify(path)});
    process.stdout.write(JSON.stringify(createRelayAccess({ db, now: () => ${START} }).mint({ operationId: 'op-relay', phases: RELAY_PHASES })));
    db.close();`;
  const minted = JSON.parse(execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', mintScript], { encoding: 'utf8' }));
  assert.equal(minted.expiresAt, new Date(START + HOUR).toISOString());

  const db = w.h.app.db;
  const rows = db.prepare('SELECT * FROM relay_capabilities').all();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].capability_hash, createHash('sha256').update(`dacs-relay-access:${minted.capability}`).digest('hex'));
  assert.doesNotMatch(JSON.stringify(rows), new RegExp(minted.capability), 'the capability itself is never stored');
  setAdmission('held');
  await w.h.restart();
  // While the client holds purchase actions no new session gets a seller transport, so none opens.
  await assert.rejects(w.bind('op-relay'), { code: 'profile_not_admitted' });
  setAdmission('testnet-tp1');
  await w.bind('op-relay');
  setAdmission('held');
  w.node.reads.length = 0;
  const answer = await w.post(RPC_PATH, nodeRead, minted.capability);
  assert.deepEqual([answer.status, answer.body.error], [409, 'profile_not_admitted']);
  assert.ok(!w.node.reads.includes('getNetworkInfo'));
  w.clock.at = Date.parse(minted.expiresAt);
  assert.ok(refusedByRelay(await w.post(RPC_PATH, nodeRead, minted.capability)));
  assert.ok(readFromRetainedRecord(await w.post(BINDING_PATH, w.body, minted.capability)));
});

test('a relay body over 64 KiB is refused before parsing', async (t) => {
  const w = await relayWorld(t);
  const capability = w.mint();
  const oversized = JSON.stringify({ ...readback(), padding: 'x'.repeat(70 * 1024) });
  for (const path of [BINDING_PATH, RPC_PATH]) {
    assert.equal((await w.relay.post(path, oversized, capability)).status, 413);
    // Without a well-formed capability the body is not read at all.
    assert.ok(refusedByRelay(await w.relay.post(path, oversized)));
  }
  assert.equal(w.nodeRequestsSent(), 0);
});

test('the access log and relay logs never contain the capability value', async (t) => {
  const w = await relayWorld(t);
  const capability = w.mint();
  await w.relay.post(BINDING_PATH, readback(), capability);
  await w.relay.post(BINDING_PATH, release(), capability);
  await w.relay.post(RPC_PATH, nodeRead, capability);
  await w.relay.post(BINDING_PATH, readback(OTHER_WALLET), capability);
  await w.relay.post(BINDING_PATH, JSON.stringify({ padding: 'x'.repeat(70 * 1024) }), capability);
  w.clock.at = START + HOUR;
  await w.relay.post(RPC_PATH, nodeRead, capability);
  assert.ok(w.relay.logger.lines.length > 0, 'the relay logged its failures');
  for (const line of [...w.relay.logger.lines, ...w.relay.requestTargets]) assert.doesNotMatch(line, new RegExp(capability));
});

test('two concurrent relay calls on one capability reach the transport in order and never as two broadcasts of the same bytes', async (t) => {
  const w = await bound(t);
  const fence = await w.sdk().owner.acquireConnectionFence();
  const settled = [];
  const call = name => w.post(BINDING_PATH, w.body, w.capability).then(answer => { settled.push(name); return answer; });
  const first = call('first');
  await until(() => w.checks.length === 1);
  const initial = w.admitted.length;
  const second = call('second');
  try {
    await until(() => w.admitted.length >= initial + 1);
    assert.equal(w.admitted.length, initial + 1);
    assert.equal(w.selected.length, 1);
  } finally { fence.release(); }
  for (const result of await Promise.all([first, second])) assert.ok(readFromRetainedRecord(result));
  assert.deepEqual(settled, ['first', 'second']);
  assert.equal(w.selected.length, 2);
  assert.deepEqual(w.checks, Array(4).fill(w.body.hash));
});

test('an upstream failure answers 500 with the outcome-unknown body and never a status the wallet SDK retries', async (t) => {
  const closed = await openHeldTransport();
  const db = openDatabase(':memory:');
  seedPurchase(db, { operationId: 'op-relay' });
  const clock = testClock();
  const relay = await startRelay({ db, transport: closed.transport, clock });
  t.after(async () => { await relay.close(); db.close(); await closed.close(); });
  const capability = relay.relayAccess.mint({ operationId: 'op-relay', phases: RELAY_PHASES }).capability;
  // A closed SDK view with the process owner still current is an upstream failure.
  await closed.transport.close();
  const answer = await relay.post(BINDING_PATH, readback(), capability);
  assert.equal(answer.status, 500);
  assert.equal(answer.body.error, 'transport_closed');
  assert.match(answer.body.message, /nothing is retried/);
  assert.equal(closed.nodeRequests.length, 0);
  const w = await bound(t);
  w.sdk().owner.close();
  assert.ok(refusedByRelay(await w.post(BINDING_PATH, w.body, w.capability)));
  assert.deepEqual(w.node.reads, []);
  for (const body of [readback(), release(), nodeRead]) {
    const path = body === nodeRead ? RPC_PATH : BINDING_PATH;
    assert.ok(![502, 503, 504].includes((await relay.post(path, body, capability)).status));
  }
});

test('bind, signature and execute calls are refused relay_access_denied and send nothing to the node', async (t) => {
  const w = await relayWorld(t);
  const capability = w.mint();
  const execute = (extra) => ({ method: 'execute', params: [{ extra, data: { hash: TX_HASH } }] });
  for (const [path, body] of [[BINDING_PATH, { phase: 'bind', address: BUYER }], [BINDING_PATH, { phase: 'signature', address: BUYER, hash: TX_HASH }],
    [RPC_PATH, execute('confirmTx')], [RPC_PATH, execute('broadcastTx')]]) {
    assert.ok(refusedByRelay(await w.relay.post(path, body, capability)), JSON.stringify(body));
  }
  assert.equal(w.nodeRequestsSent(), 0);
});

test('a router without signed admission refuses the broadcast claim', async (t) => {
  let admissions = 0;
  const w = await relayWorld(t, { wrapAccess: (access) => ({
    ...access,
    admit(args) { admissions += 1; return access.admit(args); },
  }) });
  const capability = w.mint();
  assert.equal(w.access.admit({ presented: capability, wallet: BUYER, phase: 'broadcast' }).live, true);
  const claim = { address: BUYER, phase: 'broadcast', leaseId: 'a'.repeat(32), hash: TX_HASH };
  assert.ok(refusedByRelay(await w.relay.post(BINDING_PATH, claim, capability)));
  assert.equal(admissions, 0);
  assert.equal(w.nodeRequestsSent(), 0);
});

test('a repeated handoff recovers relay access for the same live handoff, account, operation and wallet, keeping at most four live capabilities', async (t) => {
  const db = openDatabase(':memory:');
  let portal;
  t.after(async () => { try { await portal?.close(); } finally { db.close(); } });
  seedPurchase(db, { operationId: 'op-relay' });
  const clock = testClock();
  const relayAccess = createRelayAccess({ db, now: clock.now });
  // The client re-issues the same payload while its nonce fence holds.
  const { service, calls } = purchaseService({ operation: purchaseOperation('op-relay', 'payment_handoff'), answers: { prepareHandoff: { operation: purchaseOperation('op-relay', 'payment_handoff'), payload: { hash: TX_HASH } } } });
  portal = await startPortal({ db, purchases: service, relayAccess });
  const handoffs = [];
  for (let attempt = 0; attempt < RELAY_LIVE_LIMIT + 1; attempt += 1) handoffs.push(await portal.post('handoff'));
  assert.equal(calls.filter(({ name }) => name === 'prepareHandoff').length, RELAY_LIVE_LIMIT + 1);
  const capabilities = handoffs.map(({ status, body }) => {
    assert.equal(status, 200);
    assert.deepEqual(Object.keys(body.relayAccess).sort(), ['capability', 'expiresAt']);
    return body.relayAccess.capability;
  });
  assert.equal(new Set(capabilities).size, capabilities.length);
  assert.throws(() => relayAccess.admit({ presented: capabilities[0], wallet: BUYER, phase: 'readback' }), RelayAccessError, 'the oldest is dropped');
  for (const capability of capabilities.slice(1)) {
    const admitted = relayAccess.admit({ presented: capability, wallet: BUYER, phase: 'readback' });
    const capabilityHash = createHash('sha256').update(`dacs-relay-access:${capability}`).digest('hex');
    assert.ok(db.prepare('SELECT 1 FROM relay_capabilities WHERE capability_hash = ?').get(capabilityHash));
    assert.ok(Object.isFrozen(admitted));
    assert.equal(typeof admitted.recheck, 'function');
    assert.equal(admitted.recheck(), true);
    assert.deepEqual({ ...admitted }, { capabilityHash, recheck: admitted.recheck, accountId: 'acct-relay', operationId: 'op-relay', wallet: BUYER, phases: [...RELAY_PHASES], expiresAt: new Date(START + HOUR).toISOString(), live: true });
  }
});

test('closure, revocation or expiry during the relay wait forwards nothing that needs live access, and an expired readback stays a retained-record read', async (t) => {
  for (const change of ['revoked', 'handoff closed', 'expired', 'unlink', 'closed', 'expired readback']) {
    const w = await bound(t);
    const fence = await w.sdk().owner.acquireConnectionFence();
    const first = w.post(BINDING_PATH, w.body, w.capability);
    await until(() => w.checks.length === 1);
    const initial = w.admitted.length, db = w.h.app.db;
    const retained = change === 'expired readback';
    const waiting = w.post(retained ? BINDING_PATH : RPC_PATH, retained ? w.body : nodeRead, w.capability);
    try {
      await until(() => w.admitted.length >= initial + 1);
      assert.equal(w.selected.length, 1);
      if (change === 'revoked') w.sdk().relayAccess.revokeOperation('op-relay');
      if (change === 'closed') w.sdk().owner.close();
      if (change === 'unlink') db.prepare('DELETE FROM wallets').run();
      if (change === 'handoff closed') db.prepare('UPDATE operations SET handoff_expires_at = ?').run(new Date(START - 1).toISOString());
      if (change.startsWith('expired')) w.clock.at += HOUR;
    } finally { fence.release(); }
    const lost = ['revoked', 'closed', 'unlink'].includes(change);
    assert.ok((lost ? refusedByRelay : readFromRetainedRecord)(await first), change);
    assert.ok((retained ? readFromRetainedRecord : refusedByRelay)(await waiting), change);
    assert.equal(w.node.reads.filter(name => name === 'getNetworkInfo').length, retained ? 2 : 1);
    assert.equal(w.node.reads.filter(name => name === 'getTransactionStatus').length, retained ? 2 : change === 'closed' ? 0 : 1);
  }
});
