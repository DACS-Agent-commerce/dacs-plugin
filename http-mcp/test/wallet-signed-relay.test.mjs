// The testnet-tp1 wallet against the server's own signed relay: the wallet session and runtime a page loads, the mounted
// router, admission, database and installed keyless client, and a node double. This file, not a browser, carries the
// page's requests to the router, and the node double itself answers the unsigned node reads. The page does not save the
// Agreement record yet, so the tests post the record that the wallet wrote to its journal, unchanged, to the mounted
// journal route.
import { createEffect, walletEffect } from './helpers/wallet-check.mjs';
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
const { signedWorld, approvePayment, issue, readCreate } = await import('./helpers/signed-relay-world.mjs');
const { nodeTook } = await import('./helpers/node-broadcast-answer.mjs');
const { mountEvidence } = await import('./helpers/create-evidence-world.mjs');
const { CREATE_JOURNAL_HEADER } = await import('../src/portal/agreement-create-delivery.mjs');
const { canonicalWithPreserved } = await import('../src/portal/agreement-create-lane.mjs');
const { BINDING_PATH, PUBLIC_ORIGIN } = await import('./helpers/relay-world.mjs');
const { createSdkWalletSession } = await import('../public/portal/embedded-wallet/sdk-provider.mjs');
const { Demos, validateMnemonic } = await import('../public/portal/embedded-wallet/demos-runtime.mjs');

const networkFetch = globalThis.fetch;
const limited = { timeout: 60_000 };
const LANES = { create: '["create","purchase"]', pay: '["pay","purchase",2]' };
const PHASES = ['bind', 'signature', 'confirmTx', 'broadcast', 'broadcastTx'];
const DENIED = { error: 'relay_access_denied', message: 'relay access denied' };
const TAKEN = { error: 'signed_relay_already_forwarded', message: 'this request was already taken for this grant; read back, never resend' };
const OTHER_HASH = 'e'.repeat(64);
const took = (tx, extra) => { const answer = nodeTook(tx); return { ...answer, extra: { ...answer.extra, ...extra } }; };
// Answers with result 200 that do not name exactly the sent transaction, or name it beside a failure. The node writes
// the hash as it was sent: 64 lower-case hex digits without a prefix.
const UNPROVEN = {
  'only a status': () => ({ result: 200 }),
  'another hash in response': () => ({ result: 200, response: { hash: OTHER_HASH }, require_reply: false, extra: null }),
  'another hash in extra': (tx) => took(tx, { hash: OTHER_HASH }),
  'a null response without extra': () => ({ result: 200, response: null, require_reply: false, extra: null }),
  'the hash in upper case': (tx) => took(tx, { hash: tx.hash.toUpperCase() }),
  'the hash with 0x': (tx) => took(tx, { hash: '0x' + tx.hash }),
  'a message without a hash': () => ({ result: 200, response: { message: 'Transaction relayed to validators' }, require_reply: false, extra: null }),
  'the hash in extra and another in response': (tx) => ({ ...nodeTook(tx), response: { hash: OTHER_HASH } }),
  'the hash beside an error': (tx) => took(tx, { error: 'mempool full' }),
  'the hash beside success false': (tx) => ({ ...nodeTook(tx), response: { success: false } }),
  'the hash with another disposition': (tx) => took(tx, { disposition: 'rejected' }),
  'the hash in response with a non-mempool disposition in extra': (tx) => ({ result: 200, response: { hash: tx.hash }, require_reply: false, extra: { disposition: 'rejected' } }),
  'the hash beside published false': (tx) => took(tx, { published: false }),
  'the hash in response and another txHash in extra': (tx) => ({ result: 200, response: { hash: tx.hash }, require_reply: false, extra: { txHash: OTHER_HASH } }),
};
const refusals = (s) => s.logger.lines.map((line) => JSON.parse(line)).filter(({ event }) => event === 'native_wallet_signed_refused').map(({ fields }) => fields);

/**
 * One buyer's purchase with the wallet of its page. `create()` and `pay()` send the Agreement CREATE and the payment
 * through the relay with a grant of their own; `saveRecord()` posts the CREATE's journal writes. `requests` holds the
 * signed phases that left the page, `at(name, send)` may answer one of them instead of the router (`send(changes)`
 * forwards it), and `reopen()` starts a new page over the same browser stores.
 */
