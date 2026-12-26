// A retained request and the delivery's evidence route over loopback. The page reads an empty lane through the session boundary.
import assert from 'node:assert/strict';
import test from 'node:test';
import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { canonicalize } from '@kynesyslabs/dacs';
import { openDurableWalletJournal } from '@kynesyslabs/dacs-client/wallet/durable-journal';
import { createPurchaseEvidenceRecorder } from '@kynesyslabs/dacs-client/purchase/evidence-recorder';
import { createIntentGate } from '../public/portal-intent/gate.mjs';
import { describeRecovery } from '../public/portal-intent/intent.mjs';
import { createStage5 } from '../public/portal-intent/create-stage.mjs';
import { createDescriptorStore } from '../public/portal/agreement-create-descriptor.mjs';
import { boundedJson } from '../public/portal/embedded-wallet/bounded-http.mjs';
import { createSessionBoundary } from '../public/portal/embedded-wallet/session-boundary.mjs';
import { purchasePathHeld } from '../src/sdk/purchase-hold.mjs';
import { createFakeIndexedDb } from './helpers/indexeddb-double.mjs';
import { createFakeLocks } from './helpers/wallet-fence-doubles.mjs';
import { deliveryWorld, hashOf, signedHistory, SIGNED_HASH } from './helpers/create-delivery-world.mjs';
import { mountEvidence } from './helpers/create-evidence-world.mjs';
import { spentProof } from './helpers/spent-proof.mjs';

const id = 'purchase', token = 'purchase', address = '0x' + 'a1'.repeat(32);
const scope = { agreementHash: 'ab'.repeat(32), approvalRevision: 'start:' + 'cd'.repeat(32) };
const capability = 'J'.repeat(43), deliveryId = 'retained-request';
const path = '/portal/api/purchase/purchase/agreement-create/retire';
const empty = { token, hash: null, history: [] };
const answer = (name, code = null, saved = scope) => ({ kind: 'recovery', answer: name, code, scope: saved, recheck: false });

const message = (...args) => describeRecovery(answer(...args));

async function retained(t, { signed = false, tabs = 1 } = {}) {
  assert.equal(purchasePathHeld(), true);
  const dir = mkdtempSync(join(tmpdir(), 'recovery-'));
  chmodSync(dir, 0o700);
  const journal = openDurableWalletJournal({ path: join(dir, 'records.db'), mode: 'create' });
  const recorder = createPurchaseEvidenceRecorder({ admission: { binding: {}, currentLocal: () => null }, journal });
  const data = new Map(), dbPath = join(dir, 'purchase.db');
  const open = seed => {
    const world = deliveryWorld({ path: dbPath, seed, jobId: '1'.repeat(26), wallet: { address } });
    world.gateState.held = true;
    world.gateState.on = false;
    return world;
  };
  let w = open(true), proof = null;
  t.after(() => { w.close(); journal.close(); rmSync(dir, { recursive: true, force: true }); });
  const request = canonicalize({ ...w.request, transaction: { content: { chainIdentity: 'c1'.repeat(32), nonce: 7, to: 'stor-' + 'a'.repeat(40) } } });
  const expiresAt = new Date(w.clock.now() + 60_000).toISOString();
  const record = { operationId: id, deliveryId, requestHash: hashOf(request), request, kind: w.request.kind,
    ...scope, journalCapability: capability, relayCapabilities: [{ capability: 'R'.repeat(43), expiresAt }], confirmation: null };
  w.db.prepare(`INSERT INTO agreement_create_deliveries
    (delivery_id, operation_id, account_id, wallet, terms_hash, kind, request_bytes, request_hash, fee_ceiling_os, state,
     journal_capability_hash, created_at, claimed_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'claimed', ?, ?, ?)`).run(deliveryId, id, w.load().accountId, address, w.load().termsHash,
    record.kind, Buffer.from(request), record.requestHash, w.feeCeilingOs, hashOf('dacs-create-journal:' + capability), expiresAt, expiresAt);
  const store = () => createDescriptorStore({ indexedDB: createFakeIndexedDb({ data }) });
  await store().commit(record);
  const mount = () => mountEvidence(t, { ...w, recorder, journal, readRequestProof: async () => proof,
    readPurchase: (key, value) => ({ ...w.purchases.portalOperation(key, value), kind: 'purchase' }) });
  const direct = (origin, body) => fetch(origin + path, { method: 'POST', headers: { 'content-type': 'application/json',
    'x-dacs-create-journal': capability }, body: canonicalize(body) }).then(response => response.json());
  await journal.put('sr2/adapter/' + record.requestHash, { stage: 'prepared', nonce: 7, writer: w.request.owner });
  const entries = await journal.entries();
  assert.equal(entries.length, 1);
  if (signed) {
    assert.deepEqual(await direct(await mount(), { token, hash: SIGNED_HASH, history: signedHistory }), { retirement: { state: 'pending-retirement' } });
  }
  w.close();
  w = open(false);
  const origin = await mount(), posts = [], reads = [], dialogs = [];
  const both = Promise.withResolvers();
  const run = async ({ failRemoval = false } = {}) => {
    const indexedDB = createFakeIndexedDb({ data }), locks = createFakeLocks();
    const descriptors = createDescriptorStore({ indexedDB });
    const boundary = createSessionBoundary({ address, indexedDB, locks });
    const stage = createStage5({
      descriptors: failRemoval ? { ...descriptors, remove() { throw new Error('store closed'); } } : descriptors, now: w.clock.now, makeJournal: () => assert.fail('unexpected journal binding'),
      session: { async readCreateHistory(key) {
        const history = await boundary.history(JSON.stringify(['create', key]));
        reads.push(history);
        if (reads.length === tabs) both.resolve();
        if (tabs > 1) await both.promise;
        return history;
      } },
      boundedJson: (url, opts) => {
        assert.ok(reads.length >= tabs);
        posts.push([url, opts.headers['x-dacs-create-journal'], opts.body]);
        return boundedJson(origin + url, opts);
      },
    });
    const gate = createIntentGate({ now: w.clock.now, async approve(prompt) {
      assert.deepEqual([prompt.method, prompt.informationOnly], ['showRecoveryReadback', true]);
      dialogs.push([prompt.message, await descriptors.read(id)]);
      prompt.onShown();
      return true;
    } });
    gate.attach({ getPublicAccount: () => ({ address }), isLocked: () => false, request: () => assert.fail('unexpected wallet request') });
    const result = await stage({ id, token, address, gate, api: () => assert.fail('unexpected view'), origin, recovery: true,
      start: { intent: { expiresAt }, resume: { kind: 'create-recovery', delivery: { id: deliveryId, state: 'claimed' } } } }).finally(both.resolve);
    assert.equal(gate.active, false);
    return result;
  };
  const events = () => w.delivery.events(deliveryId);
  const check = async count => {
    assert.deepEqual(posts, Array(count).fill([path, capability, canonicalize(empty)]));
    assert.deepEqual(reads, Array(count).fill({ lane: '["create","purchase"]', identity: null, hash: null, records: [] }));
    assert.deepEqual(await journal.entries(), entries);
    assert.equal(purchasePathHeld(), true);
  };
  return { run, events, check, dialogs, record, read: () => store().read(id), retry: () => direct(origin, empty),
    state: () => w.delivery.forOperation(id).retirement, prove: () => { proof = spentProof(w.db); } };
}

