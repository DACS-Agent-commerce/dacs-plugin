// The approved network record of the client: what the buyer takes from it, and what a purchase signs and sends when the record, the chain or the
// connection is another one. The server, the factory, the adapter, the wallet and the client are real.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createFactoryWorld, forget, observed, settle } from '../helpers/factory-world.mjs';

const { bindTp1Profile, TP1_APPROVED_IDENTITY_RECORD: RECORD } = await import('@kynesyslabs/dacs/wire');
const { createEffectHistoryReader } = await import('@kynesyslabs/dacs-client/wallet/effect-history');
const admission = await import('../../src/admission.mjs');
const { bindStdioTestnet } = await import('../../src/guards.mjs');
const OTHERS = { mainnet: ['pin-mainnet.mjs', 'tp1_identity_record_invalid'], 'self-made': ['pin-self-made.mjs', 'tp1_identity_unapproved'] };
const OTHER_CHAIN = 'e5'.repeat(32), NOTHING = { messages: 0, transactions: 0, confirms: 0, broadcasts: 0, requests: 0 };
const read = result => JSON.parse(result.content[0].text);
/** Run the server in a child whose buyer reads the record of this name. It ends with the test. */
async function askWith(t, name) {
  const env = { ...process.env, NODE_ENV: 'test', DACS_TEST_PIN_RECORD: name }, child = fileURLToPath(new URL('../helpers/pin-child.mjs', import.meta.url));
  delete env.NODE_TEST_CONTEXT;
  const { stdout } = await promisify(execFile)(process.execPath, [child], { env, signal: t.signal, timeout: 120_000 });
  return JSON.parse(stdout);
}
test.beforeEach(forget);

test('mainnet and self-made records and a refused chain reach no signature or send on Start through stdio', async t => {
  for (const [name, [file, code]] of Object.entries(OTHERS)) await t.test(`the buyer reads the ${name} record`, async t => {
    const { TP1_APPROVED_IDENTITY_RECORD: record } = await import(`../fixtures/${file}`), { values, answers } = await askWith(t, name);
    const { network, chainIdentity, pinVersion, provenance: { documentation } } = record;
    assert.deepEqual(values, { network, chainIdentity, pinVersion, blockZeroUnavailable: 'literal-error', documentation }, 'the buyer follows the record it reads');
    const refused = parts => ({ isError: true, parts, links: 0, effects: NOTHING, reserved: 0 });
    const { approved: { code: approvedCode, ...approved }, own: { code: ownCode, ...own } } = answers;
    assert.deepEqual(approved, refused([]), `a node of the approved chain, ${approvedCode}`);
    assert.deepEqual(own, refused(['createKeystoreWalletActions']), `a node of the record's own chain, ${ownCode}`);

    const asked = [], options = { local: { endpoint: 'https://node.example.invalid/', transportAuthority: 'pin-test', connectionId: 'one' }, readAuthority: async () => { asked.push(name); } };
    await assert.rejects(bindTp1Profile({ record, ...options }), { code });
    await assert.rejects(bindStdioTestnet({ record, ...options }), { name: 'TypeError', message: 'binding_options_invalid' });
    assert.deepEqual(asked, [], 'nobody is asked about the chain');
  });
  await t.test('the node answers with another chain', async t => {
    const w = await createFactoryWorld(t);
    w.node.chain = OTHER_CHAIN;
    const call = await w.serverTools(), answer = await call('dacs_buy', w.request);
    assert.deepEqual([answer.isError, read(answer).code], [true, 'testnet_admission_refused']);
    assert.deepEqual([Object.keys(observed.calls), w.links, w.effects(), w.reserved()], [[], [], NOTHING, []]);
  });
});