async function purchase(t, DemosCtor = Demos) {
  const buyer = new Demos(), mnemonic = buyer.newMnemonic();
  await buyer.connectWallet(mnemonic, { algorithm: 'ed25519' });
  const address = buyer.getAddress();
  // The server's world only knows the address: every signature in these tests is the page's own.
  const s = await signedWorld(t, { wallet: { address, signHex() { throw new Error('the server cannot sign'); } } });
  registered.calls.length = 0;
  const memory = memoryAnchorJournal(), written = [];
  const journal = { ...memory, put(lane, record) { written.push(structuredClone(record)); return memory.put(lane, record); } };
  const p = { s, address, requests: [], journal, at: () => undefined, fee: null, onApprove: null };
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
      if (message === 'getNetworkParameters' && p.fee) return Response.json({ result: 200, response: p.fee, require_reply: false, extra: null });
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
    p.session = createSdkWalletSession({ DemosCtor, validateMnemonic, transactionTransport: transport(location.origin), anchorJournal: p.journal,
      approve: () => { p.onApprove?.(); return true; }, indexedDB, locks: createFakeLocks(), clock: createFakeClock() });
    await p.session.importMnemonic(mnemonic);
    if (p.capability) p.session.setRelayAccess(p.capability);
  };
  await p.reopen();
  const request = params => {
    const effect = params.content?.type === 'native' ? walletEffect('purchase', 'payment', id => {
      const { delivery, db } = s.w;
      delivery.checkChallenge(id);
      const saved = db.prepare('SELECT payload FROM write_coordinates WHERE operation_id=?').get(id);
      const order = s.w.load(id);
      return { id: order.id, ready: order.status === 'payment_handoff' && saved?.payload === JSON.stringify(params) };
    }) : createEffect('purchase', s.w.delivery);
    return p.session.request({ method: 'sendTransaction', params: [params], effect }, TEST_FEE_LIMIT);
  };
  const use = ({ capability, capabilityHash }) => { p.capability = capability; p.grant = () => s.w.db.prepare('SELECT * FROM signed_relay_grants WHERE capability_hash=?').get(capabilityHash); p.session.setRelayAccess(capability); };
  p.handoff = (kind) => use(issue(s.w, kind, kind === 'create' ? s.w.starts.current('purchase').expiresAt : undefined));
  p.rows = (kind) => indexedDB.committedRecords(LANES[kind]).map(({ kind: record }) => record);
  p.last = (kind) => indexedDB.committedRecords(LANES[kind]).at(-1);
  // The passive read of a saved hash, with the capability of this page.
  p.readback = (hash) => s.post(BINDING_PATH, { phase: 'readback', address, hash }, { capability: p.capability, headers: {} });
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
        headers: { 'content-type': 'application/json', [CREATE_JOURNAL_HEADER]: p.journalCapability }, body: canonicalWithPreserved({ token: 'purchase', lane: record.lane, ...body }, body.record?.signedTransaction?.content) });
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
    const proof = s.w.admission.preparePaymentGrant({ operationId: 'purchase' });
    approvePayment(s.w);
    const { payload } = s.w.db.prepare("SELECT payload FROM write_coordinates WHERE operation_id='purchase'").get();
    p.sending = JSON.parse(payload);
    use(issue(s.w, 'pay', undefined, proof));
    p.beforePayment?.(s);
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

test('a fee or nonce change during approval reaches no signed relay phase, leaves the lane unsigned, and the next try works once', limited, async (t) => {
  for (const kind of ['create', 'pay']) for (const [name, code, change, restore] of [
    ['fee', 'payload_mismatch', (p) => { p.fee = { networkFee: 2, rpcFee: 0, additionalFee: 0 }; }, (p) => { p.fee = null; }],
    ['nonce', 'stale_plan', (p) => { p.s.node.nonce += 1; }, (p) => { p.s.node.nonce -= 1; }],
  ]) {
    const p = await purchase(t);
    if (kind === 'pay') {
      assert.equal((await p.create()).success, true);
      await p.saveRecord();
    }
    const before = p.effects();
    p.onApprove = () => change(p);
    const refused = await (kind === 'create' ? p.create() : p.pay());
    assert.deepEqual([refused.success, refused.error?.code, refused.data?.state], [false, code, 'held'], `${kind} ${name}`);
    assert.deepEqual([p.names(), p.grant().lane_stage, p.rows(kind), p.effects()], [[], 'unsigned', [], before], `${kind} ${name}`);
    p.onApprove = null;
    restore(p);
    // Each lane is granted once, so the page goes on with the relay access it has.
    assert.throws(() => p.handoff(kind), { causeCode: 'signed_relay_recovery_unavailable' }, `${kind} ${name}`);
    const sent = await p.again();
    assert.equal(sent.success, true, `${kind} ${name}: ${JSON.stringify(sent)}`);
    assert.deepEqual([p.names(), p.grant().lane_stage], [PHASES, 'signed'], `${kind} ${name}`);
    assert.equal(p.s.node.confirms.length, kind === 'create' ? 1 : 2, `${kind} ${name}`);
    assert.equal(p.s.node.broadcasts.length, kind === 'create' ? 1 : 2, `${kind} ${name}`);
    assert.throws(() => p.handoff(kind), { causeCode: 'signed_relay_recovery_unavailable' }, `${kind} ${name}`);
  }
});

