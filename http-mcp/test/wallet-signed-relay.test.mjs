// The testnet-tp1 wallet against the server's own signed relay: the wallet session and runtime a page loads, the mounted
// router, admission, database and installed keyless client, and a node double. This file, not a browser, carries the
// page's requests to the router, and the node double itself answers the unsigned node reads. The page does not save the
// Agreement record yet, so the tests post the record that the wallet wrote to its journal, unchanged, to the mounted
// journal route.
import { transport as registered } from './helpers/signed-transport-calls.mjs';
import { TEST_FEE_LIMIT } from './helpers/fee-limits.mjs';
import './helpers/lift-purchase-hold.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

// Loaded after the recorder above is in place, because they load the client.
const { createFakeIndexedDb } = await import('./helpers/indexeddb-double.mjs');
const { createFakeClock, createFakeLocks } = await import('./helpers/wallet-fence-doubles.mjs');
const { authority, transport } = await import('./helpers/portal-tp1.mjs');
const { agreement, checkAuthentication } = await import('./helpers/tp1-transaction-wallet.mjs');
const { memoryAnchorJournal, digest } = await import('./helpers/dacs-storage-anchor-wallet-fixture.mjs');
const { canonicalize } = await import('@kynesyslabs/dacs');
const { signedWorld, approvePayment, issue, readCreate } = await import('./helpers/signed-relay-world.mjs');
const { mountEvidence } = await import('./helpers/create-evidence-world.mjs');
const { CREATE_JOURNAL_HEADER } = await import('../src/portal/agreement-create-delivery.mjs');
const { PUBLIC_ORIGIN } = await import('./helpers/relay-world.mjs');
const { createSdkWalletSession } = await import('../public/portal/embedded-wallet/sdk-provider.mjs');
const { Demos, validateMnemonic } = await import('../public/portal/embedded-wallet/demos-runtime.mjs');

const networkFetch = globalThis.fetch;
const limited = { timeout: 60_000 };
const LANES = { create: '["create","purchase"]', pay: '["pay","purchase",2]' };
const PHASES = ['bind', 'signature', 'confirmTx', 'broadcast', 'broadcastTx'];
const DENIED = { error: 'relay_access_denied', message: 'relay access denied' };
const refusals = (s) => s.logger.lines.map((line) => JSON.parse(line)).filter(({ event }) => event === 'native_wallet_signed_refused').map(({ fields }) => fields);

/**
 * One buyer's purchase with the wallet of its page. `create()` and `pay()` send the Agreement CREATE and the payment
 * through the relay with a grant of their own; `saveRecord()` posts the CREATE's journal writes. `requests` holds the
 * signed phases that left the page, `at(name, send)` may answer one of them instead of the router (`send(changes)`
 * forwards it), and `reopen()` starts a new page over the same browser stores.
 */
