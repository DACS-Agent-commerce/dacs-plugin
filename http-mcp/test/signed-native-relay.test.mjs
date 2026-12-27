// The signed phases of the native wallet relay: admission at the turn, the registered transport, and every refusal.
import './helpers/lift-purchase-hold.mjs';
import { transport, holdNext } from './helpers/signed-transport-calls.mjs';
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

// A test that sets `refuseSignedAdmission` makes the admission constructor refuse its inputs.
registerHooks({ load(url, context, next) {
  const loaded = next(url, context), refuse = "$& if (globalThis.refuseSignedAdmission) throw new TypeError('signed_relay_input_invalid');";
  return url.endsWith('/src/wallet/signed-relay-admission.mjs') ? { ...loaded, source: String(loaded.source).replace('stopped, clientNamespace, feeCeilingOs, now } = {}) {', refuse) } : loaded;
} });
const { sha256Hex } = await import('@kynesyslabs/dacs');
const express = (await import('express')).default;
const { createPortalRouter } = await import('../src/portal/routes.mjs');
const { createWalletRpcRouter } = await import('../src/portal/wallet-rpc.mjs');
const { startHarness } = await import('./helpers/harness.mjs');
const { BINDING_PATH, RPC_PATH, recordingLogger } = await import('./helpers/relay-world.mjs');
const { signedWorld, confirm, broadcast, fee, createFlow, finish, sendCreate, storeRecord, readCreate, payable, sendPayment } = await import('./helpers/signed-relay-world.mjs');
const { appWorld, enabledApp } = await import('./helpers/signed-app-world.mjs');

const denied = { status: 403, body: { error: 'relay_access_denied', message: 'relay access denied' } };
const taken = { status: 403, body: { error: 'signed_relay_already_forwarded', message: 'this request was already taken for this grant; read back, never resend' } };
const unknown = { status: 500, body: { result: 500, response: 'native transport held or outcome unknown; read back, never resend', require_reply: false, extra: null } };
const effects = s => [transport.calls.length, s.node.confirms.length, s.node.broadcasts.length];
const refusals = s => s.logger.lines.map(line => JSON.parse(line)).filter(line => line.event === 'native_wallet_signed_refused').map(line => line.fields);
const grantOf = (s, relay) => s.w.db.prepare('SELECT * FROM signed_relay_grants WHERE capability_hash=?').get(relay.capabilityHash);
const settle = () => new Promise(resolve => setTimeout(resolve, 100));
beforeEach(() => { transport.calls.length = 0; transport.gate = null; globalThis.refuseSignedAdmission = false; });

test('mounted native payment and claimed Agreement CREATE bind, sign, confirm, claim and broadcast once through the registered relay', async t => {
  const s = await signedWorld(t), create = await sendCreate(s);
  assert.deepEqual(transport.calls, ['bind', 'signature', 'confirmTx', 'broadcast', 'broadcastTx']);
  const p = await sendPayment(s, await payable(s, create));
  assert.deepEqual([s.node.confirms, s.node.broadcasts, transport.calls.length], [[create.tx, p.tx], [create.tx, p.tx], 10]);
  for (const f of [create, p]) {
    const grant = grantOf(s, f.relay);
    assert.deepEqual([grant.lane_stage, grant.confirmed_hash, grant.lease_hash, f.claimed.leaseId], ['signed', f.tx.hash, sha256Hex(f.leaseId), f.leaseId]);
  }
});

test('the signature answer is returned only after its lease is recorded', async t => {
  for (const refuse of [false, true]) {
    const s = await signedWorld(t), f = await createFlow(s), order = [], record = s.w.admission.recordLease;
    s.w.admission.recordLease = input => { record(refuse ? { ...input, leaseId: 'not a lease' } : input); order.push('lease'); };
    const bound = await f.steps.bind(), leased = await f.steps.signature(bound.body.binding); order.push('answer');
    if (!refuse) assert.deepEqual([leased.status, order, grantOf(s, f.relay).lease_hash], [200, ['lease', 'answer'], sha256Hex(leased.body.leaseId)]);
    else assert.deepEqual([leased, order, grantOf(s, f.relay).lease_hash, refusals(s)], [{ status: 500, body: { error: 'network_binding_unavailable', message: 'native transport binding failed or its outcome is unknown; nothing is retried' } },
      ['answer'], null, [{ phase: 'signature', cause: 'signed_relay_refused' }]]);
  }
});