for (const kind of ['create', 'pay']) {
  // The node takes the transaction under test and answers its broadcast with `answer`.
  const answered = async (t, answer) => {
    const p = await purchase(t);
    p.s.node.answer = (tx) => ((tx.content.type === 'native') === (kind === 'pay') ? answer(tx) : undefined);
    const result = await p.send(kind), { hash, content } = p.requests.find(({ name }) => name === 'confirmTx').body.params[0].data;
    return { p, result, hash, nonce: content.nonce };
  };

  test(`${kind}: an answer that names the sent transaction is an acceptance`, limited, async (t) => {
    const { p, result, hash, nonce } = await answered(t, nodeTook);
    assert.deepEqual([result.success, result.data?.status, result.data?.hash, result.data?.nonce], [true, 'broadcast_accepted', hash, nonce], JSON.stringify(result));
    assert.equal(p.last(kind).kind, 'broadcast-acknowledged');
    assert.equal(p.record().stage, 'broadcast-accepted');
  });

  for (const [name, answer] of Object.entries(UNPROVEN)) test(`${kind}: ${name} leaves the outcome unknown until the chain shows the transaction`, limited, async (t) => {
    const { p, result, hash, nonce } = await answered(t, answer), sent = p.requests.length;
    assert.deepEqual([result.success, result.error?.code, result.data.state, result.data.hash, result.data.nonce], [false, 'outcome_unknown', 'unknown', hash, nonce]);
    assert.deepEqual(p.names(), PHASES);
    assert.equal(p.last(kind).kind, 'broadcast-unknown');
    assert.equal(p.record().stage, kind === 'create' ? 'broadcast-started' : 'broadcast-accepted');
    for (const reopened of [false, true]) {
      if (reopened) await p.reopen();
      for (const attempt of [p.again, () => p.resume(kind)]) {
        const held = await attempt();
        assert.deepEqual([held.success, held.data.hash, held.data.state], [false, hash, 'unknown']);
      }
    }
    // One signature, one confirmation and one broadcast, whoever asks again.
    assert.equal(p.requests.length, sent);
    assert.equal(p.rows(kind).filter((row) => row === 'signing-started').length, 1);
    for (const list of [p.s.node.confirms, p.s.node.broadcasts]) assert.equal(list.filter((tx) => tx.hash === hash).length, 1);
    if (kind === 'create') await p.saveRecord();
    const read = await p.readback(hash);
    assert.deepEqual([read.body.disposition, read.body.receipt?.hash], ['included', hash]);
    // An Agreement that the chain shows is paid for as usual.
    if (kind === 'create') assert.equal((await p.pay()).success, true);
    assert.equal(p.s.node.broadcasts.length, 2);
  });
}

for (const [text, answer, leased] of [
  ['is refused', async () => Response.json(DENIED, { status: 403 }), false],
  ['is lost after the server saved its lease', async (send) => { assert.equal((await send()).status, 200); throw new TypeError('fetch failed'); }, true],
]) test(`the page's wallet signs no payment whose signature answer ${text}`, limited, async (t) => {
  const p = await purchase(t);
  assert.equal((await p.create()).success, true);
  await p.saveRecord();
  const before = p.effects();
  p.at = (name, send) => (name === 'signature' ? answer(send) : undefined);
  assert.equal((await p.pay()).success, false);
  assert.deepEqual(p.names(), ['bind', 'signature'], 'no signed payment was sent anywhere');
  assert.equal(p.rows('pay').includes('signed'), false, p.rows('pay').join());
  assert.deepEqual([p.grant().lane_stage, p.grant().lease_hash !== null, p.grant().confirmed_hash], ['signed', leased, null]);
  assert.deepEqual(p.effects().slice(1), before.slice(1), 'the node got nothing more');
});