async function purchase(t) {
  const buyer = new Demos(), mnemonic = buyer.newMnemonic();
  await buyer.connectWallet(mnemonic, { algorithm: 'ed25519' });
  const address = buyer.getAddress();
  // The server's world only knows the address: every signature in these tests is the page's own.
  const s = await signedWorld(t, { wallet: { address, signHex() { throw new Error('the server cannot sign'); } } });
  registered.calls.length = 0;
  const memory = memoryAnchorJournal(), written = [];
  const journal = { ...memory, put(lane, record) { written.push(structuredClone(record)); return memory.put(lane, record); } };
  const p = { s, address, requests: [], journal, at: () => undefined };
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url === '/portal/api/stop-state') return Response.json({ stopped: false });
    if (String(url) === location.origin + '/portal/api/tp1/authority') return Response.json(authority());
    // The runtime's own probe of the relay address comes as a Request.
    if (!init?.body) return networkFetch(url, init);
    const body = JSON.parse(init.body), name = body.phase ?? (body.method === 'execute' ? body.params[0].extra : null);
    if (body.method === 'nodeCall') {
      // The browser SDK asks for the height to sign and the block where the fee unit changed.
      const { message } = body.params[0];
      if (message === 'getLastBlockNumber') return Response.json({ result: 200, response: 41, require_reply: false, extra: null });
      const reply = await s.node.fetch(url, init);
      if (message !== 'getNetworkInfo') return reply;
      const info = await reply.json();
      info.response.forks.osDenomination.activationHeight = 0;
      // The page signs only for a node whose answer names the pinned chain.
      info.response.chainIdentity = authority().chainIdentity;
      return Response.json(info);
    }
    const send = (changes = {}) => networkFetch(url, { ...init, headers: { ...init.headers, origin: PUBLIC_ORIGIN }, ...changes });
    if (!PHASES.includes(name)) return send();
    p.requests.push({ name, body, headers: init.headers });
    return await p.at(name, send) ?? send();
  });
  let indexedDB = createFakeIndexedDb();
  p.reopen = async () => {
    p.session?.lock();
    indexedDB = indexedDB.restart();
    // The page is served by the router's own origin, which changes with a restart of the server.
    globalThis.location = new URL(s.w.origin + '/');
    p.session = createSdkWalletSession({ DemosCtor: Demos, validateMnemonic, transactionTransport: transport(location.origin), anchorJournal: p.journal,
      approve: () => true, indexedDB, locks: createFakeLocks(), clock: createFakeClock() });
    await p.session.importMnemonic(mnemonic);
    if (p.capability) p.session.setRelayAccess(p.capability);
  };
  await p.reopen();
  const request = (params) => p.session.request({ method: 'sendTransaction', params: [params], effect: { operationId: 'purchase' } }, TEST_FEE_LIMIT);
  const use = ({ capability, capabilityHash }) => { p.capability = capability; p.grant = () => s.w.db.prepare('SELECT * FROM signed_relay_grants WHERE capability_hash=?').get(capabilityHash); p.session.setRelayAccess(capability); };
  p.rows = (kind) => indexedDB.committedRecords(LANES[kind]).map(({ kind: record }) => record);
  p.names = () => p.requests.map(({ name }) => name);
  p.resume = (kind) => p.session.request({ method: 'resumeEffect', params: [{ lane: LANES[kind] }], effect: { operationId: 'purchase', approval: () => true } });
  p.again = () => request(p.sending);

  p.create = async () => {
    const { w } = s;
    p.sending = await agreement(buyer, w.transportBinding);
    w.db.prepare("UPDATE operations SET terms=?, job_id=? WHERE id='purchase'").run(JSON.stringify({ ...w.load().terms, network: p.sending.network }), p.sending.jobId);
    await w.send(p.sending);
    const start = w.start();
    assert.ok(w.delivery.bindStart({ operationId: 'purchase', start }));
    const claimed = w.delivery.claim({ operationId: 'purchase', start, consume() {}, mintRelay: () => issue(w, 'create', start.expiresAt) });
    p.journalCapability = claimed.journalCapability;
    use(claimed.relayAccess);
    return request(p.sending);
  };
  p.record = () => p.journal.snapshot()[0][1];
  p.saveRecord = async () => {
    const { w } = s, record = p.record();
    const server = await mountEvidence(t, { ...w, journal: memoryAnchorJournal(), now: w.clock.now, readPurchase: (id, token) => ({ ...w.purchases.portalOperation(id, token), kind: 'purchase' }) });
    const post = async (body) => {
      const response = await networkFetch(server + '/portal/api/purchase/purchase/agreement-create/journal', { method: 'POST',
        headers: { 'content-type': 'application/json', [CREATE_JOURNAL_HEADER]: p.journalCapability }, body: canonicalize({ token: 'purchase', lane: record.lane, ...body }) });
      const answer = await response.json();
      assert.equal(response.status, 200, JSON.stringify(answer));
      return answer;
    };
    for (const saved of written) await post({ op: 'put', record: saved });
    // The server names its own stage; the signed transaction is the one the wallet sent.
    assert.deepEqual((await post({ op: 'get' })).record.signedTransaction, record.signedTransaction);
  };
  p.pay = async () => {
    await readCreate(s, { tx: p.record().signedTransaction });
    approvePayment(s.w);
    const { payload } = s.w.db.prepare("SELECT payload FROM write_coordinates WHERE operation_id='purchase'").get();
    p.sending = JSON.parse(payload);
    use(issue(s.w, 'pay'));
    p.requests.length = 0;
    return request(p.sending);
  };
  // Sends up to the lane under test; for a payment, after its complete CREATE.
  p.send = async (kind) => {
    if (kind === 'create') return p.create();
    const { at } = p;
    p.at = () => undefined;
    assert.equal((await p.create()).success, true);
    await p.saveRecord();
    p.at = at;
    return p.pay();
  };
  p.headers = async (last) => {
    const identity = 'ed25519:' + address, timestamp = String(last + 1);
    const { data } = await buyer.signMessage(digest(identity + ':' + timestamp), { algorithm: 'ed25519', raw: true });
    return { identity, timestamp, signature: data.replace(/^0x/, '') };
  };
  p.effects = () => [registered.calls.length, s.node.confirms.length, s.node.broadcasts.length];
  return p;
}