// With no lease, then with no claim, the send is refused before the transport; one claim; a repeated claim refused; one broadcast.
async function claimOnce(s, f) {
  const bound = await f.steps.bind();
  let before = effects(s);
  assert.deepEqual([await f.steps.confirm(f.tx), effects(s)], [denied, before]);
  f.leaseId = (await f.steps.signature(bound.body.binding, f.transfer)).body.leaseId;
  const confirmed = await f.steps.confirm(f.tx); before = effects(s);
  assert.deepEqual([await f.steps.broadcast(confirmed.body), effects(s)], [denied, before]);
  // The installed relay refuses a broadcast with no claim on its own too.
  await assert.rejects(s.w.nativeTransport.rpc(broadcast(confirmed.body), s.header(), { currentAuthorization: () => true }), { code: 'native_confirmation_required' });
  assert.equal(s.node.broadcasts.length, before[2]);
  assert.equal((await f.steps.claim(f.leaseId, f.tx.hash)).status, 200); before = effects(s);
  assert.deepEqual([await f.steps.claim(f.leaseId, f.tx.hash), effects(s), refusals(s).at(-1)], [denied, before, { phase: 'broadcast', cause: 'signed_relay_refused' }]);
  assert.equal((await f.steps.broadcast(confirmed.body)).status, 200);
}

test('signed relay refuses missing leases, missing claims and repeated claims without a second send', async t => {
  const s = await signedWorld(t), create = await createFlow(s);
  await claimOnce(s, create);
  const p = await payable(s, create);
  await claimOnce(s, p); await s.restart(); await readCreate(s, create);
  const read = await p.steps.readback(p.tx.hash);
  assert.deepEqual([read.status, read.body.disposition, read.body.noResend], [200, 'included', true]);
  for (const f of [create, p]) {
    const before = effects(s), logged = refusals(s).length;
    assert.deepEqual([await f.steps.claim(f.leaseId, f.tx.hash), effects(s), refusals(s).length], [denied, before, logged + 1]);
  }
  assert.deepEqual([s.node.broadcasts, s.node.confirms.length], [[create.tx, p.tx], 2]);
});

test('signed relay refuses missing authentication, wrong wallet and missing origin before any wallet effect', async t => {
  const s = await signedWorld(t), create = await sendCreate(s), p = await sendPayment(s, await payable(s, create));
  const address = s.wallet.address, capability = p.relay.capability, admitted = [];
  for (const name of ['admitBinding', 'admitExecute']) {
    const admit = s.w.admission[name];
    s.w.admission[name] = input => { admitted.push(name); return admit(input); };
  }
  const forged = capability.slice(0, -1) + (capability.endsWith('A') ? 'B' : 'A'), before = effects(s);
  for (const [path, body] of [[BINDING_PATH, { phase: 'bind', address }], [BINDING_PATH, { phase: 'signature', address, binding: 'binding' }],
    [BINDING_PATH, { phase: 'broadcast', address, leaseId: p.leaseId, hash: p.tx.hash }], [RPC_PATH, confirm(p.tx)], [RPC_PATH, broadcast(p.confirmation)]]) {
    for (const options of [{ headers: {} }, { headers: { identity: s.header().identity } }, { headers: s.header('0x' + 'd4'.repeat(32)) }, { capability: forged }]) {
      assert.deepEqual(await s.post(path, body, { capability, ...options }), denied);
    }
    const seen = admitted.length;
    assert.deepEqual(await s.post(path, body, { capability, origin: null }), denied);
    assert.deepEqual(await s.post(path, body, { capability, origin: 'https://other.test' }), { status: 403, body: { error: 'wrong_origin' } });
    assert.equal(admitted.length, seen);
  }
  const read = await s.post(BINDING_PATH, { phase: 'readback', address, hash: p.tx.hash }, { capability, origin: null });
  assert.deepEqual([effects(s), read.status, read.body.disposition], [before, 200, 'included']);
});

// A claim of another well-formed hash is refused; then the process stops (a) after the claim reservation and before its forward,
// or (b) after the broadcast reached the node and before its answer. After a restart only passive readback works.
async function stopsAfterClaim(t, kind, cut) {
  const s = await signedWorld(t), f = kind === 'create' ? await createFlow(s) : await payable(s, await sendCreate(s));
  f.leaseId = await f.steps.lease(f.transfer);
  const confirmed = await f.steps.confirm(f.tx), before = effects(s);
  assert.deepEqual([await f.steps.claim(f.leaseId, 'c'.repeat(64)), effects(s), refusals(s).at(-1).phase], [denied, before, 'broadcast']);
  if (cut === 'a') {
    const held = holdNext();
    f.steps.claim(f.leaseId, f.tx.hash).catch(() => {}); await held.reached;
  } else {
    if (kind === 'create') storeRecord(s, f);
    assert.equal((await f.steps.claim(f.leaseId, f.tx.hash)).status, 200); s.node.mode = 'drop-broadcast';
    assert.equal((await f.steps.broadcast(confirmed.body)).status, 500);
  }
  const sent = [s.node.confirms.length, s.node.broadcasts.length];
  await s.restart(); s.node.mode = 'accept';
  if (cut === 'b' && kind === 'create') await readCreate(s, f);
  else {
    const read = await f.steps.readback(f.tx.hash);
    assert.deepEqual([read.status, read.body.error ?? read.body.disposition], cut === 'b' ? [200, 'included'] : kind === 'pay' ? [500, 'not_issued'] : [403, 'relay_access_denied'], `${kind} ${cut}`);
  }
  assert.deepEqual(await f.steps.claim(f.leaseId, f.tx.hash), denied);
  assert.notEqual((await f.steps.broadcast(confirmed.body)).status, 200);
  assert.deepEqual([s.node.confirms.length, s.node.broadcasts.length, refusals(s).at(-1)?.phase], [...sent, 'broadcastTx']);
}