test('a payment without its saved Agreement record is refused and nothing is sent', limited, async (t) => {
  const { prepareRelayClose, copies, closeInput, endCancelled } = await import('./helpers/payment-close-world.mjs');
  let keyCalls = 0;
  class Recorded extends Demos {
    async connectWallet(...args) {
      await super.connectWallet(...args);
      const sign = this.crypto.sign.bind(this.crypto);
      this.crypto.sign = (...args) => {
        if (!this.authenticating) keyCalls++;
        return sign(...args);
      };
    }
    // RPC authentication also uses the primitive, but never signs a transaction.
    async signMessage(message, options) {
      this.authenticating = options?.raw === true;
      try { return await super.signMessage(message, options); } finally { this.authenticating = false; }
    }
  }
  const p = await purchase(t, Recorded);
  assert.equal((await p.create()).success, true);
  assert.equal(keyCalls, 1);
  keyCalls = 0;
  p.beforePayment = prepareRelayClose;
  const [calls, confirms, broadcasts] = p.effects();
  const answer = await p.pay();
  assert.equal(keyCalls, 0);
  assert.deepEqual(p.effects().slice(1), [confirms, broadcasts]);
  assert.equal(answer.data.lease, 'ended');
  // Close a snapshot so the same page and a reopened one still see the original refusal below.
  const parts = copies(t, p.s.w.db, p.s.clock)(), input = await closeInput(parts.db, 'purchase');
  assert.equal(parts.closePayment(input), 'closed');
  assert.equal(endCancelled(parts, input).status, 'cancelled');
  assert.deepEqual([answer.success, answer.error?.code, answer.data.state], [false, 'eb_lease_unknown', 'withheld']);
  assert.deepEqual(refusals(p.s), [{ phase: 'saveKey', cause: 'signed_relay_create_unreadable' }]);
  assert.deepEqual([p.names(), registered.calls.slice(calls), p.grant().confirmed_hash], [['bind', 'signature'], ['bind', 'signature'], null]);
  const requests = p.requests.length;
  for (const reopened of [false, true]) {
    if (reopened) await p.reopen();
    // The failed save withheld the signature. The recorded attempt still blocks another one.
    assert.equal((await p.again()).error.code, 'eb_lane_not_empty');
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
    const p = await purchase(t);
    let signal;
    const reached = new Promise(resolve => { signal = resolve; });
    p.at = async (phase, send) => {
      if (phase !== cut) return undefined;
      if (forwarded) assert.equal((await send()).status, 200);
      signal();
      if (forwarded === 'dropped') throw new TypeError('connection reset');
      return new Promise(() => {});
    };
    const sending = p.send(kind);
    await Promise.race([reached, sending]);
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

test('a confirmation or broadcast asked for twice after a lost answer is shown as unknown, read back and never signed or sent again', limited, async (t) => {
  for (const kind of ['create', 'pay']) for (const cut of ['confirmTx', 'broadcastTx']) for (const lost of [false, true]) {
    const name = `${kind} ${cut} ${lost}`, p = await purchase(t);
    let before, second;
    p.at = async (phase, send) => {
      if (phase !== cut) return undefined;
      // The server takes the request, its answer does not reach the page, and the request arrives once more.
      assert.equal((await send()).status, 200, name);
      before = p.effects();
      const { headers } = p.requests.at(-1);
      const again = await send(lost ? { headers: { ...headers, ...await p.headers(Number(headers.timestamp)), origin: PUBLIC_ORIGIN } } : {});
      second = [again.status, await again.clone().json()];
      if (lost) throw new TypeError('connection reset');
      return again;
    };
    const answer = await p.send(kind), { hash } = p.requests.find(({ name: phase }) => phase === 'confirmTx').body.params[0].data;
    assert.deepEqual([second, refusals(p.s).at(-1)], [[403, TAKEN], { phase: cut, cause: TAKEN.error }], name);
    // The page says that it may have been sent and never that nothing was, and offers no other try.
    assert.deepEqual([answer.success, answer.error.code, answer.data.state, answer.data.hash], [false, 'outcome_unknown', 'unknown', hash], name);
    assert.equal(answer.error.message, `The payment may have been sent as transaction ${hash}. It is not sent again; the purchase status shows whether it arrived.`);
    const last = p.last(kind);
    assert.deepEqual([last.kind, last.cause.code], [cut === 'confirmTx' ? 'confirm-unknown' : 'broadcast-unknown', lost ? 'bounded_network' : TAKEN.error], name);
    const [requests, rows] = [p.requests.length, p.rows(kind)];
    p.at = () => undefined;
    // The chain is asked for the saved hash, and shows it only when its broadcast went out.
    if (kind === 'create' && cut === 'broadcastTx') await p.saveRecord();
    if (cut === 'confirmTx') {
      // The unfinished send keeps the connection for its 30-second lease, and the read waits for that. A restart ends it.
      await p.s.restart();
      await p.reopen();
    }
    const read = await p.readback(hash);
    assert.deepEqual([read.body.disposition === 'included', read.body.receipt?.hash], cut === 'broadcastTx' ? [true, hash] : [false, undefined], name);
    for (const reopened of [false, true]) {
      if (reopened) await p.reopen();
      for (const attempt of [p.again, () => p.resume(kind)]) {
        const held = await attempt();
        assert.deepEqual([held.success, held.data.hash, held.data.state], [false, hash, 'unknown'], name);
      }
    }
    assert.deepEqual([p.requests.length, p.effects().slice(1), p.rows(kind)], [requests, before.slice(1), rows], name);
    assert.equal(rows.filter((row) => row === 'signing-started').length, 1);
  }
});