test('native payment and CREATE authenticate their one confirmed-hash claim', limited, async (t) => {
  const p = await purchase(t);
  for (const kind of ['create', 'pay']) {
    const before = registered.calls.length;
    if (kind === 'pay') await p.saveRecord();
    const answer = await (kind === 'create' ? p.create() : p.pay());
    assert.equal(answer.success, true, JSON.stringify(answer));
    assert.deepEqual(p.names(), PHASES);
    assert.deepEqual(registered.calls.slice(before), PHASES);
    const signed = p.requests[2].body.params[0].data, claim = p.requests[3].body;
    assert.deepEqual([claim.hash, answer.data.hash], [signed.hash, signed.hash]);
    let last = 0;
    for (const { headers } of p.requests) {
      const timestamp = checkAuthentication(p.address, headers);
      assert.ok(timestamp > last);
      last = timestamp;
      assert.equal(headers['x-dacs-relay-access'], p.capability);
    }
    const grant = p.grant();
    assert.deepEqual([grant.lane_stage, grant.confirmed_hash, grant.lease_hash], ['signed', signed.hash, digest(claim.leaseId)]);
    assert.deepEqual([p.s.node.confirms.at(-1), p.s.node.broadcasts.at(-1)], [signed, signed]);
    assert.deepEqual(p.rows(kind), ['signing-started', 'signed','confirm-started', 'confirm-acknowledged', 'broadcast-started', 'broadcast-acknowledged']);
  }
  assert.deepEqual([p.s.node.confirms.length, p.s.node.broadcasts.length, refusals(p.s)], [2, 2, []]);
});

test('a payment without its saved Agreement record is refused and nothing is sent', limited, async (t) => {
  const p = await purchase(t);
  assert.equal((await p.create()).success, true);
  const [calls, confirms, broadcasts] = p.effects();
  const answer = await p.pay();
  assert.deepEqual([answer.success, answer.error?.code, answer.data.state], [false, 'outcome_unknown', 'unknown']);
  assert.deepEqual(refusals(p.s), [{ phase: 'confirmTx', cause: 'signed_relay_create_unreadable' }]);
  assert.deepEqual([p.names(), registered.calls.slice(calls), p.grant().confirmed_hash], [['bind', 'signature', 'confirmTx'], ['bind', 'signature'], null]);
  const requests = p.requests.length;
  for (const reopened of [false, true]) {
    if (reopened) await p.reopen();
    assert.equal((await p.again()).error.code, 'outcome_unknown');
    assert.equal((await p.resume('pay')).error.code, 'signed_relay_recovery_unavailable');
  }
  assert.deepEqual([p.requests.length, p.effects().slice(1)], [requests, [confirms, broadcasts]]);
});