test('the approved record permits one composed signature and transmission for the order and one for the payment', async t => {
  const w = await createFactoryWorld(t), { adapter } = await w.factory.get(), { network, chainIdentity, pinVersion } = RECORD;
  const { expected } = observed.calls.createApprovalGuard[0].args[0].admission;
  assert.deepEqual([expected.network, expected.chainIdentity, expected.pinVersion], [network, chainIdentity, pinVersion]);
  const { code, value } = await settle(adapter.buy(w.request));
  await Promise.allSettled(w.visits);
  assert.deepEqual([code, value.status, value.outcome.class], [null, 'settled_verified', 'unknown'], JSON.stringify(value));
  const effects = { messages: 13, transactions: 2, confirms: 2, broadcasts: 2, requests: 13 };
  assert.deepEqual([w.links.length, w.effects()], [4, effects]);
  await w.factory.close();
  const records = await w.records(), sent = kind => records.filter(record => record.kind === kind);
  for (const kind of ['create', 'native']) {
    assert.deepEqual(sent(kind).map(({ state }) => state), ['signed', 'confirm-started', 'confirm-acknowledged', 'signed', 'dispatch-started', 'dispatch-acknowledged'], kind);
    assert.equal(new Set(sent(kind).map(({ artifactHash }) => artifactHash)).size, 1, `the ${kind} bytes that were signed are the ones that were sent`);
  }
  assert.deepEqual([...new Set(records.map(record => record.pinVersion))], [pinVersion]);

  // The same files over a node of another chain: no approval, signature or send, and the saved purchase can still be read.
  w.node.chain = OTHER_CHAIN;
  const call = await w.serverTools(), { purchaseId } = value;
  assert.equal(read(await call('dacs_buy', w.request)).code, 'testnet_admission_refused');
  const saved = read(await call('dacs_purchase_status', { purchaseId }));
  assert.deepEqual([saved.purchaseId, saved.status], [purchaseId, 'settled_verified']);
  assert.deepEqual([w.links.length, w.effects()], [4, effects]);
});

/** Run a purchase whose connection closes at one moment, then open the same files over a new connection. */
async function leaveAt(t, when, left) {
  const connection = () => observed.calls.createStepSessionOpener.at(-1).args[0].owner;
  const w = await createFactoryWorld(t, when(() => connection().close())), { adapter } = await w.factory.get(), first = connection().local.connectionId;
  const { code, value } = await settle(adapter.buy(w.request));
  await Promise.allSettled(w.visits);
  assert.deepEqual([code, value?.outcome.code, w.links.length, w.effects()], [null, left.code, left.links, { ...NOTHING, ...left.effects }]);
  await w.factory.close();
  const reserved = w.reserved();
  if (left.kind === 'create') assert.deepEqual(reserved.map(row => row.released), [false, false]);
  const held = (await w.records()).filter(({ kind }) => kind === left.kind);
  assert.deepEqual(held.map(({ state, cause }) => [state, cause?.code]), left.states);
  assert.ok(held[0].bytes, 'the signed bytes are kept');
  const reopened = w.openFactory(), next = await reopened.factory.get();
  assert.notEqual(connection().local.connectionId, first);
  assert.equal((await settle(next.adapter.status(value.purchaseId))).value?.purchaseId, value.purchaseId);
  assert.equal((await settle(next.adapter.buy(w.request))).value?.purchaseId, value.purchaseId);
  await reopened.factory.close();
  assert.deepEqual([w.links.length, w.effects()], [left.links, { ...NOTHING, ...left.effects }], 'the new connection sends nothing of it');
  assert.deepEqual((await w.records()).filter(({ kind }) => kind === left.kind), held);
  assert.deepEqual(w.reserved(), reserved);
}

test('reconnect during a pending signer holds the signed bytes without transmission', async t => {
  await t.test('a message for the seller', t => leaveAt(t, close => ({ onSigned: (kind, count) => { if (kind === 'message' && count === 1) close(); } }),
    { code: 'wallet_signature_refused', links: 1, effects: { messages: 1 }, kind: 'signature', states: [['signed', undefined], ['signed-held', 'transport_closed']] }));
  await t.test('the order, between its check by the node and its send', t => leaveAt(t, close => ({ onNode: event => { if (event === 'confirmTx') close(); } }),
    { code: 'purchase_in_progress', links: 2, effects: { messages: 7, transactions: 1, confirms: 1, requests: 11 }, kind: 'create',
      states: [['signed', undefined], ['confirm-started', undefined], ['confirm-acknowledged', undefined]] }));
});