test('signed relay refuses malformed bodies, malformed claims and server-only proofs before transport', async t => {
  const s = await signedWorld(t), f = await createFlow(s), address = s.wallet.address, capability = f.relay.capability;
  const leaseId = 'a'.repeat(32), hash = 'a'.repeat(64), claim = { phase: 'broadcast', address, leaseId, hash }, call = confirm(f.tx).params[0];
  for (const [path, body, status] of [[BINDING_PATH, { phase: 'bind', address, pad: 'x'.repeat(65536) }, 413], [BINDING_PATH, 'not json', 400],
    [BINDING_PATH, '[]', 403], [RPC_PATH, '[]', 403], [BINDING_PATH, { phase: 'sign', address }, 403], [BINDING_PATH, { phase: 'broadcast', address, leaseId }, 403],
    [BINDING_PATH, { ...claim, extra: 1 }, 403], ...[1, leaseId.toUpperCase(), leaseId.slice(1)].map(value => [BINDING_PATH, { ...claim, leaseId: value }, 403]),
    ...[1, hash.toUpperCase(), hash.slice(1)].map(value => [BINDING_PATH, { ...claim, hash: value }, 403]),
    [RPC_PATH, { method: 'execute', params: [call, call] }, 403], [RPC_PATH, { method: 'execute', params: [{ ...call, extra: 'other' }] }, 403],
    ...['failedNonceFence', 'consumedByHash'].map(proof => [BINDING_PATH, { phase: 'bind', address, [proof]: 'x' }, 400])]) {
    assert.equal((await s.post(path, body, { capability })).status, status, JSON.stringify(body).slice(0, 80));
  }
  assert.deepEqual([transport.calls, grantOf(s, f.relay).lane_stage], [[], 'unsigned']);
  for (const kind of ['create', 'pay']) for (const cut of ['a', 'b']) await stopsAfterClaim(t, kind, cut);
});

test('signed relay rechecks capability, linked wallet and approved request after the queue wait', async t => {
  for (const change of [w => w.relayAccess.revokeOperation('purchase'), w => w.db.exec('DELETE FROM wallets'),
    w => w.db.exec(`UPDATE agreement_create_deliveries SET request_hash='${'e'.repeat(64)}'`)]) {
    const s = await signedWorld(t), f = await createFlow(s), held = holdNext(), first = f.steps.bind();
    await held.reached;
    const waiting = f.steps.bind(); await settle(); change(s.w); held.open();
    assert.deepEqual([(await first).status, await waiting, transport.calls], [200, denied, ['bind']]);
    transport.calls.length = 0;
  }
});