test('after restart two recoveries show pending and retired, and a repeated request keeps one retirement', async t => {
  const w = await retained(t);
  assert.deepEqual([w.state(), w.events(), await w.read()], [null, [], w.record]);
  assert.deepEqual(await w.run(), answer('pending-retirement'));
  await w.check(1);
  assert.deepEqual([w.state(), await w.read()], ['pending-retirement', w.record]);
  w.prove();
  assert.deepEqual(await w.run(), answer('retired'));
  const saved = w.events();
  assert.deepEqual(saved.map(event => [event.kind, event.body.state]), [['retirement', 'pending'], ['retirement', 'retired']]);
  assert.equal(w.state(), 'retired');
  assert.deepEqual(await w.retry(), { retirement: { state: 'retired' } });
  assert.deepEqual(await w.run(), answer('readback_only', 'descriptor_missing', null));
  assert.deepEqual(w.dialogs, [[message('pending-retirement'), w.record], [message('retired'), null],
    [message('readback_only', 'descriptor_missing', null), null]]);
  assert.deepEqual(w.events(), saved);
  await w.check(2);
});

test('a refused recovery after restart keeps the saved request and delivery events', async t => {
  const w = await retained(t, { signed: true });
  const saved = w.events();
  assert.equal(saved[0].body.hash, SIGNED_HASH);
  w.prove();
  assert.deepEqual(await w.run(), answer('readback_only', 'readback_only'));
  assert.deepEqual(w.dialogs, [[message('readback_only', 'readback_only'), w.record]]);
  assert.deepEqual(await w.read(), w.record);
  assert.deepEqual(w.events(), saved);
  await w.check(1);
});

test('two pages reading the same saved request show one terminal retirement', async t => {
  const w = await retained(t, { tabs: 2 });
  w.prove();
  assert.deepEqual(await Promise.all([w.run(), w.run()]), [answer('retired'), answer('retired')]);
  assert.deepEqual(w.events().map(event => event.body.state), ['pending', 'retired']);
  assert.deepEqual(w.dialogs, [[message('retired'), null], [message('retired'), null]]);
  assert.equal(await w.read(), null);
  await w.check(2);
});

test('a later recovery removes the saved request after an interrupted removal', async t => {
  const w = await retained(t);
  w.prove();
  assert.deepEqual(await w.run({ failRemoval: true }), answer('retired'));
  assert.deepEqual(await w.read(), w.record);
  const saved = w.events();
  assert.deepEqual(await w.run(), answer('retired'));
  assert.deepEqual(w.dialogs, [[message('retired'), w.record], [message('retired'), null]]);
  assert.equal(await w.read(), null);
  assert.deepEqual(w.events(), saved);
  await w.check(2);
});