test('a different hash or a repeated claim never reaches the transport', limited, async (t) => {
  for (const kind of ['create', 'pay']) {
    // The hash is changed after the wallet's own checks, on the way to the router.
    const changed = await purchase(t);
    let before;
    changed.at = (name, send) => {
      if (name !== 'broadcast') return undefined;
      before = changed.effects();
      return send({ body: JSON.stringify({ ...changed.requests.at(-1).body, hash: 'c'.repeat(64) }) });
    };
    const refused = await changed.send(kind);
    assert.deepEqual([refused.error.code, refused.error.cause, refused.data.state], ['outcome_unknown', 'relay_access_denied', 'unknown']);
    assert.deepEqual([changed.effects(), refusals(changed.s).map(({ phase }) => phase)], [before, ['broadcast']]);
    assert.equal(changed.names().at(-1), 'broadcast');

    const repeated = await purchase(t);
    let second;
    repeated.at = async (name, send) => {
      if (name !== 'broadcast') return undefined;
      const first = await send(), { body, headers } = repeated.requests.at(-1), forwarded = repeated.effects();
      assert.equal(first.status, 200);
      const again = await send({ body: JSON.stringify(body), headers: { ...headers, ...await repeated.headers(Number(headers.timestamp)), origin: PUBLIC_ORIGIN } });
      second = [again.status, await again.json()];
      assert.deepEqual(repeated.effects(), forwarded);
      return first;
    };
    assert.equal((await repeated.send(kind)).success, true, 'the one claim still broadcasts');
    assert.deepEqual(second, [403, DENIED]);
    assert.deepEqual(refusals(repeated.s).map(({ phase }) => phase), ['broadcast']);
    assert.equal(repeated.s.node.broadcasts.length, kind === 'create' ? 1 : 2);
  }
});

test('restart and a lost claim answer only read back the retained hash', limited, async (t) => {
  // Where the page or its answer is lost, by the request at which it happens and whether the router got that request.
  const cuts = { 'before the claim': ['broadcast', false], 'before the claim is answered': ['broadcast', true], 'before the broadcast': ['broadcastTx', false], 'with a dropped claim answer': ['broadcast', 'dropped'] };
  for (const kind of ['create', 'pay']) for (const [name, [cut, forwarded]] of Object.entries(cuts)) {
    const p = await purchase(t), reached = Promise.withResolvers();
    p.at = async (phase, send) => {
      if (phase !== cut) return undefined;
      if (forwarded) assert.equal((await send()).status, 200);
      reached.resolve();
      if (forwarded === 'dropped') throw new TypeError('connection reset');
      return new Promise(() => {});
    };
    const sending = p.send(kind);
    await Promise.race([reached.promise, sending]);
    assert.equal(p.names().at(-1), cut, `${kind} ${name}`);
    if (forwarded === 'dropped') assert.equal((await sending).error.code, 'outcome_unknown');
    const { hash } = p.requests.find(({ name: phase }) => phase === 'confirmTx').body.params[0].data;
    const [requests, effects] = [p.requests.length, p.effects()];
    await p.s.restart();
    p.at = () => undefined;
    await p.reopen();
    const rows = p.rows(kind);
    // Sending again may ask the user again, but the saved lane refuses it before any request or signature.
    for (const attempt of [() => p.resume(kind), p.again, () => p.resume(kind)]) {
      const answer = await attempt();
      assert.deepEqual([answer.success, answer.data?.hash, answer.data?.state], [false, hash, 'unknown'], `${kind} ${name}`);
      assert.equal(answer.error.code, attempt === p.again ? 'outcome_unknown' : 'signed_relay_recovery_unavailable');
    }
    const history = await p.session.request({ method: 'readEffectHistory', params: [{ lane: LANES[kind] }] });
    assert.equal(history.data.hash, hash);
    assert.deepEqual([p.requests.length, p.effects(), p.rows(kind)], [requests, effects, rows], `${kind} ${name}`);
  }
});