test('signed relay sends nothing without the buyer\'s own sign-in, and a sign-in that ends after a send leaves the outcome unknown', async t => {
  const s = await signedWorld(t), create = await sendCreate(s), p = await payable(s, create), address = s.wallet.address, { capability } = p.relay, admitted = [];
  for (const name of ['admitBinding', 'admitExecute']) {
    const admit = s.w.admission[name];
    s.w.admission[name] = input => { admitted.push(name); return admit(input); };
  }
  const refused = async () => {
    const before = effects(s), grant = grantOf(s, p.relay);
    for (const account of ['acct-other', null]) {
      s.state.account = account;
      for (const [path, body] of [[BINDING_PATH, { phase: 'bind', address }], [BINDING_PATH, { phase: 'signature', address, binding: 'binding' }],
        [BINDING_PATH, { phase: 'broadcast', address, leaseId: create.leaseId, hash: p.tx.hash }], [RPC_PATH, confirm(p.tx)], [RPC_PATH, broadcast(create.confirmation)]]) {
        assert.deepEqual(await s.post(path, body, { capability }), denied);
      }
    }
    s.state.account = 'acct-relay';
    assert.deepEqual([effects(s), admitted, grantOf(s, p.relay)], [before, [], grant]);
  };
  await refused();
  // At the turn, and after a call that changed nothing at the node.
  transport.calls.length = 0;
  let held = holdNext();
  const first = p.steps.bind();
  await held.reached;
  s.state.account = 'acct-other';
  assert.deepEqual(await Promise.race([p.steps.bind(), new Promise(resolve => setTimeout(resolve, 5000, 'waits').unref())]), denied, 'a foreign request is refused before the queue');
  s.state.account = 'acct-relay';
  const waiting = p.steps.bind(); await settle(); s.state.account = 'acct-other'; held.open();
  const unbound = { status: 500, body: { error: 'network_binding_unavailable', message: 'native transport binding failed or its outcome is unknown; nothing is retried' } };
  assert.deepEqual([await first, await waiting, transport.calls], [unbound, denied, ['bind']]);
  s.state.account = 'acct-relay';
  // After the broadcast: the node has it, the answer says unknown, and no later call sends it again.
  p.leaseId = await p.steps.lease(p.transfer);
  const confirmed = await p.steps.confirm(p.tx);
  assert.equal((await p.steps.claim(p.leaseId, p.tx.hash)).status, 200);
  held = holdNext();
  const sent = p.steps.broadcast(confirmed.body);
  await held.reached; s.state.account = null; held.open();
  assert.deepEqual([await sent, s.node.broadcasts], [unknown, [create.tx, p.tx]]);
  s.state.account = 'acct-relay';
  assert.deepEqual([(await p.steps.broadcast(confirmed.body)).status, s.node.broadcasts.length], [403, 2]);
  assert.deepEqual([(await p.steps.readback(p.tx.hash)).body.disposition, s.node.confirms.length], ['included', 2]);
});

test('signed relay refuses replayed and re-encoded wallet authentication across a restart without resending', async t => {
  const s = await signedWorld(t), f = await createFlow(s), address = s.wallet.address, headers = s.header();
  const bound = await f.steps.bind({ headers }), sign = options => f.steps.signature(bound.body.binding, undefined, options);
  const replays = [{ headers }, { headers: { ...headers, signature: Buffer.from(headers.signature, 'hex').toString('base64url') } }];
  assert.equal(bound.status, 200);
  for (const options of [...replays, { headers: s.header(address, s.clock.now() - 180000) }, { headers: s.header(address, s.clock.now() + 180000) }]) {
    assert.deepEqual(await sign(options), denied);
  }
  assert.deepEqual([await f.steps.bind({ headers }), transport.calls], [denied, ['bind']]);
  assert.equal((await sign()).status, 200); await s.restart();
  for (const options of replays) assert.deepEqual([await sign(options), await f.steps.bind(options)], [denied, denied]);
  assert.deepEqual(transport.calls, ['bind', 'signature']);
});

test('signed relay refuses a transaction different from the retained payment or Agreement CREATE and a fee sum over the ceiling', async t => {
  const s = await signedWorld(t), create = await createFlow(s), artifact = create.content.data[1];
  create.leaseId = await create.steps.lease();
  assert.deepEqual(await create.steps.confirm(s.signTx({ ...create.content, data: ['storageProgram', { ...artifact, data: { ...artifact.data, jobId: 'other' } }] })), denied);
  await finish(create);
  // The CREATE was charged 3 DEM (fee, gas and storage), so a payment's own fees may be 14 DEM with its 1 DEM of gas.
  const p = await payable(s, create, { record: false, fees: fee('14000000000') });
  p.leaseId = await p.steps.lease(p.transfer);
  assert.deepEqual(await p.steps.confirm(p.tx), denied);
  storeRecord(s, create);
  const before = effects(s);
  for (const change of [{ to: '0x' + 'd4'.repeat(32) }, { amount: '1' }, { nonce: 3 }, { transaction_fee: fee('18000000001') }, { transaction_fee: fee('18000000000') },
    { transaction_fee: { ...fee('9000000000'), rpc_fee: '9000000000', additional_fee: '1' } }, { transaction_fee: fee('14000000001') }]) {
    assert.deepEqual(await p.steps.confirm(s.signTx({ ...p.content, ...change })), denied, JSON.stringify(change));
  }
  assert.deepEqual(effects(s), before);
  await finish(p);
  assert.deepEqual(s.node.broadcasts, [create.tx, p.tx]);
});

