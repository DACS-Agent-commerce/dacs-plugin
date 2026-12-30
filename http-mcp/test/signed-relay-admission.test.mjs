import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalize } from '@kynesyslabs/dacs';
import * as clientNamespace from '@kynesyslabs/dacs-client';
import { AGREEMENT_CREATE_JOURNAL_MAX_BYTES as maximum, AGREEMENT_CREATE_JOURNAL_WRAPPER_BYTES as wrapper,
  AGREEMENT_CREATE_RELAY_RPC_MAX_BYTES as createRpcLimit } from '../public/portal/agreement-create-limits.mjs';
import { createSdkWalletSession } from '../public/portal/embedded-wallet/sdk-provider.mjs';
import { createAgreementCreateDelivery, CREATE_JOURNAL_HEADER } from '../src/portal/agreement-create-delivery.mjs';
import { createStartIntents } from '../src/portal/start-intent.mjs';
import { createStopFileCheckSync } from '../src/stop-file.mjs';
import { createRecoveryRows } from '../src/sdk/purchase-recovery.mjs';
import { transaction } from '../src/store/database.mjs';
import { RelayAccessError, RELAY_PHASES } from '../src/wallet/relay-access.mjs';
import { AUTH_RETENTION_MS } from '../src/wallet/relay-record.mjs';
import { createSignedLaneReader, createSignedRelayAdmission, journalFits, PAYMENT_REPORT_MARGIN_MS } from '../src/wallet/signed-relay-admission.mjs';
import * as checks from '../src/wallet/signed-relay-request.mjs';
import { deliveryWorld } from './helpers/create-delivery-world.mjs';
import { mountEvidence } from './helpers/create-evidence-world.mjs';
import { startHarness } from './helpers/harness.mjs';
import { installLoopbackOnlyGuard } from './helpers/embedded-wallet-flow-fixtures.mjs';
import { startAnchorFixture, anchorRequest, memoryAnchorJournal, digest } from './helpers/dacs-storage-anchor-wallet-fixture.mjs';
import { OTHER_WALLET, TX_HASH, START, seedPurchase } from './helpers/relay-world.mjs';
import { emptyJournalOf } from './helpers/empty-journal.mjs';

installLoopbackOnlyGuard();
globalThis.window ??= globalThis;
globalThis.document ??= { baseURI: 'http://127.0.0.1/portal/assets/embedded-wallet/', currentScript: null };
globalThis.location ??= new URL(globalThis.document.baseURI + 'index.html');
const { Demos, Identities, validateMnemonic } = await import('../public/portal/embedded-wallet/demos-runtime.mjs');
const operationId = 'purchase', feeCeilingOs = clientNamespace.PAID_WRITE_FEE_CEILING_OS;
const iso = ms => new Date(ms).toISOString();
const lease = () => randomBytes(16).toString('hex');
const rehash = tx => ({ ...tx, hash: digest(JSON.stringify(tx.content)) });
const signedDigest = ({ identity, timestamp }) => digest(identity + '\n' + timestamp);
const payee = OTHER_WALLET, amountOs = '25000000000';
const transfer = { nonce: 3, to: payee, amountOs, payloadDigest: TX_HASH };
const fees = (network_fee, rpc_fee = 0, additional_fee = 0) => ({ network_fee, rpc_fee, additional_fee, rpc_address: null });
const confirm = tx => ({ method: 'execute', params: [{ extra: 'confirmTx', data: tx }] });
const broadcast = tx => ({ method: 'execute', params: [{ extra: 'broadcastTx', data: { response: { data: { valid: true, transaction: tx } } } }] });