test('a retired pin remains readable and cannot authorize new egress', async t => {
  const RETIRED = 'dacs-demos-testnet-identity/2026-01-01', met = [], called = [];
  const operation = { operationId: 'an earlier order', lane: 'pin-test', kind: 'create', paidWrite: false, pinVersion: RETIRED };
  const bytes = Buffer.from('bytes signed under a retired pin'), artifact = { ...operation, artifactHash: createHash('sha256').update(bytes).digest('hex') };
  const saved = ['signed', 'signed-held'].map(state => ({ ...artifact, passId: 'p1', state, ...(state === 'signed' ? { bytes: bytes.toString('base64') } : { cause: { code: 'writes_stopped' } }) }));
  /** What the wallet of the running step answers about an operation of the retired pin. */
  async function tryRetired(boundary, journal) {
    for (const record of saved) await journal.withOwnedOrAcquiredLane(record.lane, () => journal.appendUnderLock(record.lane, `eb/${record.lane}/${record.artifactHash}/p1/${record.state}`, record));
    const sign = async () => { called.push('sign'); return bytes; }, send = async () => { called.push('send'); return {}; };
    met.push((await settle(boundary.signPass({ ...operation, operationId: 'a new order' }, sign))).code);
    for (const pinVersion of [RETIRED, RECORD.pinVersion]) met.push((await settle(boundary.dispatchPass({ ...artifact, pinVersion }, send, { explicit: true }))).code);
  }
  observed.change.createStepSessionOpener = (real, inputs) => real({ ...inputs, router: { ...inputs.router, withSession: (boundary, work) => inputs.router.withSession(boundary, async () => {
    if (met.length === 0) await tryRetired(boundary, inputs.durableJournal);
    return work();
  }) } });
  const w = await createFactoryWorld(t, { onSigned: (_kind, _count, world) => { world.raise('STOP in the state folder'); } });
  const { adapter } = await w.factory.get();
  await settle(adapter.buy(w.request));
  assert.deepEqual(met, ['pin_version_retired', 'pin_version_retired', 'pin_version_retired'], 'to sign, to send, and to send under the current pin');
  assert.deepEqual(called, []);
  const { durableJournal } = observed.calls.createStepSessionOpener[0].args[0];
  assert.deepEqual(await createEffectHistoryReader(durableJournal).readOperation(operation), saved);
  assert.equal(w.effects().broadcasts, 0);
});

test('buyer admission derives its values from the approved SDK record', () => {
  const { network, chainIdentity, pinVersion, provenance: { documentation } } = RECORD;
  assert.deepEqual(admission.DEC16_TESTNET, { network, chainIdentity, pinVersion });
  assert.deepEqual(admission.DEC16_BLOCK_ONE_FALLBACK, { blockZeroUnavailable: 'literal-error', documentation });
  assert.ok(Object.isFrozen(admission.DEC16_TESTNET) && Object.isFrozen(admission.DEC16_BLOCK_ONE_FALLBACK));
  assert.equal(Object.hasOwn(admission, 'DEC16_BLOCK_ONE_HASH'), false);
  const folder = new URL('../../src/', import.meta.url);
  for (const name of readdirSync(folder)) {
    const text = readFileSync(new URL(name, folder), 'utf8');
    for (const value of [chainIdentity, pinVersion, documentation]) assert.ok(!text.includes(value), `${name} has a copy of ${value.slice(0, 30)}`);
  }
});

test("the keystore signer's own fence re-observes before signing with the SDK-derived record and refuses a drifted chain", async t => {
  const refused = [null, 'wallet_signature_refused'];
  await t.test('the chain changes after the approval, before the signature', async t => {
    let w, reads = null;
    observed.change.createStepSessionOpener = (real, inputs) => {
      const open = real(inputs);
      return (owner, step) => open(owner, { ...step, async approve(request) {
        const isApproved = await step.approve(request);
        assert.equal(isApproved, true);
        w.node.chain = OTHER_CHAIN;
        reads = w.node.reads;
        return isApproved;
      } });
    };
    w = await createFactoryWorld(t);
    const { adapter } = await w.factory.get(), { code, value } = await settle(adapter.buy(w.request));
    assert.deepEqual([code, value?.outcome.code], refused);
    assert.ok(reads !== null && w.node.reads > reads, 'the node is asked again after the approval');
    assert.deepEqual([w.links.length, w.effects()], [1, NOTHING]);
    await w.factory.close();
    assert.deepEqual(await w.records(), [], 'nothing was signed, so nothing is kept');
  });
  await t.test('the chain changes during the signature', async t => {
    const w = await createFactoryWorld(t, { onSigned: (_kind, _count, world) => { world.node.chain = OTHER_CHAIN; } });
    const { adapter } = await w.factory.get(), { code, value } = await settle(adapter.buy(w.request));
    assert.deepEqual([code, value?.outcome.code, w.links.length, w.effects()], [...refused, 1, { ...NOTHING, messages: 1 }]);
    await w.factory.close();
    assert.deepEqual((await w.records()).map(({ state, cause }) => [state, cause?.code]), [['signed', undefined], ['signed-held', 'tp1_connection_unverified']]);
  });
});