test('signed relay checks stop, binding and grant again at the final send barrier', async t => {
  const s = await signedWorld(t), f = await createFlow(s), checks = [], authorize = s.w.admission.currentAuthorization;
  s.w.admission.currentAuthorization = input => { const check = authorize(input); checks.push({ input, check }); return check; };
  f.leaseId = await f.steps.lease();
  const during = async change => { const held = holdNext(), pending = f.steps.confirm(f.tx); await held.reached; change(); held.open(); return pending; };
  assert.deepEqual(await during(() => { s.state.stopped = true; }), unknown); s.state.stopped = false;
  assert.deepEqual(await during(() => { s.state.verdict = { current: false, code: 'tp1_local_binding_changed' }; }), denied); s.state.verdict = null;
  assert.throws(() => authorize({ ...checks[0].input, nativeTransport: { ...s.w.nativeTransport } })(), { causeCode: 'signed_relay_refused' });
  assert.deepEqual([await during(() => s.w.relayAccess.revokeOperation('purchase')), s.node.confirms.length], [denied, 0]);
  for (const { check } of checks) assert.throws(check, { causeCode: 'signed_relay_refused' });
  await ownerClosesDuringSend(t);
});

// In the app, the node connection closes during the held send: the callback the send was given authorized it before and refuses now.
async function ownerClosesDuringSend(t) {
  const s = await appWorld(t), f = await createFlow(s), checks = [], authorize = s.w.admission.currentAuthorization;
  s.w.admission.currentAuthorization = input => { const check = authorize(input); checks.push(check); return check; };
  f.leaseId = await f.steps.lease();
  const held = holdNext(), pending = f.steps.confirm(f.tx); await held.reached;
  assert.deepEqual([checks.length, checks[0]()], [1, true]);
  s.w.owner.close(); held.open();
  assert.notEqual((await pending).status, 200);
  assert.throws(checks[0], { causeCode: 'signed_relay_refused' });
  // Nothing else changed: the capability is live, its grant holds the lane, and the node was sent nothing.
  assert.deepEqual([s.w.relayAccess.admit({ presented: f.relay.capability, wallet: null, phase: 'signature' }).live, grantOf(s, f.relay).lane_stage, s.node.confirms, s.node.broadcasts],
    [true, 'signed', [], []]);
}

test('a dropped answer after a confirmed send leaves the SDK journal as the only record and no second send follows', async t => {
  const s = await signedWorld(t), f = await createFlow(s);
  f.leaseId = await f.steps.lease(); s.node.mode = 'drop-confirm';
  assert.deepEqual(await f.steps.confirm(f.tx), unknown);
  s.node.mode = 'accept';
  const repeat = await f.steps.confirm(f.tx); await s.restart();
  assert.deepEqual([repeat, await f.steps.confirm(f.tx), s.node.confirms, s.node.broadcasts], [taken, denied, [f.tx], []]);
});

// One lane's flow of `kind` with its lease.
async function leased(t, kind) {
  const s = await signedWorld(t), f = kind === 'create' ? await createFlow(s) : await payable(s, await sendCreate(s));
  f.leaseId = await f.steps.lease(f.transfer);
  return { s, f };
}
// The answer and the logged cause of a repeat. A restart ends the live authority of a CREATE, which is refused before that check.
const repeated = (kind, phase, restart) => (kind === 'create' && restart ? [denied, { phase, cause: 'signed_relay_refused' }]
  : [taken, { phase, cause: 'signed_relay_already_forwarded' }]);
// Repeats `send` with new and with its own first authentication, before and after a restart: each is refused and nothing moves.
async function neverAgain(s, kind, phase, send, headers) {
  for (const restart of [false, true]) {
    if (restart) await s.restart();
    const [answer, logged] = repeated(kind, phase, restart || s.restarted);
    for (const options of [{}, { headers }, {}]) {
      const before = effects(s);
      assert.deepEqual([await send(options), effects(s), refusals(s).at(-1)], [answer, before, logged], `${kind} ${phase} ${restart}`);
    }
  }
  s.restarted = true;
}

test('each grant forwards one confirmation and one broadcast, however often they are asked for', async t => {
  for (const kind of ['create', 'pay']) {
    const early = await leased(t, kind), sent = early.s.node.confirms.length, headers = early.s.header();
    assert.equal((await early.f.steps.confirm(early.f.tx, { headers })).status, 200);
    await neverAgain(early.s, kind, 'confirmTx', options => early.f.steps.confirm(early.f.tx, options), headers);
    assert.deepEqual([early.s.node.confirms.length, early.s.node.broadcasts.length], [sent + 1, sent]);

    const { s, f } = await leased(t, kind), last = s.header();
    const confirmed = await f.steps.confirm(f.tx);
    assert.deepEqual(await f.steps.confirm(f.tx), taken);
    assert.equal((await f.steps.claim(f.leaseId, f.tx.hash)).status, 200, 'a refused repeat takes nothing from the first one');
    assert.equal((await f.steps.broadcast(confirmed.body, { headers: last })).status, 200);
    await neverAgain(s, kind, 'broadcastTx', options => f.steps.broadcast(confirmed.body, options), last);
    await neverAgain(s, kind, 'confirmTx', options => f.steps.confirm(f.tx, options), last);
    assert.deepEqual([s.node.confirms.length, s.node.broadcasts.length], [sent + 1, sent + 1]);
  }
});