function denies(work, reason = 'refused') {
  assert.throws(work, error => {
    assert.ok(error instanceof RelayAccessError, error.stack);
    assert.equal(error.code, 'relay_access_denied');
    assert.equal(error.httpStatus, 403);
    assert.equal(error.message, 'relay access denied');
    assert.ok(Object.hasOwn(error, 'causeCode'));
    assert.equal(error.causeCode, 'signed_relay_' + reason);
    assert.ok(!('cause' in error));
    return true;
  });
}
function directory(t) {
  const path = mkdtempSync(join(tmpdir(), 'admit-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}
function setup(t, options = {}) {
  const w = deliveryWorld(options);
  t.after(w.close);
  const { db, accounts, delivery, relayAccess, clock, wallet } = w;
  const signedLane = createSignedLaneReader({ db, now: clock.now }), registeredNativeTransport = { forwards: 0 };
  const ports = { db, relayAccess, accounts, delivery, signedLane, registeredNativeTransport, journalOf: emptyJournalOf, currentBinding: () => w.binding(),
    stopped: () => w.stop(), clientNamespace, feeCeilingOs, now: clock.now };
  const one = (sql, ...args) => db.prepare(sql).get(...args);
  const run = (sql, ...args) => db.prepare(sql).run(...args);
  const mint = expiresAt => relayAccess.mint({ operationId, phases: RELAY_PHASES, expiresAt });
  const access = relay => relayAccess.admit({ presented: relay.capability, wallet: wallet.address, phase: 'bind' });
  const grant = a => one('SELECT * FROM signed_relay_grants WHERE capability_hash=?', a.capabilityHash);
  const auth = a => db.prepare('SELECT * FROM signed_relay_auth WHERE capability_hash=?').all(a.capabilityHash);
  const row = () => one('SELECT * FROM agreement_create_deliveries WHERE operation_id=?', operationId);
  let tick = 0;
  function header() {
    const identity = 'ed25519:' + wallet.address, timestamp = String(clock.now() + ++tick);
    return { identity, timestamp, signature: wallet.signHex(digest(identity + ':' + timestamp)) };
  }
  return Object.assign(w, { ports, signedLane, one, run, mint, access, grant, auth, row, header, path: options.path,
    binding: () => ({ current: true, binding: {} }), stop: () => false, api: createSignedRelayAdmission(ports) });
}
function restart(t, w) {
  w.close();
  return setup(t, { path: w.path, wallet: w.wallet, clock: w.clock, seed: false });
}
function payment(w, fee = fees(1)) {
  const from = w.wallet.address;
  const content = { type: 'native', from, to: payee, amount: amountOs, nonce: 3, timestamp: START,
    data: ['native', { nativeOperation: 'send', args: [payee, amountOs] }], transaction_fee: fees(0) };
  const tx = { content, signature: null, hash: '', status: '', blockNumber: null };
  const payload = JSON.stringify(tx);
  const edit = (operation, account, amount, type = 'balance') => ({ type, operation, account, amount, txhash: '', isRollback: false });
  content.from_ed25519_address = from;
  content.reference_block = 41;
  content.gcr_edits = [edit('remove', from, amountOs), edit('add', payee, amountOs), edit('remove', from, 1), edit('add', from, 1, 'nonce')];
  content.transaction_fee = fee;
  tx.signature = { type: 'ed25519', data: 'fixture' };
  return { payload, tx: rehash(tx) };
}
function approve(w) {
  const { payload } = payment(w), address = w.wallet.address;
  const state = { protocol: { ...w.load().state?.protocol, sessionCommandCapability: { expiresAt: START + 3_600_000 } } };
  w.run("UPDATE operations SET status='payment_handoff', terms=?, state=? WHERE id='purchase'",
    canonicalize({ ...w.load().terms, seller: { payee }, price: { amountOs } }), JSON.stringify(state));
  w.run("INSERT INTO challenges VALUES ('challenge','nonce','approve',null,'{}','approval',?,?,null,null)", iso(START), iso(START + 600000));
  w.run("INSERT INTO approvals VALUES ('approval','purchase','challenge',?,'terms','fixture',?)", address, iso(START));
  w.run(`INSERT INTO write_coordinates (operation_id,kind,network,from_address,nonce_fence,expected_nonce,target,amount_os,payload,payload_hash,saved_at)
    VALUES ('purchase','dem-transfer','testnet',?,2,3,?,?,?,?,?)`, address, payee, amountOs, payload, digest(canonicalize(JSON.parse(payload))), iso(START));
  w.ops.record('purchase', 'payment_handoff', { nonceFence: 2, expectedNonce: 3, payloadHash: digest(canonicalize(JSON.parse(payload))) });
}

function issue(w, kind = 'pay', expiresAt, proof) {
  return transaction(w.db, () => {
    const relay = w.mint(expiresAt);
    if (kind === 'pay') w.api.grantPayment({ operationId, relay, proof: proof ?? w.api.preparePaymentGrant({ operationId }) });
    else w.api.grantCreate({ operationId, relay, issuer: 'claim' });
    return relay;
  });
}
async function startDelivery(w, value = w.request) {
  await w.send({ ...value, kind: w.request.kind, profile: w.request.profile });
  const start = w.start();
  assert.ok(w.delivery.bindStart({ operationId, start }));
  return mintRelay => w.delivery.claim({ operationId, start, consume() {}, mintRelay });
}
function lane(w, relay, kind = 'pay') {
  const access = w.access(relay), address = w.wallet.address, leaseId = lease();
  const bind = { phase: 'bind', address };
  const signature = { phase: 'signature', address, binding: {}, ...kind === 'pay' && { transfer } };
  const claim = hash => ({ phase: 'broadcast', address, leaseId, hash });
  const record = () => w.api.recordLease({ access, leaseId });
  const transport = w.ports.registeredNativeTransport;
  function send(body, headers = w.header(), rawBody = JSON.stringify(body)) {
    const admit = body.method ? w.api.admitExecute : w.api.admitBinding;
    const result = admit({ access, body, rawBody, headers });
    transport.forwards++;
    assert.deepEqual(result, { wallet: address, kind, phase: body.phase ?? body.params[0].extra, requestHash: digest(rawBody) });
    return result;
  }
  const state = () => [w.auth(access), w.grant(access), transport.forwards];
  function refuse(body, reason, headers, raw) {
    const before = state();
    denies(() => send(body, headers, raw), reason);
    assert.deepEqual(state(), before);
  }
  const callback = ({ requestHash }, nativeTransport = transport) => w.api.currentAuthorization({ access, requestHash, nativeTransport });
  const ready = () => { send(bind); send(signature); record(); };
  return { w, relay, access, bind, signature, claim, leaseId, record, send, refuse, callback, ready, grant: () => w.grant(access), auth: () => w.auth(access) };
}

// Keep the connected wallet only for signing the same RPC headers as the browser.
async function accepted(t, postFork = true, padding = 0) {
  const chain = await startAnchorFixture({ postFork });
  let harness, signer;
  t.after(() => harness ? harness.close() : chain.close());
  harness = await startHarness({ chain, env: { DACS_CHAIN_NETWORK: 'testnet', DACS_EMBEDDED_WALLET_WRITES: 'simulated-loopback' } });
  const journal = memoryAnchorJournal();
  const session = createSdkWalletSession({
    DemosCtor: class extends Demos { constructor() { super(); signer = this; } }, IdentitiesCtor: Identities, validateMnemonic,
    anchorJournal: journal, approve: async () => true,
    transactionTransport: { profile: 'simulated-loopback', network: 'testnet', rpcUrl: harness.origin + '/portal/api/wallet-rpc' },
  });
  const signatures = new Map();
  t.after(() => { session.lock(); signer = null; signatures.clear(); });
  const { address } = await session.create();
  const artifact = { artifactType: 'Agreement', jobId: 'job-purchase', body: 'a'.repeat(padding) };
  const request = JSON.parse(canonicalize(anchorRequest(address, 'testnet', { artifact })));
  const answer = await session.request({ method: 'sendTransaction', params: [request] });
  assert.equal(answer.success, true, answer.error?.message);
  const [tx] = chain.record.accepted, entries = journal.snapshot();
  assert.equal(entries.length, 1);
  const [[key, record]] = entries;
  assert.equal(key, record.lane);
  assert.equal(record.hash, tx.hash);
  assert.deepEqual(record.signedTransaction, tx);
  for (let i = 1; i <= 40; i++) {
    const message = digest('ed25519:' + address + ':' + (START + i));
    signatures.set(message, (await signer.signMessage(message, { algorithm: 'ed25519', raw: true })).data);
  }
  return { wallet: { address, signHex: message => signatures.get(message) }, request, tx, record };
}
async function creation(t, fixture, { path, request = fixture.request, tx = fixture.tx } = {}) {
  const w = setup(t, { wallet: fixture.wallet, path });
  const take = await startDelivery(w, request);
  const { relayAccess, journalCapability } = take(() => issue(w, 'create'));
  const c = lane(w, relayAccess, 'create');
  const record = { ...fixture.record, signedTransaction: tx, hash: tx.hash };
  function append(value = record) {
    const { stage, hash, nonce, lane } = value;
    w.delivery.appendEvent({ deliveryId: w.row().delivery_id, kind: 'browser-stage', body: { stage, hash, nonce, lane, record: value } });
  }
  return { ...c, tx, record, append, journalCapability };
}
async function purchase(t, fixture, options = {}) {
  const c = await creation(t, fixture, options), { w } = c;
  c.ready();
  c.send(confirm(c.tx));
  assert.equal(c.grant().confirmed_canonical_hash, digest(canonicalize(c.tx)));
  if (!options.empty) c.append();
  const proof = w.api.preparePaymentGrant({ operationId });
  approve(w);
  const first = options.secondFirst && w.mint();
  const p = lane(w, issue(w, 'pay', undefined, proof));
  const other = options.second && (first || w.mint()), queued = other && lane(w, other);
  if (queued) withPeer(w, other, 'pay', () => {
    p.refuse(p.bind);
    queued.refuse(queued.bind);
  });
  p.ready();
  return { ...p, c, queued, other, ...payment(w, options.fee) };
}
// A second grant makes the whole lane unknown. Keep it only for the competing access checks.
function withPeer(w, relay, kind, work) {
  rollback(w, () => {
    const kept = 'operation_id, account_id, wallet, kind, approved_hash, issuer, expires_at';
    assert.equal(w.run(`INSERT INTO signed_relay_grants (capability_hash, ${kept})
      SELECT ?, ${kept} FROM signed_relay_grants WHERE operation_id=? AND kind=?`, relay.capabilityHash, operationId, kind).changes, 1);
    assert.equal(w.signedLane({ operationId, kind }), 'unknown');
    work(lane(w, relay, kind));
  });
}
function revised(tx, patch) {
  return rehash({ ...tx, content: { ...tx.content, ...patch } });
}
function rollback(w, work) {
  const undo = Error('discard the test change');
  assert.throws(() => transaction(w.db, () => { work(); throw undo; }), error => error === undo);
}
// Drops the store's own guards on a signed payment, so that a check is seen to refuse a changed row by itself. Only inside rollback().
function unguard(w) {
  for (const name of ['signed_payment_fixed', 'native_payment_cancel_proven', 'native_payment_record']) w.db.exec('DROP TRIGGER ' + name);
}

test('the lane reader and payment grant share one durable signed predicate', t => {
  const w = setup(t, { path: join(directory(t), 'state') }), query = { operationId, kind: 'pay' };
  const { signedLane, db } = w;
  assert.equal(signedLane(query), 'unsigned');
  assert.throws(() => signedLane({ ...query, operationId: 1 }));
  assert.throws(() => signedLane({ ...query, kind: 'other' }));
  const proof = w.api.preparePaymentGrant({ operationId });
  approve(w);
  const relay = w.mint();
  for (const sql of ["UPDATE operations SET status='approved'", "UPDATE operations SET handoff_expires_at='invalid'",
    "UPDATE operations SET handoff_expires_at='" + iso(START) + "'", 'DELETE FROM write_coordinates',
    "UPDATE write_coordinates SET kind='other'", "UPDATE write_coordinates SET payload_hash='other'",
    "UPDATE write_coordinates SET payload='{}'", "UPDATE write_coordinates SET from_address='other'",
    "UPDATE write_coordinates SET target='other'", "UPDATE write_coordinates SET amount_os='1'",
    'DELETE FROM approvals', "UPDATE approvals SET terms_hash='other'", "UPDATE approvals SET signer_address='other'",
    'DELETE FROM wallets', "INSERT INTO accounts SELECT 'other',auth_issuer,'other',null,created_at FROM accounts LIMIT 1; UPDATE wallets SET account_id='other'"]) {
    rollback(w, () => {
      db.exec(sql);
      const incomplete = /write_coordinates|approvals/.test(sql);
      assert.equal(signedLane(query), incomplete ? 'unknown' : 'unsigned', sql);
      denies(() => w.api.grantPayment({ operationId, relay, proof }), incomplete ? 'recovery_unavailable' : sql.includes('handoff_expires_at') ? 'payment_window_ended' : 'refused');
      assert.equal(w.grant(relay), undefined);
    });
  }
  const p = lane(w, issue(w, 'pay', START + 10, proof));
  assert.equal(signedLane(query), 'unsigned');
  p.send(p.bind);
  assert.equal(signedLane(query), 'signed');
  w.clock.at += 10;
  denies(() => issue(w), 'recovery_unavailable');
  w.relayAccess.revokeOperation(operationId);
  denies(() => issue(w), 'recovery_unavailable');
  const next = restart(t, w);
  assert.throws(() => signedLane(query));
  assert.equal(next.signedLane(query), 'signed');
  denies(() => issue(next), 'recovery_unavailable');
});

function noGrant(w) {
  for (const table of ['signed_relay_grants', 'relay_capabilities']) assert.equal(w.one('SELECT * FROM ' + table), undefined);
}
async function createBounds(t) {
  for (const [cap, start, limit] of [[100, 200, 100], [200, 100, 100], [800000, 900000, 600000]]) {
    const w = setup(t);
    const starts = createStartIntents({ ...w, now: w.clock.now, ttlMs: start });
    w.start = () => starts.issue(w.load(), w.wallet.address);
    w.delivery = createAgreementCreateDelivery({ ...w, starts, now: w.clock.now });
    w.api = createSignedRelayAdmission({ ...w.ports, delivery: w.delivery });
    const take = await startDelivery(w);
    const { relayAccess } = take(() => issue(w, 'create', START + cap));
    assert.equal(w.row().claim_expires_at, String(START + start));
    assert.equal(w.grant(relayAccess).expires_at, START + limit);
    const c = lane(w, relayAccess, 'create');
    c.send(c.bind);
    w.clock.at += limit;
    // An ended capability is refused first. Otherwise the wallet's own signature is checked before the time of the grant.
    denies(() => c.send(c.bind, {}), cap === limit ? 'refused' : 'header_invalid');
    c.refuse(c.bind);
    denies(() => issue(w, 'create'), 'recovery_unavailable');
  }
}
test('a create grant needs the claimed delivery its exact request and a live start', async t => {
  await createBounds(t);
  const w = setup(t, { path: join(directory(t), 'state') }), take = await startDelivery(w);
  const future = String(START + 100);
  const malformed = [iso(START + 100), '0' + future, '+' + future, future + '.1', future + 'e0', ' ' + future + ' ', '9999999999999999'];
  const expired = [null, '', ' ', '-1', String(START - 1), String(START)];
  const setExpiry = value => w.run('UPDATE agreement_create_deliveries SET claim_expires_at=?', value);
  denies(() => issue(w, 'create'), 'recovery_unavailable');
  denies(() => take(() => {
    w.run("UPDATE agreement_create_deliveries SET state='issued', claimed_at=NULL, journal_capability_hash=NULL");
    return issue(w, 'create');
  }), 'not_claimed');
  denies(() => take(() => {
    const bytes = Buffer.from(canonicalize({ ...w.request, padding: 'x'.repeat(65537) }));
    w.run('UPDATE agreement_create_deliveries SET request_bytes=?, request_hash=?', bytes, digest(bytes));
    return issue(w, 'create');
  }), 'request_too_large');
  noGrant(w);
  for (const value of [...malformed, ...expired]) rollback(w, () => {
    setExpiry(value);
    if (expired.includes(value)) assert.equal(take(() => assert.fail('unexpected mint')).delivery.state, 'expired');
    else assert.throws(() => take(() => issue(w, 'create')), { code: 'delivery_unbound' });
    assert.equal(w.row().state, 'issued');
    noGrant(w);
  });
  assert.throws(() => take(() => { issue(w, 'create'); throw Error('after grant'); }), /after grant/);
  assert.equal(w.row().state, 'issued');
  noGrant(w);
  denies(() => take(() => w.api.grantCreate({ operationId, relay: w.mint(), issuer: 'handoff' })));
  noGrant(w);
  for (const value of [...malformed, ...expired]) rollback(w, () => {
    denies(() => take(() => {
      setExpiry(value);
      return issue(w, 'create');
    }), expired.slice(-2).includes(value) ? 'refused' : 'recovery_unavailable');
    noGrant(w);
  });
  for (const change of ["request_hash='other'", "request_bytes=x'00'", "account_id='other'", "wallet='other'",
    "start_record_id='old'", "terms_hash='other'", 'request_bytes=zeroblob(65537)']) rollback(w, () => {
    denies(() => take(() => {
      w.db.exec('UPDATE agreement_create_deliveries SET ' + change);
      return issue(w, 'create');
    }), change.startsWith('start_record_id') ? 'refused' : 'recovery_unavailable');
    noGrant(w);
  });
  denies(() => take(() => {
    w.gateState.stopped = true;
    return issue(w, 'create');
  }));
  noGrant(w);
  w.gateState.stopped = false;
  const c = lane(w, take(() => issue(w, 'create')).relayAccess, 'create');
  c.send(c.bind);
  denies(() => issue(w, 'create'), 'recovery_unavailable');
  w.clock.at += 600001;
  w.relayAccess.revokeOperation(operationId);
  const next = restart(t, w);
  denies(() => issue(next, 'create'), 'recovery_unavailable');
});

test('the first signed admission burns the replay key and bars recovery in one transaction', async t => {
  const w = setup(t, { path: join(directory(t), 'state') });
  const take = await startDelivery(w), create = take(() => issue(w, 'create')).relayAccess;
  const proof = w.api.preparePaymentGrant({ operationId });
  approve(w);
  const p = lane(w, issue(w, 'pay', undefined, proof)), header = w.header();
  w.db.exec("CREATE TRIGGER interrupt AFTER UPDATE OF lane_stage ON signed_relay_grants BEGIN SELECT RAISE(ABORT,'interrupted'); END");
  p.refuse(p.bind, 'refused', header);
  assert.equal(p.grant().lane_stage, 'unsigned');
  w.db.exec('DROP TRIGGER interrupt');
  const raw = JSON.stringify(p.bind, null, 2);
  p.send(p.bind, header, raw);
  assert.deepEqual({ ...p.auth()[0] }, { auth_hash: signedDigest(header), request_hash: digest(raw),
    capability_hash: p.access.capabilityHash, phase: 'bind', admitted_at: START });
  p.refuse(p.bind, 'refused', header);
  const c = lane(w, create, 'create');
  c.refuse(c.bind, 'refused', header);
  withPeer(w, w.mint(), 'create', fresh => fresh.refuse(fresh.bind, 'refused', header));
  c.send(c.bind);
  c.refuse({ ...c.signature, transfer }, 'body_invalid');
  p.refuse({ ...p.bind, phase: 'signature', binding: {} }, 'body_invalid');
  w.clock.at++;
  p.send(p.signature);
  assert.equal(p.grant().signed_at, START);
  assert.equal(p.grant().first_signed_phase, 'bind');
  const next = restart(t, w), again = lane(next, p.relay);
  again.refuse(again.bind, 'refused', header);
  denies(() => issue(next), 'recovery_unavailable');
  denies(() => issue(next, 'create'), 'recovery_unavailable');
});

test('the admission sweep retains an open claim and its request across the retention deadline', async t => {
  for (const confirmed of [false, true]) for (const offset of [-1, 0, 1]) {
    const w = setup(t), take = await startDelivery(w);
    const c = lane(w, take(() => issue(w, 'create')).relayAccess, 'create');
    c.ready();
    if (confirmed) {
      w.run("UPDATE signed_relay_grants SET confirmed_hash=?,confirmed_canonical_hash=? WHERE kind='create'", digest('confirmed'), digest('canonical'));
      w.run("INSERT INTO signed_relay_auth VALUES (?,?,?,'confirmTx',?)", digest('confirmAuth'), c.access.capabilityHash, digest('request'), START);
    }
    const row = w.row(), grant = c.grant();
    assert.equal(row.state, 'claimed');
    assert.ok(grant.lease_hash);
    assert.equal(c.auth().length, confirmed ? 3 : 2);
    w.clock.at += AUTH_RETENTION_MS + offset;
    const proof = w.api.preparePaymentGrant({ operationId });
    approve(w);
    const p = lane(w, issue(w, 'pay', undefined, proof));
    p.send(p.bind);
    assert.equal(c.auth().length, confirmed ? offset > 0 ? 0 : 3 : 2);
    assert.deepEqual(w.row(), row);
    assert.deepEqual(c.grant(), grant);
    assert.equal(w.signedLane({ operationId, kind: 'create' }), confirmed && offset > 0 ? 'unknown' : 'signed');
    assert.throws(() => w.db.exec('DELETE FROM agreement_create_deliveries'), /row cannot be deleted/);
  }
});

test('the auth sweep keeps replay protection and every signed grant proof', t => {
  const w = setup(t), proof = w.api.preparePaymentGrant({ operationId });
  approve(w);
  const p = lane(w, issue(w, 'pay', undefined, proof)), header = w.header();
  p.send(p.bind, header);
  const old = START - AUTH_RETENTION_MS - 1, boundary = digest('boundary');
  const idle = () => w.db.prepare('SELECT * FROM signed_relay_auth WHERE capability_hash<>?').all(p.access.capabilityHash);
  function group(id, time, size) {
    const key = digest(id);
    w.run(`INSERT INTO signed_relay_grants SELECT ?,?,account_id,wallet,kind,approved_hash,issuer,?,'signed','bind',?,?,?,?,NULL,NULL
      FROM signed_relay_grants WHERE capability_hash=?`, key, id, time + 100, time, digest('lease-' + id), digest('confirmed-' + id), digest('canonical-' + id), p.access.capabilityHash);
    for (let i = 0; i < size; i++) w.run('INSERT INTO signed_relay_auth VALUES (?,?,?,?,?)',
      i ? digest(id + '-' + i) : key, key, digest('request-' + id), i === 1 ? 'signature' : 'bind', time);
  }
  for (let left = 200; left > 0; left -= 16) group('leased-' + left, old - 1, Math.min(left, 16));
  group('waiting', old, 1);
  group('boundary', START - AUTH_RETENTION_MS + 60000, 1);
  const grants = () => w.db.prepare('SELECT * FROM signed_relay_grants').all(), before = grants();
  w.clock.at += 59999;
  p.send(p.bind);
  assert.equal(idle().length, 202);
  w.clock.at++;
  p.send(p.bind);
  assert.equal(idle().length, 2);
  assert.ok(w.one('SELECT 1 FROM signed_relay_auth WHERE auth_hash=?', boundary));
  p.refuse(p.bind, 'refused', header);
  w.clock.at += 60000;
  p.send(p.bind);
  assert.equal(idle().length, 0);
  assert.deepEqual(grants(), before);
  for (let i = 4; i < 16; i++) p.send(p.bind);
  p.refuse(p.bind);
});

test('the auth sweep keeps a whole confirmation group beyond its batch', t => {
  const w = setup(t), proof = w.api.preparePaymentGrant({ operationId });
  approve(w);
  const p = lane(w, issue(w, 'pay', undefined, proof)), header = w.header();
  p.send(p.bind, header);
  const insertGrant = w.db.prepare(`INSERT INTO signed_relay_grants
    (capability_hash, operation_id, account_id, wallet, kind, approved_hash, issuer, expires_at, lane_stage, first_signed_phase, signed_at, lease_hash, confirmed_hash, confirmed_canonical_hash)
    VALUES (?, ?, ?, ?, 'pay', ?, 'handoff', ?, 'signed', 'bind', ?, ?, ?, ?)`);
  const insert = w.db.prepare("INSERT INTO signed_relay_auth VALUES (?,?, 'old','bind',?)");
  const { account_id: accountId, wallet, approved_hash: approvedHash } = p.grant();
  const idle = [];
  const addIdle = (name, rows, at, authId = i => digest(`${name}-${i}`)) => {
    const capabilityHash = digest('cap-' + name);
    insertGrant.run(capabilityHash, 'idle-' + name, accountId, wallet, approvedHash, START + 600000, at, digest('lease-' + name), digest('confirmed-' + name), digest('canonical-' + name));
    for (let i = 0; i < rows; i++) insert.run(authId(i), capabilityHash, at);
    idle.push(capabilityHash);
  };
  for (let g = 0; g < 12; g++) addIdle(`full-${g}`, 16, START - 720001);
  addIdle('partial', 9, START - 720000);
  addIdle('boundary', 1, START - 660000, () => 'boundary');
  const idleAuth = () => idle.reduce((sum, cap) => sum + w.auth({ capabilityHash: cap }).length, 0);
  const grants = () => w.db.prepare('SELECT * FROM signed_relay_grants').all(), before = grants();
  w.clock.at += 59999;
  p.send(p.bind);
  assert.equal(idleAuth(), 202);
  w.clock.at++;
  p.send(p.bind);
  assert.equal(idleAuth(), 10);
  assert.ok(w.one("SELECT 1 FROM signed_relay_auth WHERE auth_hash='boundary'"));
  p.refuse(p.bind, 'refused', header);
  w.clock.at += 60000;
  p.send(p.bind);
  assert.equal(idleAuth(), 0);
  assert.deepEqual(grants(), before);
  for (let i = 4; i < 16; i++) p.send(p.bind);
  p.refuse(p.bind);
});

test('a grant expires at the shortest of the capability handoff start and relay lifetime', async t => {
  await createBounds(t);
  for (const [cap, handoff, limit] of [[100, 200, 100], [200, 100, 100], [800000, 900000, 600000]]) {
    const w = setup(t), proof = w.api.preparePaymentGrant({ operationId });
    approve(w);
    const relay = w.mint(START + cap + PAYMENT_REPORT_MARGIN_MS);
    w.run('UPDATE operations SET handoff_expires_at=?, expires_at=? WHERE id=?',
      iso(START + handoff + PAYMENT_REPORT_MARGIN_MS), iso(START + handoff + PAYMENT_REPORT_MARGIN_MS), operationId);
    for (const expiresAt of ['bad', iso(START)]) denies(() => w.api.grantPayment({ operationId, relay: { capabilityHash: relay.capabilityHash, expiresAt }, proof }));
    w.run('UPDATE operations SET handoff_expires_at=? WHERE id=?', iso(START + handoff + PAYMENT_REPORT_MARGIN_MS), operationId);
    const shortRelay = w.mint(START + cap);
    w.api.grantPayment({ operationId, relay: shortRelay, proof });
    const p = lane(w, shortRelay);
    assert.equal(p.grant().expires_at, START + limit);
    p.send(p.bind);
    rollback(w, () => { w.relayAccess.revokeOperation(operationId); p.refuse(p.bind); });
    w.clock.at += limit;
    p.refuse(p.bind, limit === handoff ? 'payment_window_ended' : 'refused');
    denies(() => w.api.grantPayment({ operationId, relay: shortRelay }), 'recovery_unavailable');
  }
});

test('final authorization accepts only the registered transport a current binding and a live unstopped grant', async t => {
  const p = await purchase(t, await accepted(t), { second: true }), { w, tx } = p;
  const result = p.send(confirm(tx)), check = p.callback(result), live = w.binding;
  const createCheck = p.c.callback({ requestHash: p.c.auth().find(a => a.phase === 'confirmTx').request_hash });
  assert.equal(createCheck(), true);
  w.gateState.on = false;
  denies(createCheck);
  w.gateState.on = true;
  rollback(w, () => { w.db.exec("UPDATE agreement_create_deliveries SET request_bytes=x'00'"); denies(createCheck); });
  assert.equal(check(), true);
  denies(p.callback(result, {}));
  denies(p.callback({ requestHash: TX_HASH }));
  denies(p.callback({ requestHash: p.auth()[0].request_hash }));
  withPeer(w, p.other, 'pay', other => denies(other.callback(result)));
  for (const input of [{}, { access: p.access, requestHash: 'no' }, { access: {}, requestHash: TX_HASH }]) {
    assert.throws(() => w.api.currentAuthorization(input), TypeError);
  }
  const fails = () => { throw Error('unreadable'); };
  for (const verdict of [false, null, {}, { current: false, code: 'stale' }, { current: true, binding: null },
    { current: true, binding: 1 }, { ...live(), then() {} }, Promise.resolve(live()), fails]) {
    w.binding = verdict === fails ? fails : () => verdict;
    denies(check);
  }
  w.binding = live;
  for (const flag of [true, undefined, 0, fails]) {
    w.stop = flag === fails ? fails : () => flag;
    denies(check);
  }
  const dir = directory(t), stop = dataDir => createStopFileCheckSync({ dataDir, logger: w.logger });
  w.stop = stop(dir);
  assert.equal(check(), true);
  symlinkSync(dir, join(dir, 'link'));
  for (const name of ['link', 'missing']) { w.stop = stop(join(dir, name)); denies(check); }
  w.stop = stop(dir);
  writeFileSync(join(dir, 'KILL'), '');
  denies(check);
  w.stop = () => false;
  for (const sql of ['DELETE FROM relay_capabilities', 'DELETE FROM wallets', "UPDATE operations SET status='cancelled'",
    "UPDATE write_coordinates SET payload='{}'", "UPDATE write_coordinates SET payload_hash='other'",
    'DELETE FROM approvals', 'UPDATE signed_relay_grants SET expires_at=1', 'DELETE FROM signed_relay_auth',
    "UPDATE signed_relay_grants SET lane_stage='unsigned', first_signed_phase=null WHERE kind='pay'"]) {
    rollback(w, () => { unguard(w); w.db.exec(sql); denies(check); });
  }
  p.send(p.claim(tx.hash));
  const final = p.callback(p.send(broadcast(tx)));
  let sends = 0;
  if (final()) sends++;
  w.relayAccess.revokeOperation(operationId);
  denies(() => { if (final()) sends++; });
  assert.equal(sends, 1);
});

test('no transaction is confirmed for a payment once a hash was reported on it', async t => {
  const p = await purchase(t, await accepted(t)), { w, tx } = p, status = value => w.run('UPDATE operations SET status=? WHERE id=?', value, operationId);
  for (const reported of ['broadcast_reported', 'payment_uncertain']) {
    status(reported);
    p.refuse(confirm(tx));
    assert.equal(p.grant().confirmed_hash, null, reported);
  }
  status('payment_handoff');
  p.send(confirm(tx));
  assert.equal(p.grant().confirmed_hash, tx.hash);
});

test('grant and auth rows hold only hashes and bounded metadata', async t => {
  const p = await purchase(t, await accepted(t)), header = p.w.header(), body = confirm(p.tx);
  const result = p.send(body, header);
  const dump = JSON.stringify(['signed_relay_grants', 'signed_relay_auth'].map(table => p.w.db.prepare('SELECT * FROM ' + table).all()));
  for (const secret of [p.relay.capability, p.c.relay.capability, header.signature, p.leaseId, JSON.stringify(body), 'transaction_fee']) assert.ok(!dump.includes(secret));
  for (const hash of [result.requestHash, p.access.capabilityHash, signedDigest(header), digest(p.leaseId)]) assert.ok(dump.includes(hash));
  assert.equal(p.grant().first_signed_phase, 'bind');
});

test('construction reads the installed ceiling and refuses a missing or different one', t => {
  const { ports } = setup(t);
  assert.equal(feeCeilingOs, '18000000000');
  assert.deepEqual(Object.keys(createSignedRelayAdmission(ports)), ['preparePaymentGrant', 'grantPayment', 'grantCreate', 'admitBinding', 'admitExecute', 'saveKey', 'recordLease', 'giveBackLease', 'resumeLeaseReturns', 'currentAuthorization']);
  const db = { prepare: () => assert.fail('database touched') };
  const invalid = (patch, message = 'fee_ceiling_unavailable') =>
    assert.throws(() => createSignedRelayAdmission({ ...ports, db, ...patch }), { name: 'TypeError', message });
  for (const value of ['50000000000', '1', 18, '0', '01', '-1', '1.0', undefined]) invalid({ feeCeilingOs: value });
  for (const value of ['0', '01', '-1', 18]) invalid({ feeCeilingOs: value, clientNamespace: { PAID_WRITE_FEE_CEILING_OS: value } });
  for (const value of [null, {}, 1, { PAID_WRITE_FEE_CEILING_OS: '1' }]) invalid({ clientNamespace: value });
  for (const key of Object.keys(ports).filter(k => !['feeCeilingOs', 'clientNamespace'].includes(k))) invalid({ [key]: null }, 'signed_relay_input_invalid');
  for (const key of ['effectAuthority', 'events']) invalid({ delivery: { ...ports.delivery, [key]: null } }, 'signed_relay_input_invalid');
});

test('two grants minted for one lane admit only the first to sign', async t => {
  const fixture = await accepted(t);
  for (const secondFirst of [false, true]) {
    const p = await purchase(t, fixture, { path: join(directory(t), 'state'), second: true, secondFirst });
    const result = p.send(confirm(p.tx));
    assert.equal(p.callback(result)(), true);
    assert.equal(p.queued.access.recheck(), true);
    p.queued.refuse(p.queued.bind);
    const loser = w => withPeer(w, p.other, 'pay', b => {
      for (const body of [b.bind, b.signature, confirm(p.tx), b.claim(p.tx.hash), broadcast(p.tx)]) b.refuse(body);
      assert.equal(b.auth().length, 0);
      assert.equal(b.grant().lane_stage, 'unsigned');
      denies(b.callback(result));
      rollback(w, () => {
        w.run("UPDATE signed_relay_grants SET confirmed_hash=? WHERE capability_hash=?", p.tx.hash, b.access.capabilityHash);
        w.run("UPDATE signed_relay_auth SET capability_hash=? WHERE request_hash=?", b.access.capabilityHash, result.requestHash);
        denies(b.callback(result));
      });
      assert.throws(() => w.run("UPDATE signed_relay_grants SET lane_stage='signed', first_signed_phase='bind' WHERE capability_hash=?", b.access.capabilityHash), /UNIQUE/);
    });
    loser(p.w);
    loser(restart(t, p.w));
  }
});

test('the broadcast claim is admitted once for the retained confirmed hash and never again after a restart', async t => {
  const fixture = await accepted(t);
  for (const kind of ['create', 'pay']) {
    const path = join(directory(t), 'state');
    const p = kind === 'pay' ? await purchase(t, fixture, { path, second: true }) : await creation(t, fixture, { path });
    const { w, tx } = p, other = p.other || w.mint();
    if (kind === 'create') p.ready();
    const claim = p.claim(tx.hash), wrong = revised(tx, { transaction_fee: fees(4) });
    // Only the process that bound the CREATE's Start has its live authority, so elsewhere it is refused before that check.
    const elsewhere = kind === 'pay' ? 'already_forwarded' : 'refused';
    p.refuse(claim);
    const check = p.callback(p.send(confirm(tx)));
    assert.equal(check(), true);
    assert.equal(p.grant().confirmed_hash, tx.hash);
    p.refuse(confirm(wrong), 'already_forwarded');
    p.refuse(p.claim(TX_HASH));
    p.refuse({ ...claim, leaseId: lease() });
    p.refuse(claim, 'header_invalid', {});
    withPeer(w, other, kind, peer => peer.refuse(claim));
    p.refuse(broadcast(tx));
    p.send(claim);
    assert.equal(p.auth().filter(a => a.phase === 'broadcast').length, 1);
    denies(check);
    p.refuse(claim);
    p.refuse(confirm(tx), 'already_forwarded');
    const reopened = lane(setup(t, { path, wallet: w.wallet, seed: false }), p.relay, kind);
    reopened.refuse(claim, 'refused', w.header());
    reopened.refuse(confirm(tx), elsewhere, w.header());
    p.refuse(broadcast(wrong));
    const send = p.callback(p.send(broadcast(tx)));
    assert.equal(send(), true);
    rollback(w, () => { w.db.exec("DELETE FROM signed_relay_auth WHERE phase='broadcast'"); denies(send); });
    rollback(w, () => { unguard(w); w.run('UPDATE signed_relay_grants SET confirmed_hash=?', TX_HASH); denies(send); });
    const again = lane(restart(t, w), p.relay, kind);
    again.refuse(claim, 'refused', w.header());
    again.refuse(confirm(tx), elsewhere, w.header());
  }
});

// A second connection to the lane of `p`, with its own admission. It shares the live authority of the bound Start.
function connected(t, p, path, kind) {
  const w = setup(t, { path, wallet: p.w.wallet, seed: false });
  w.api = createSignedRelayAdmission({ ...w.ports, delivery: p.w.delivery });
  return lane(w, p.relay, kind);
}
test('two connections that take one confirmation or one broadcast at the same moment let exactly one through', async t => {
  const fixture = await accepted(t);
  for (const kind of ['create', 'pay']) for (const inside of [false, true]) {
    const path = join(directory(t), 'state');
    const p = kind === 'pay' ? await purchase(t, fixture, { path }) : await creation(t, fixture, { path });
    if (kind === 'create') p.ready();
    const other = connected(t, p, path, kind);
    other.w.db.exec('PRAGMA busy_timeout=0');
    for (const body of [confirm(p.tx), broadcast(p.tx)]) {
      const phase = body.params[0].extra, forwards = () => p.w.ports.registeredNativeTransport.forwards + other.w.ports.registeredNativeTransport.forwards;
      if (phase === 'broadcastTx') p.send(p.claim(p.tx.hash));
      const before = forwards();
      // Admission reads the stop once before its write transaction and once inside it. The other connection asks then.
      let reads = 0;
      p.w.stop = () => {
        if (++reads === (inside ? 2 : 1)) {
          if (inside) denies(() => other.send(body, p.w.header()));
          else other.send(body, p.w.header());
        }
        return false;
      };
      if (inside) p.send(body);
      else denies(() => p.send(body), 'already_forwarded');
      p.w.stop = () => false;
      for (const each of [p, other]) each.refuse(body, 'already_forwarded', p.w.header());
      assert.deepEqual([forwards() - before, p.auth().filter(a => a.phase === phase).length], [1, 1], [kind, phase, inside].join(' '));
    }
  }
});

test('a broadcast and a confirmation asked again carry the bytes that were confirmed first', async t => {
  const fixture = await accepted(t);
  for (const kind of ['create', 'pay']) {
    const p = kind === 'pay' ? await purchase(t, fixture) : await creation(t, fixture), { tx } = p;
    if (kind === 'create') p.ready();
    // The hash covers the content only, so these name the same hash.
    const others = [{ ...tx, signature: { ...tx.signature, data: 'other' } }, { ...tx, status: 'other' }];
    const first = p.callback(p.send(confirm(tx)));
    assert.deepEqual([p.grant().confirmed_hash, p.grant().confirmed_canonical_hash], [tx.hash, digest(canonicalize(tx))]);
    for (const other of others) p.refuse(confirm(other));
    const second = p.callback(p.send(confirm(tx)));
    // Only the newest one can still go out.
    denies(first);
    assert.equal(second(), true);
    denies(first);
    p.refuse(confirm(tx), 'already_forwarded');
    p.send(p.claim(tx.hash));
    for (const other of others) p.refuse(broadcast(other));
    const send = p.callback(p.send(broadcast(tx)));
    p.refuse(broadcast(tx), 'already_forwarded');
    assert.equal(send(), true);
    p.refuse(broadcast(tx), 'already_forwarded');
  }
});

test('a confirmation that this process cannot show to be unsent uses its grant up', async t => {
  const fixture = await accepted(t);
  for (const kind of ['create', 'pay']) {
    const path = join(directory(t), 'state'), open = () => kind === 'pay' ? purchase(t, fixture, { path }) : creation(t, fixture, { path });
    const p = await open();
    if (kind === 'create') p.ready();
    const check = p.callback(p.send(confirm(p.tx)));
    const other = connected(t, p, path, kind);
    other.refuse(confirm(p.tx), 'already_forwarded', p.w.header());
    // A check that itself refuses sent nothing; the grant stays usable here and nowhere else.
    p.w.stop = () => true;
    denies(check);
    p.w.stop = () => false;
    rollback(p.w, () => p.send(confirm(p.tx)));
    lane(restart(t, p.w), p.relay, kind).refuse(confirm(p.tx), kind === 'pay' ? 'already_forwarded' : 'refused', p.w.header());
  }
  // Admitted, but no final check was ever made for it.
  const p = await purchase(t, fixture);
  p.send(confirm(p.tx));
  p.refuse(confirm(p.tx), 'already_forwarded');
});

test('the lease id is kept once and only as a hash', t => {
  const w = setup(t, { path: join(directory(t), 'state') }), proof = w.api.preparePaymentGrant({ operationId });
  approve(w);
  const p = lane(w, issue(w, 'pay', undefined, proof));
  p.refuse(p.signature);
  p.send(p.bind);
  denies(p.record);
  p.send(p.signature);
  p.refuse(p.signature);
  denies(() => w.api.recordLease({ access: p.access, leaseId: 1 }));
  rollback(w, () => {
    p.record();
    assert.equal(p.grant().lease_hash, digest(p.leaseId));
    denies(p.record);
    denies(() => w.api.recordLease({ access: p.access, leaseId: lease() }));
  });
  const again = lane(restart(t, w), p.relay);
  assert.equal(again.grant().lease_hash, null);
  assert.equal(again.grant().lane_stage, 'signed');
  again.refuse(p.claim(TX_HASH));
});

test('a failure after the capability mint rolls back the capability and the grant', async t => {
  const w = setup(t);
  for (const before of [true, false]) {
    const fail = (kind, proof) => {
      const relay = w.mint();
      if (!before && kind === 'pay') w.api.grantPayment({ operationId, relay, proof });
      if (!before && kind === 'create') w.api.grantCreate({ operationId, relay, issuer: 'claim' });
      assert.ok(w.one('SELECT 1 FROM relay_capabilities WHERE capability_hash=?', relay.capabilityHash));
      assert.equal(Boolean(w.grant(relay)), !before);
      throw Error('interrupted');
    };
    const take = await startDelivery(w);
    assert.throws(() => take(() => fail('create')), /interrupted/);
    noGrant(w);
    rollback(w, () => {
      const proof = w.api.preparePaymentGrant({ operationId });
      approve(w);
      assert.throws(() => transaction(w.db, () => fail('pay', proof)), /interrupted/);
      noGrant(w);
    });
  }
});

test('construction failure leaves the injected database untouched and builds no timer', t => {
  const { ports, db } = setup(t);
  const prepare = t.mock.method(db, 'prepare');
  const timers = ['setInterval', 'setTimeout'].map(key => t.mock.method(globalThis, key));
  assert.throws(() => createSignedRelayAdmission({ ...ports, feeCeilingOs: null }), TypeError);
  assert.equal(prepare.mock.callCount(), 0);
  createSignedRelayAdmission(ports);
  for (const timer of timers) assert.equal(timer.mock.callCount(), 0);
  assert.equal(db.prepare('SELECT 1 AS usable').get().usable, 1);
});

test('a signed create transaction larger than the request limit is refused before any comparison', async t => {
  const c = await creation(t, await accepted(t)), { tx } = c;
  const bytes = value => Buffer.byteLength(JSON.stringify(value));
  const pad = (body, limit) => ({ ...body, padding: 'x'.repeat(limit - bytes({ ...body, padding: '' })) });
  assert.ok(65536 + wrapper <= maximum);
  assert.equal(journalFits(pad(tx, maximum - wrapper)), true);
  assert.equal(journalFits(pad(tx, maximum - wrapper + 1)), false);
  c.ready();
  // Exercise the second bound with a smaller journal, without changing the route size.
  const hook = registerHooks({ resolve(specifier, context, next) {
    if (!specifier.endsWith('agreement-create-limits.mjs')) return next(specifier, context);
    const source = 'export const AGREEMENT_CREATE_JOURNAL_MAX_BYTES = ' + bytes(tx) + ', AGREEMENT_CREATE_JOURNAL_WRAPPER_BYTES = 1;';
    return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(source) };
  } });
  try {
    const smaller = await import('../src/wallet/signed-relay-admission.mjs?small-journal');
    const api = smaller.createSignedRelayAdmission(c.w.ports);
    const body = confirm(tx);
    denies(() => api.admitExecute({ access: c.access, rawBody: JSON.stringify(body), body, headers: c.w.header() }), 'journal_bound');
    assert.equal(c.grant().confirmed_hash, null);
  } finally { hook.deregister(); }
  for (const phase of [confirm, broadcast]) {
    const body = pad(phase(tx), createRpcLimit);
    assert.equal(bytes(body), createRpcLimit);
    c.refuse({ ...body, padding: body.padding + 'x' }, 'body_too_large');
    c.send(body);
    if (phase === confirm) c.send(c.claim(tx.hash));
  }
});

test('admission uses the request module through its listed exports and maps each refusal result', async t => {
  const names = ['sameWallet', 'checkSizes', 'authenticateWallet', 'readBindingBody', 'checkTransfer', 'readSignedTransaction', 'comparePayment', 'compareCreate'];
  assert.deepEqual(Object.keys(checks).sort(), names.sort());
  for (const name of names) assert.equal(typeof checks[name], 'function');
  const ok = { ok: true }, bad = reason => ({ ok: false, cause: 'signed_relay_' + reason });
  const fixture = await accepted(t), p = await purchase(t, fixture, { second: true });
  const { w, tx, payload, bind, signature } = p, { address } = bind, wallet = address;
  const body = confirm(tx), rawBody = JSON.stringify(body), headers = w.header(), { identity, timestamp } = headers;
  assert.ok(checks.sameWallet(address, wallet));
  assert.equal(checks.sameWallet(payee, wallet), false);
  assert.deepEqual(checks.checkSizes({ rawBody }), ok);
  const large = { ...bind, padding: 'a'.repeat(65536) };
  assert.deepEqual(checks.checkSizes({ rawBody: JSON.stringify(large) }), bad('body_too_large'));
  p.refuse(large, 'body_too_large');
  assert.deepEqual(checks.readBindingBody({ body: bind }), { ok: true, ...bind, binding: null, transfer: null, leaseId: null, hash: null });
  const invalid = { ...bind, phase: 'release' };
  assert.deepEqual(checks.readBindingBody({ body: invalid }), bad('phase_refused'));
  p.refuse(invalid, 'phase_refused');
  const coordinate = { expectedNonce: 3, target: payee, amountOs }, wrong = { ...transfer, nonce: 4 };
  assert.deepEqual(checks.checkTransfer({ transfer, coordinate }), ok);
  assert.deepEqual(checks.checkTransfer({ transfer: wrong, coordinate }), bad('body_invalid'));
  p.refuse({ ...signature, transfer: wrong }, 'body_invalid');
  p.refuse({ ...bind, address: payee }, 'header_invalid');
  const auth = { address, wallet, now: START };
  assert.deepEqual(checks.authenticateWallet({ ...auth, headers }), { ok: true, identity, timestamp, authHash: signedDigest(headers) });
  for (const [patch, cause] of [[{ identity: '' }, 'header_invalid'], [{ timestamp: '01' }, 'timestamp_invalid'], [{ signature: '' }, 'signature_invalid']]) {
    const changed = { ...headers, ...patch };
    assert.deepEqual(checks.authenticateWallet({ ...auth, headers: changed }), bad(cause));
    p.refuse(body, cause, changed);
  }
  assert.deepEqual(checks.readSignedTransaction({ body }), { ok: true, phase: 'confirmTx', transaction: tx, hash: tx.hash });
  const broken = confirm({ ...tx, hash: TX_HASH });
  assert.deepEqual(checks.readSignedTransaction({ body: broken }), bad('transaction_invalid'));
  p.refuse(broken, 'transaction_invalid');
  const pay = transaction => checks.comparePayment({ transaction, payload, expectedNonce: 3, wallet, feeCeilingOs });
  assert.deepEqual(pay(tx), ok);
  const result = p.send(body, headers);
  assert.equal(result.requestHash, digest(rawBody));
  assert.equal(p.grant().confirmed_hash, tx.hash);
  assert.equal(p.auth().filter(a => a.auth_hash === signedDigest(headers)).length, 1);
  p.refuse(body, 'already_forwarded', headers);
  withPeer(w, p.other, 'pay', peer => peer.refuse(bind));
  for (const [patch, cause] of [[{ nonce: 4 }, 'request_mismatch'], [{ transaction_fee: fees(19) }, 'fee_refused']]) {
    const changed = revised(tx, patch);
    assert.deepEqual(pay(changed), bad(cause));
    p.refuse(confirm(changed), cause);
  }
  for (const source of [fixture, await accepted(t, false)]) {
    const signed = source.tx.content.amount;
    async function compare(retained, amount, matches) {
      const request = structuredClone(source.request);
      const set = (content, value) => { if (value === undefined) delete content.amount; else content.amount = value; };
      set(request.transaction.content, retained);
      const tx = structuredClone(source.tx);
      set(tx.content, amount);
      const c = await creation(t, source, { request }), transaction = rehash(tx);
      c.ready();
      const requestBytes = c.w.row().request_bytes, original = JSON.stringify(transaction);
      assert.deepEqual(checks.compareCreate({ transaction, requestBytes, wallet: source.wallet.address, feeCeilingOs }), matches ? ok : bad('request_mismatch'));
      if (matches) {
        c.send(confirm(transaction));
        assert.equal(c.grant().confirmed_hash, transaction.hash);
        assert.equal(c.auth().filter(a => a.phase === 'confirmTx').length, 1);
      } else {
        c.refuse(confirm(transaction), 'request_mismatch');
        assert.equal(c.grant().confirmed_hash, null);
      }
      assert.equal(JSON.stringify(transaction), original);
      assert.deepEqual(c.w.row().request_bytes, requestBytes);
    }
    for (const zero of [0, '0']) await compare(zero, signed, true);
    for (const invalid of [typeof signed === 'string' ? '1' : 1, undefined, null, false, '00', '+0', '0.0']) {
      await compare(invalid, signed, false);
      await compare(0, invalid, false);
      if (invalid === 1 || invalid === '1') await compare(invalid, invalid, false);
    }
  }
});

const withFees = (tx, transaction_fee) => revised(tx, { transaction_fee });
function over(p, tx = p.tx, reason = 'fee_refused') {
  p.refuse(confirm(tx), reason);
  assert.equal(p.grant().confirmed_hash, null);
}
test('one transaction at the fee ceiling leaves no fee room in its purchase', async t => {
  const fixture = await accepted(t), c = await creation(t, fixture);
  c.ready();
  over(c, withFees(c.tx, fees(16, 0, '1')));
  c.send(confirm(withFees(c.tx, fees(16))));
  const positive = await purchase(t, fixture);
  positive.send(confirm(positive.tx));
  for (const [create, allowance] of [[0, 15], [15, 0], [16, -1]]) {
    const p = await purchase(t, fixture, { tx: withFees(fixture.tx, fees(create)) });
    if (allowance === -1) over(p, withFees(p.tx, fees(0)));
    else {
      over(p, withFees(p.tx, fees(allowance, 0, '1')));
      p.send(confirm(withFees(p.tx, fees(allowance))));
    }
  }
});

test('a payment and its agreement share one fee ceiling and a repeat counts once', async t => {
  const fixture = await accepted(t), fee = fees(4, 3, 3);
  const p = await purchase(t, fixture, { fee, path: join(directory(t), 'state'), empty: true });
  const { tx, c } = p;
  c.append({ ...c.record, stage: 'broadcast-started' });
  c.append();
  assert.ok(BigInt(amountOs) > BigInt(feeCeilingOs));
  p.send(confirm(tx));
  p.refuse(confirm(tx), 'already_forwarded');
  p.refuse(confirm(withFees(tx, fees(4, 3, '3000000001'))), 'fee_refused');
  const again = lane(restart(t, p.w), p.relay);
  again.refuse(confirm(tx), 'already_forwarded', p.w.header());
  again.send(p.claim(tx.hash), p.w.header());
  again.refuse(broadcast(withFees(tx, fees(11))), 'fee_refused', p.w.header());
  again.send(broadcast(tx), p.w.header());
  // After the broadcast only the transaction that went out is recognized. One with another fee is a different request.
  again.refuse(broadcast(withFees(tx, fees(11))), 'request_mismatch', p.w.header());
  again.refuse(broadcast(tx), 'already_forwarded', p.w.header());
  over(await purchase(t, fixture, { fee, tx: withFees(fixture.tx, fees(2, 3, '1')) }));
  const two = await purchase(t, await accepted(t, true, 10240), { fee });
  over(two);
  two.send(confirm(withFees(two.tx, fees(9))));
});

test('an agreement transaction of another purchase never counts', async t => {
  const fixture = await accepted(t);
  const p = await purchase(t, fixture, { tx: withFees(fixture.tx, fees(10)), fee: fees(5) });
  const { w, c } = p, tx = withFees(fixture.tx, fees(14));
  seedPurchase(w.db, { operationId: 'other', wallet: fixture.wallet.address });
  w.run(`INSERT INTO signed_relay_grants (capability_hash,operation_id,account_id,wallet,kind,approved_hash,issuer,expires_at,
    lane_stage,first_signed_phase,confirmed_hash,confirmed_canonical_hash) VALUES ('other','other','acct-relay',?,'create','approved',
    'claim',?,'signed','bind',?,?)`, fixture.wallet.address, START + 600000, tx.hash, digest(canonicalize(tx)));
  w.run(`INSERT INTO agreement_create_deliveries (delivery_id,operation_id,account_id,wallet,terms_hash,kind,request_bytes,request_hash,fee_ceiling_os,state,created_at)
    SELECT 'other','other',account_id,wallet,terms_hash,kind,request_bytes,request_hash,fee_ceiling_os,state,created_at FROM agreement_create_deliveries`);
  const other = { ...c.record, hash: tx.hash, signedTransaction: tx };
  w.delivery.appendEvent({ deliveryId: 'other', kind: 'browser-stage', body: { record: other } });
  rollback(w, () => p.send(confirm(p.tx)));
  over(p, withFees(p.tx, fees(5, 0, '1')));
  w.run('DELETE FROM agreement_create_events WHERE delivery_id=?', w.row().delivery_id);
  over(p, p.tx, 'create_unreadable');
  c.append(other);
  over(p, p.tx, 'create_unreadable');
});

test('a payment is refused when its agreement transaction cannot be read back', async t => {
  const fixture = await accepted(t), p = await purchase(t, fixture), { w, c } = p;
  const missing = () => {
    assert.equal(w.signedLane({ operationId, kind: 'pay' }), 'signed');
    over(p, p.tx, 'create_unreadable');
  };
  rollback(w, () => p.send(confirm(p.tx)));
  for (const sql of ["DELETE FROM signed_relay_auth WHERE capability_hash IN (SELECT capability_hash FROM signed_relay_grants WHERE kind='create'); DELETE FROM signed_relay_grants WHERE kind='create'",
    "UPDATE signed_relay_grants SET confirmed_hash=null WHERE kind='create'",
    "UPDATE signed_relay_grants SET confirmed_canonical_hash=null WHERE kind='create'", 'DROP TRIGGER agreement_create_deliveries_no_delete; DELETE FROM agreement_create_deliveries']) {
    rollback(w, () => { w.db.exec(sql); missing(); });
  }
  w.db.exec('DELETE FROM agreement_create_events');
  missing();
  for (const signedTransaction of [null, { ...c.tx, hash: TX_HASH }, withFees(c.tx, fees('01'))]) rollback(w, () => {
    c.append({ ...c.record, signedTransaction });
    if (signedTransaction?.content.transaction_fee.network_fee === '01') {
      w.run("UPDATE signed_relay_grants SET confirmed_hash=?, confirmed_canonical_hash=? WHERE kind='create'", signedTransaction.hash, digest(canonicalize(signedTransaction)));
    }
    missing();
  });
  const origin = await mountEvidence(t, { ...w, journal: memoryAnchorJournal(), now: w.clock.now,
    readPurchase: (id, token) => ({ ...w.purchases.portalOperation(id, token), kind: 'purchase' }) });
  const record = structuredClone(c.record);
  record.stage = 'broadcast-started';
  record.signedTransaction.content.transaction_fee = fees(0);
  record.approved.debit = { networkFeeOs: '0', rpcFeeOs: '0', additionalFeeOs: '0', gasOs: '0', storageFeeOs: '0', totalOs: '0' };
  const response = await fetch(origin + '/portal/api/purchase/purchase/agreement-create/journal', {
    method: 'POST', headers: { 'content-type': 'application/json', [CREATE_JOURNAL_HEADER]: c.journalCapability },
    body: canonicalize({ token: operationId, op: 'put', lane: record.lane, record }),
  });
  assert.equal(response.status, 409);
  c.append(record);
  assert.deepEqual(w.delivery.events(w.row().delivery_id)[0].body.record, record);
  assert.equal(record.approved.debit.totalOs, '0');
  missing();
  p.refuse({ ...confirm(p.tx), fee: 0 }, 'create_unreadable', { ...w.header(), fee: '0' });
});

test('both relay lanes check the saved pause, seller suspension and wallet link at signature and dispatch', async t => {
  const fixture = await accepted(t);
  for (const kind of ['create', 'pay']) {
    const p = await creation(t, fixture), { w } = p;
    let laneToCheck = p, tx = p.tx;
    if (kind === 'pay') {
      p.ready();
      p.send(confirm(tx));
      p.append();
      const proof = w.api.preparePaymentGrant({ operationId });
      approve(w);
      laneToCheck = lane(w, issue(w, 'pay', undefined, proof));
      tx = payment(w).tx;
    }
    const current = () => w.one('SELECT link_challenge_id AS link FROM wallets WHERE address=?', w.wallet.address).link;
    w.accounts.walletLinkGeneration = current;
    const rows = createRecoveryRows({ db: w.db, now: w.clock.now });
    w.run(`INSERT INTO purchase_session_recovery
      SELECT operation_id, account_id, wallet, ?, ?, delivery_id, start_record_id, 'active', 1, ?, ?
      FROM agreement_create_deliveries WHERE operation_id=?`, current(), '1'.repeat(64), iso(START), iso(START), operationId);
    w.gates.linkCurrent = id => rows.linkCurrent(id, w.accounts);
    const held = check => {
      for (const change of [
        () => w.run('INSERT INTO stop_suspensions VALUES (?, ?, ?, ?)', operationId, iso(START), 'stopped', 'TEST'),
        () => w.run("UPDATE operations SET state=json_set(state, '$.protocol.sellerSuspension', json('{}')) WHERE id=?", operationId),
        () => w.run("UPDATE wallets SET link_challenge_id='next' WHERE address=?", w.wallet.address),
        () => w.run('DELETE FROM purchase_session_recovery WHERE operation_id=?', operationId),
      ]) rollback(w, () => { change(); check(); });
    };
    const l = laneToCheck;
    l.send(l.bind);
    held(() => l.refuse(l.signature));
    l.send(l.signature);
    w.api.recordLease({ access: l.access, leaseId: l.leaseId });
    held(() => l.refuse(confirm(tx)));
    const confirming = l.callback(l.send(confirm(tx)));
    held(() => denies(confirming));
    assert.equal(confirming(), true);
    held(() => l.refuse(l.claim(tx.hash)));
    l.send(l.claim(tx.hash));
    held(() => l.refuse(broadcast(tx)));
    const broadcasting = l.callback(l.send(broadcast(tx)));
    held(() => denies(broadcasting));
    assert.equal(broadcasting(), true);
    l.refuse(broadcast(tx), 'already_forwarded');
  }
});