test('a confirmation or broadcast whose answer was lost is never forwarded again', async t => {
  for (const kind of ['create', 'pay']) {
    const { s, f } = await leased(t, kind), sent = s.node.confirms.length, headers = s.header();
    s.node.mode = 'drop-confirm';
    assert.deepEqual(await f.steps.confirm(f.tx, { headers }), unknown);
    s.node.mode = 'accept';
    await neverAgain(s, kind, 'confirmTx', options => f.steps.confirm(f.tx, options), headers);
    assert.deepEqual([s.node.confirms.length, s.node.broadcasts.length], [sent + 1, sent]);

    const late = await leased(t, kind), last = late.s.header();
    const confirmed = await late.f.steps.confirm(late.f.tx);
    assert.equal((await late.f.steps.claim(late.f.leaseId, late.f.tx.hash)).status, 200);
    late.s.node.mode = 'drop-broadcast';
    assert.deepEqual(await late.f.steps.broadcast(confirmed.body, { headers: last }), unknown);
    late.s.node.mode = 'accept';
    await neverAgain(late.s, kind, 'broadcastTx', options => late.f.steps.broadcast(confirmed.body, options), last);
    assert.deepEqual([late.s.node.confirms.length, late.s.node.broadcasts.length], [sent + 1, sent + 1]);
  }
});

test('a confirmation stopped before the node was asked leaves its grant usable until the process ends', async t => {
  for (const kind of ['create', 'pay']) for (const restart of [false, true]) {
    const { s, f } = await leased(t, kind), sent = s.node.confirms.length, held = holdNext(), pending = f.steps.confirm(f.tx);
    await held.reached; s.state.stopped = true; held.open();
    assert.deepEqual([await pending, s.node.confirms.length], [unknown, sent]);
    s.state.stopped = false;
    if (restart) {
      await s.restart();
      const before = effects(s), [answer, logged] = repeated(kind, 'confirmTx', true);
      assert.deepEqual([await f.steps.confirm(f.tx), effects(s), refusals(s).at(-1)], [answer, before, logged]);
      assert.deepEqual([s.node.confirms.length, s.node.broadcasts.length], [sent, sent]);
    } else {
      await finish(f);
      assert.deepEqual([await f.steps.confirm(f.tx), s.node.confirms.length, s.node.broadcasts.length], [taken, sent + 1, sent + 1]);
    }
  }
});

const writesStopped = { status: 409, body: { error: 'writes_stopped', message: 'writes are stopped while the stop file is present; readback stays available' } };
// Meets the stop with `send` in each place: at the door, at the last step before the node with the request already admitted, and at the
// queue turn behind that request. Returns the answer of the admitted one.
async function stopsAt(s, send, label) {
  const admitted = () => s.w.db.prepare('SELECT count(*) AS n FROM signed_relay_auth').get().n;
  const before = [admitted(), ...effects(s)];
  s.state.stopped = true;
  assert.deepEqual([await send(), admitted(), ...effects(s)], [writesStopped, ...before], `${label} at the door`);
  s.state.stopped = false;
  const held = holdNext(), first = send(); await held.reached;
  const asked = s.state.asked, waiting = send();
  for (let i = 0; i < 50 && s.state.asked === asked; i += 1) await settle();
  assert.equal(s.state.asked, asked + 1, `${label}: the stop is asked once before the queue`);
  s.state.stopped = true; held.open();
  const last = await first;
  assert.deepEqual([await waiting, admitted(), ...effects(s)], [writesStopped, before[0] + 1, before[1] + 1, before[2], before[3]], `${label} at its turn`);
  s.state.stopped = false;
  return last;
}

test('the relay answers writes_stopped only when it admitted nothing, and a stop at the last step before the node answers that the outcome is unknown', async t => {
  for (const kind of ['create', 'pay']) {
    const s = await signedWorld(t), f = kind === 'create' ? await createFlow(s) : await payable(s, await sendCreate(s)), sent = s.node.confirms.length;
    // An admitted binding is no send, so it keeps its answer.
    assert.equal((await stopsAt(s, () => f.steps.bind(), `${kind} bind`)).status, 200);
    f.leaseId = await f.steps.lease(f.transfer);
    assert.deepEqual(await stopsAt(s, () => f.steps.confirm(f.tx), `${kind} confirm`), unknown);
    const confirmed = await f.steps.confirm(f.tx);
    assert.equal(confirmed.status, 200);
    assert.equal((await f.steps.claim(f.leaseId, f.tx.hash)).status, 200);
    assert.deepEqual(await stopsAt(s, () => f.steps.broadcast(confirmed.body), `${kind} broadcast`), unknown);
    assert.deepEqual([await f.steps.broadcast(confirmed.body), s.node.confirms.length, s.node.broadcasts.length], [taken, sent + 1, sent]);
  }
});

test('a stop that appears before the body is read refuses the confirmation at its turn with nothing admitted', async t => {
  for (const kind of ['create', 'pay']) {
    const { s, f } = await leased(t, kind), admitted = () => s.w.db.prepare('SELECT count(*) AS n FROM signed_relay_auth').get().n;
    const before = [admitted(), ...effects(s)], asked = s.state.asked;
    // The first read of the account comes after the stop was asked and before the body is read.
    Object.defineProperty(s.state, 'account', { get() { s.state.stopped = true; return 'acct-relay'; } });
    assert.deepEqual([await f.steps.confirm(f.tx), admitted(), ...effects(s)], [writesStopped, ...before], kind);
    assert.equal(s.state.asked, asked + 2, `${kind}: the stop is asked before the body is read and at the turn`);
  }
});

test('signed relay persists only credential hashes and logs no credential or signed body', async t => {
  const s = await signedWorld(t), create = await sendCreate(s), refused = await create.steps.claim(create.leaseId, create.tx.hash);
  const dump = s.w.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(({ name }) => JSON.stringify(s.w.db.prepare(`SELECT * FROM "${name}"`).all(),
    (_key, value) => (value instanceof Uint8Array ? Buffer.from(value).toString('latin1') : value))).join('\n');
  const logs = s.logger.lines.join('\n') + JSON.stringify(refused.body);
  assert.ok(s.state.headers.length >= 5 && logs.includes('native_wallet_signed_refused') && !logs.includes(create.tx.signature.data));
  for (const secret of [create.relay.capability, create.leaseId, ...s.state.headers.map(headers => headers.signature)]) assert.ok(!dump.includes(secret) && !logs.includes(secret));
});

test('a queued signed request sends nothing after the app closes', async t => {
  const s = await appWorld(t), f = await createFlow(s);
  f.leaseId = await f.steps.lease();
  const held = holdNext(), first = f.steps.confirm(f.tx);
  await held.reached;
  const queued = f.steps.confirm(f.tx); await settle(); await s.close(); held.open();
  assert.deepEqual([(await first).status, await queued, s.node.confirms, s.node.broadcasts], [409, unknown, [], []]);
});

// Every signed phase answers 403 with no binding code and reaches no node.
async function signedRefused(world) {
  const before = world.node.reads.length, address = '0x' + 'b1'.repeat(32);
  for (const [path, body] of [...['bind', 'signature', 'broadcast'].map(phase => [BINDING_PATH, { phase, address, leaseId: 'a'.repeat(32), hash: 'a'.repeat(64) }]),
    ...['confirmTx', 'broadcastTx'].map(extra => [RPC_PATH, { method: 'execute', params: [{ extra, data: {} }] }])]) assert.deepEqual(await world.post(path, body), denied);
  assert.equal(world.node.reads.length, before);
}

test('purchases off keeps the Base routes and mounts no native relay', async t => {
  const h = await startHarness({ env: {}, fetchImpl: async () => { throw new Error('unexpected upstream read'); } });
  t.after(() => h.close());
  assert.equal(h.config.sdkPurchases, 'off');
  for (const path of [RPC_PATH, BINDING_PATH]) for (const method of ['GET', 'POST']) for (const headers of [{}, { origin: h.config.publicOrigin, 'x-dacs-relay-access': 'A'.repeat(43) }]) {
    const response = await fetch(h.origin + path, { method, headers });
    assert.deepEqual([response.status, (await response.json()).error], [404, 'not_found']);
  }
  const server = express().use(createWalletRpcRouter({ config: h.config, logger: recordingLogger(), nativeTransport: null, nativeTransportFor: null,
    signedAdmission: null, signedTransport: null })).listen(0, '127.0.0.1');
  t.after(() => new Promise(resolve => server.close(resolve)));
  await new Promise(resolve => server.once('listening', resolve));
  assert.equal((await fetch(`http://127.0.0.1:${server.address().port}${BINDING_PATH}`, { method: 'POST' })).status, 404);
});

test('signed phases keep the Base 403 where the native router is mounted without signed admission', async t => {
  const world = await enabledApp(t, { relay: 'reject' });
  assert.deepEqual([world.sdk.tp1Relay, world.portal.signedAdmission, world.portal.signedTransport, world.agreementCreate.signedAdmission], [null, null, null, null]);
  await signedRefused(world);
  // A live capability with its grant gets the same answer from a router built without the signed options.
  const s = await signedWorld(t, { signed: false }), { relay, steps, tx } = await createFlow(s);
  for (const send of [steps.bind, () => steps.signature('binding'), () => steps.claim('a'.repeat(32), tx.hash), () => steps.confirm(tx), () => steps.broadcast({ result: 200 })]) assert.deepEqual(await send(), denied);
  assert.deepEqual([transport.calls, s.node.calls, grantOf(s, relay).lane_stage], [[], [], 'unsigned']);
});

test('passive reads and signed writes share one native route and no second native router mounts', async t => {
  const world = await enabledApp(t), routes = [];
  const walk = stack => stack.forEach(layer => (layer.route ? routes.push(...Object.keys(layer.route.methods).map(method => `${method} ${layer.route.path}`)) : walk(layer.handle?.stack ?? [])));
  walk(world.app.app.router.stack);
  assert.deepEqual([`post ${RPC_PATH}`, `post ${BINDING_PATH}`, `get ${RPC_PATH}`].map(name => routes.filter(route => route === name).length), [1, 1, 1]);
  assert.ok(world.portal.signedAdmission && world.portal.signedTransport);
  // The one route serves both: each signed phase on the registered transport, and a readback on the passive resolver alone.
  const s = await appWorld(t), p = await sendPayment(s, await payable(s, await sendCreate(s))), signed = effects(s);
  assert.deepEqual([signed, s.passive], [[10, 2, 2], []]);
  const read = await p.steps.readback(p.tx.hash);
  assert.deepEqual([read.status, read.body.disposition, read.body.receipt?.hash, s.passive, effects(s)], [200, 'included', p.tx.hash, ['readback'], signed]);
});

test('a router given only one of signed admission and the registered transport refuses to build', async t => {
  const { portal, sdk, agreementCreate } = await enabledApp(t);
  assert.ok(Object.isFrozen(portal) && portal.signedAdmission && portal.signedTransport);
  assert.deepEqual([portal.tp1Relay, portal.signedTransport, portal.signedAdmission], [sdk.tp1Relay, sdk.tp1Relay.nativeTransport, agreementCreate.signedAdmission]);
  for (const one of [{ signedAdmission: null }, { signedTransport: null }]) {
    assert.throws(() => createPortalRouter({ ...portal, ...one }), TypeError);
    assert.throws(() => createWalletRpcRouter({ config: portal.config, nativeTransportFor: portal.nativeTransportFor, relayAccess: portal.relayAccess,
      nativeProfile: portal.nativeProfile, signedAdmission: portal.signedAdmission, signedTransport: portal.signedTransport, ...one }), TypeError);
  }
});

test('a refused signed phase never carries a binding code in its public body', async t => {
  for (const relay of ['reject', 'refused admission']) {
    globalThis.refuseSignedAdmission = relay !== 'reject';
    const world = await enabledApp(t, { relay });
    await signedRefused(world);
    assert.equal(world.portal.signedAdmission, null);
  }
  globalThis.refuseSignedAdmission = false;
  const s = await signedWorld(t), f = await createFlow(s);
  f.leaseId = await f.steps.lease(); s.state.verdict = { current: false, code: 'tp1_local_binding_changed' };
  const dropped = await signedWorld(t), d = await createFlow(dropped);
  dropped.w.owner.close();
  // The installed relay refuses a closed connection itself, with its held answer and no binding code.
  const unbound = { status: 409, body: { error: 'profile_not_admitted', message: 'Purchase actions are held: no coordinated Standard release and authenticated session/participant profile tuple is admitted.' } };
  assert.deepEqual([await f.steps.confirm(f.tx), await d.steps.bind(), s.node.confirms.length, dropped.node.calls.length], [denied, unbound, 0, 0]);
});

test('a missing or malformed relay reference gives no signed admission and logs only its code', async t => {
  const world = await enabledApp(t), { tp1Relay } = world.sdk;
  globalThis.refuseSignedAdmission = true;
  for (const input of [null, { ...tp1Relay }, Object.freeze({ ...tp1Relay, currentBinding: true }), tp1Relay]) {
    world.logger.lines.length = 0;
    assert.equal(world.sdk.createSignedAdmission({ tp1Relay: input }), null);
    assert.deepEqual(world.logger.lines.map(line => JSON.parse(line)), [{ level: 'warn', event: 'signed_relay_admission_unavailable', fields: { code: 'signed_relay_input_invalid' } }]);
  }
  const refused = await enabledApp(t);
  assert.ok(refused.sdk.tp1Relay && refused.portal.signedAdmission === null && refused.portal.signedTransport === null);
  await signedRefused(refused);
});
