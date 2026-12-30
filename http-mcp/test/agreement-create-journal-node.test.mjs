// Node-runnable verification of the Agreement CREATE purchase journal adapter,
// session dynamic binding, three-hop nested locks, pre-sign size checks,
// canonical readback, concurrent-pass single-signature guarantee, and installed
// client bridge finish transition over the real mounted server routes.
import { createEffect } from './helpers/wallet-check.mjs';
import './helpers/lift-purchase-hold.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAnsweringNode, createDirectDriver, createSdkWalletSession, EmbeddedWalletError } from './helpers/create-journal-driver.mjs';

const [
  { canonicalize, compositeVerificationAddress, createFixedPriceAgreementSigningPlan, sha256Hex },
  { bindTp1Profile, TESTNET_PROFILE_TP1, TP1_APPROVED_IDENTITY_RECORD },
  { DEVNET_AGREEMENT_KIND, DEVNET_AGREEMENT_PROFILE, PAID_WRITE_FEE_CEILING_OS },
  { createNodeTransportOwner, createNodeWalletSession },
  { createPurchaseWalletBridge },
  { openDurableWalletJournal },
  { AGREEMENT_CREATE_FINISH_HEADROOM_BYTES, AGREEMENT_CREATE_JOURNAL_MAX_BYTES },
  { createAgreementCreateJournal },
  { boundedJson },
  { canonicalValue, utf8Length },
  { createStage5 },
  { createIntentGate },
  { walletLane },
  { default: c0 },
  { largeAgreement, signedAgreement, party: makeParty },
  { createFakeIndexedDb },
  { pageFetch, startLoopbackHttpsProxy },
  { CookieJar },
  { transport: tp1Transport },
  { HOUR },
  { createFakeClock, createFakeLocks },
  { Demos, validateMnemonic },
  { saveRow },
] = await Promise.all([
  import('@kynesyslabs/dacs'),
  import('@kynesyslabs/dacs/wire'),
  import('@kynesyslabs/dacs-client'),
  import('@kynesyslabs/dacs-client/node-wallet'),
  import('@kynesyslabs/dacs-client/purchase/wallet-bridge'),
  import('@kynesyslabs/dacs-client/wallet/durable-journal'),
  import('../public/portal/agreement-create-limits.mjs'),
  import('../public/portal/agreement-create-journal.mjs'),
  import('../public/portal/embedded-wallet/bounded-http.mjs'),
  import('../public/portal/embedded-wallet/canonical-value.mjs'),
  import('../public/portal-intent/create-stage.mjs'),
  import('../public/portal-intent/gate.mjs'),
  import('../src/portal/agreement-create-lane.mjs'),
  import('./fixtures/c0-agreement.json', { with: { type: 'json' } }),
  import('./helpers/create-evidence-world.mjs'),
  import('./helpers/indexeddb-double.mjs'),
  import('./helpers/loopback-https-proxy.mjs'),
  import('./helpers/oauth.mjs'),
  import('./helpers/portal-tp1.mjs'),
  import('./helpers/relay-world.mjs'),
  import('./helpers/wallet-fence-doubles.mjs'),
  import('../public/portal/embedded-wallet/demos-runtime.mjs'),
  import('./helpers/switch-on-world.mjs'),
]);

const CHAIN = TP1_APPROVED_IDENTITY_RECORD.chainIdentity;
const NETWORK = TP1_APPROVED_IDENTITY_RECORD.network;
const REPLY_MAX_BYTES = AGREEMENT_CREATE_JOURNAL_MAX_BYTES + AGREEMENT_CREATE_FINISH_HEADROOM_BYTES + 26;
const TEST_PHRASE = Array(11).fill('abandon').concat('about').join(' ');

// Reorders top-level and nested object keys in reverse except `signedTransaction.content`,
// which must keep its signed key order so hash and signature remain valid over the readback.
function reverseKeys(value, keep = false) {
  if (keep || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((item) => reverseKeys(item, false));
  return Object.fromEntries(Object.keys(value).reverse().map((k) => [
    k,
    k === 'signedTransaction' && value[k] && typeof value[k] === 'object'
      ? Object.fromEntries(Object.keys(value[k]).reverse().map((sk) => [sk, reverseKeys(value[k][sk], sk === 'content')]))
      : reverseKeys(value[k], false),
  ]));
}

// A well-formed TP-1 CREATE request with a 24 KiB worst-case Agreement and a publication label of the caller's length.
async function buildLargeCreateRequest(d, authority, { lineBreaks = 0 } = {}) {
  const buyerDemos = new Demos();
  await buyerDemos.connectWallet(d.mnemonic, { algorithm: 'ed25519' });
  const sellerDemos = new Demos();
  await sellerDemos.connectWallet(sellerDemos.newMnemonic(256), { algorithm: 'ed25519' });
  const buyerDid = `did:demos:agent:${d.address.slice(2)}`;
  const sellerDid = `did:demos:agent:${sellerDemos.getAddress().slice(2)}`;
  const jobId = '1'.repeat(26);
  const scope = {
    payeeBoundAgreementVersion: '1',
    derivedFromPattern: 'fixed-price',
    jobId,
    parties: [
      { role: 'buyer', primaryClaim: buyerDid },
      { role: 'seller', primaryClaim: sellerDid },
    ],
    terms: {
      price: { currency: 'DEM' },
      rail: { railId: 'demos-native:DEM', railVersion: 1 },
      payoutBindings: [{ payeeAddress: sellerDemos.getAddress(), phaseIndex: 2, railId: 'demos-native:DEM' }],
    },
  };
  const sigPlaceholders = scope.parties.map(({ primaryClaim }) => ({ party: primaryClaim, algorithm: 'ed25519', value: 'x'.repeat(86) }));
  scope[''] = '';
  const remArt = 24 * 1024 - utf8Length(canonicalize({ ...scope, signatures: sigPlaceholders }));
  // A quote and a line break take two bytes each in the artifact; the strings that hold it escape a quote further.
  scope[''] = '\n'.repeat(lineBreaks) + '"'.repeat(Math.floor(remArt / 2) - lineBreaks) + 'x'.repeat(remArt % 2);
  const chash = sha256Hex(canonicalize(scope));
  const agreeMsg = `dacs-payee-bound-agreement:v1:${chash}`;
  const [bs, ss] = await Promise.all([
    buyerDemos.signMessage(agreeMsg, { algorithm: 'ed25519', raw: true }),
    sellerDemos.signMessage(agreeMsg, { algorithm: 'ed25519', raw: true }),
  ]);
  const overArtifact = {
    ...scope,
    signatures: [
      { party: buyerDid, algorithm: 'ed25519', value: Buffer.from(bs.data.replace(/^0x/, ''), 'hex').toString('base64url') },
      { party: sellerDid, algorithm: 'ed25519', value: Buffer.from(ss.data.replace(/^0x/, ''), 'hex').toString('base64url') },
    ],
  };
  const logicalAddress = `dacs3:agreement:${jobId}`;
  const programName = logicalAddress.replaceAll(':', '%3A');
  const nonce = d.node.nonce + 1;
  const to = 'stor-' + sha256Hex(`${d.address}:${programName}:${nonce}:`).slice(0, 40);
  const netBinding = {
    source: 'devnet-agreement-transport/v1',
    bindingVersion: 'dacs-demos-network-binding/v1',
    network: NETWORK,
    chainIdentity: CHAIN,
    pinVersion: TP1_APPROVED_IDENTITY_RECORD.pinVersion,
    endpoint: 'https://node.chain.invalid/',
    transportAuthority: 'tp1-node',
    bindingId: d.transportBinding.bindingId,
    // The label fills the request between the portal 64 KiB cap and the wallet 96 KiB cap.
    settlementPublication: {
      policy: 'dacs-settlement-publication/v1',
      artifactKind: 'SettlementEvidence',
      phase: 'pay-dem',
      railId: 'demos-native:DEM',
      phaseIndex: 2,
      authority,
    },
  };
  const metadata = { logicalAddress, contentHash: chash, envelopeHash: sha256Hex(canonicalize(overArtifact)), artifactKind: 'Agreement', networkBinding: netBinding };
  const op = { operation: 'CREATE_STORAGE_PROGRAM', storageAddress: to, programName, encoding: 'json', data: overArtifact, metadata, acl: { mode: 'public' }, salt: '', storageLocation: 'onchain' };
  const content = { type: 'storageProgram', from: d.address, to, amount: 0, nonce, timestamp: d.clock.now(), network: NETWORK, chainIdentity: CHAIN, data: ['storageProgram', op], transaction_fee: { network_fee: 0, rpc_fee: 0, additional_fee: 0, rpc_address: null } };
  return { kind: DEVNET_AGREEMENT_KIND, profile: DEVNET_AGREEMENT_PROFILE, network: NETWORK, owner: buyerDid, artifactKind: 'Agreement', jobId, logicalAddress, contentHash: chash, envelopeHash: metadata.envelopeHash, transaction: { content, signature: null, hash: '', status: '', blockNumber: null } };
}

test('reordered canonical HTTP readback passes and retained signed bytes are sent once', async (t) => {
  const d = await createDirectDriver(t, { mutateJournalGet: reverseKeys });
  const { id, token, claimed, requestText, feeCeilingOs } = await d.seedAndClaim();

  const adapter = createAgreementCreateJournal({ purchaseId: id, token, journalCapability: claimed.journalCapability, boundedJson });
  const binding = d.session.bindCreateJournal(d.gate.fenceJournal(adapter, EmbeddedWalletError), id);
  let answer;
  try {
    adapter.useLane(binding.lane);
    d.session.setRelayAccess(claimed.relayAccess.capability);
    d.gate.expectAgreementCreate();
    answer = await d.gate.coverCreate(d.session).request(
      { method: 'sendTransaction', params: [JSON.parse(requestText)], effect: { operationId: id } },
      { feeCeilingOs },
    );
  } finally {
    binding.unbind();
  }

  assert.equal(answer.success, true, JSON.stringify({ answer, relay: d.relayRequests, journal: d.journalRequests }));
  assert.equal(d.signEvents.length, 1);
  assert.equal(d.node.broadcasts.length, 1);
  const puts = d.journalRequests.filter((r) => r.op === 'put');
  const gets = d.journalRequests.filter((r) => r.op === 'get');
  assert.equal(puts.length, 2, 'exactly issued and accepted puts');
  assert.ok(gets.length >= 2, 'nonce lane check and post-issue readback');
  assert.equal(binding.lane, walletLane({ network: NETWORK, chainIdentity: CHAIN, address: d.address }));

  // The app's own relay answered every read and each signed phase once, at the page's https origin.
  assert.equal(new URL(d.publicOrigin).protocol, 'https:');
  const signedPhase = ({ method, phase, params }) => (method === 'execute' ? params[0].extra : phase);
  const relayed = d.relayRequests.filter((r) => r.body).map((r) => [signedPhase(JSON.parse(r.body)) ?? 'read', r.status]);
  assert.deepEqual(relayed.filter(([name]) => name !== 'read'),
    [['bind', 200], ['signature', 200], ['confirmTx', 200], ['broadcast', 200], ['broadcastTx', 200], ['release', 403]]);
  const reads = relayed.filter(([name]) => name === 'read');
  assert.ok(reads.length > 0 && reads.every(([, status]) => status === 200), JSON.stringify(reads));
});

test('mutated readback and undefined post-issue readback fail with journal_error and zero broadcasts', async (t) => {
  for (const [label, mutate] of [
    ['changed signed byte', (rec) => { const c = structuredClone(rec); const s = c.signedTransaction.signature.data; c.signedTransaction.signature.data = '0x' + (s[2] === '0' ? '1' : '0') + s.slice(3); return c; }],
    ['changed hash', (rec) => ({ ...structuredClone(rec), hash: '0'.repeat(64) })],
    ['changed nonce', (rec) => ({ ...structuredClone(rec), nonce: rec.nonce + 1 })],
    ['changed approval field', (rec) => { const c = structuredClone(rec); c.approved.logicalAddress = 'dacs3:agreement:other'; return c; }],
  ]) {
    await t.test(label, async (st) => {
      const d = await createDirectDriver(st, { mutateJournalGet: mutate });
      const { id, token, claimed, requestText, feeCeilingOs } = await d.seedAndClaim();
      const adapter = createAgreementCreateJournal({ purchaseId: id, token, journalCapability: claimed.journalCapability, boundedJson });
      const binding = d.session.bindCreateJournal(d.gate.fenceJournal(adapter, EmbeddedWalletError), id);
      let answer;
      try {
        adapter.useLane(binding.lane);
        d.session.setRelayAccess(claimed.relayAccess.capability);
        d.gate.expectAgreementCreate();
        answer = await d.gate.coverCreate(d.session).request(
          { method: 'sendTransaction', params: [JSON.parse(requestText)], effect: { operationId: id } },
          { feeCeilingOs },
        );
      } finally {
        binding.unbind();
      }
      assert.equal(answer.success, false, label);
      assert.equal(answer.error.code, 'outcome_unknown', label);
      assert.equal(answer.error.cause, 'journal_error', label);
      assert.equal(d.node.broadcasts.length, 0, label);
    });
  }

  await t.test('undefined post-issue readback returns journal_error with zero broadcasts', async (st) => {
    const d = await createDirectDriver(st);
    const { id, token, claimed, requestText, feeCeilingOs } = await d.seedAndClaim();
    const adapter = createAgreementCreateJournal({ purchaseId: id, token, journalCapability: claimed.journalCapability, boundedJson });
    let sawPut = false;
    const wrapped = {
      ...adapter,
      async put(lane, record) { sawPut = true; return adapter.put(lane, record); },
      async get(lane) {
        const real = await adapter.get(lane);
        return sawPut ? undefined : real;
      },
    };
    const binding = d.session.bindCreateJournal(d.gate.fenceJournal(wrapped, EmbeddedWalletError), id);
    let answer;
    try {
      adapter.useLane(binding.lane);
      d.session.setRelayAccess(claimed.relayAccess.capability);
      d.gate.expectAgreementCreate();
      answer = await d.gate.coverCreate(d.session).request(
        { method: 'sendTransaction', params: [JSON.parse(requestText)], effect: { operationId: id } },
        { feeCeilingOs },
      );
    } finally {
      binding.unbind();
    }
    assert.equal(answer.success, false);
    assert.equal(answer.error.code, 'outcome_unknown');
    assert.equal(answer.error.cause, 'journal_error');
    assert.equal(d.node.broadcasts.length, 0);
  });
});

test('lane validation, repeat useLane, status mapping, bind lifecycle, nested lock, and concurrent passes sign once', async (t) => {
  const d = await createDirectDriver(t);
  const { id, token, claimed, requestText, feeCeilingOs } = await d.seedAndClaim();

  // Rule 2: purchase journal refused before bind (not_configured), accepted while bound, refused after unbind / lock / another wallet.
  assert.deepEqual(d.session.getWriteProfile().transactionKinds, ['native-send']);
  assert.equal(d.session.getWriteProfile().nativeOnly, true);
  const preBind = await d.session.request({ method: 'sendTransaction', params: [JSON.parse(requestText)], effect: createEffect(id, d.ports.delivery) }, { feeCeilingOs });
  assert.equal(preBind.success, false);
  assert.equal(preBind.error.code, 'not_configured');

  // bindCreateJournal refusal order: invalid_params, unsupported (non-TP-1), locked, journal_bound.
  assert.throws(() => d.session.bindCreateJournal(null, id), { code: 'invalid_params' });
  assert.throws(() => d.session.bindCreateJournal({ get() {}, put() {} }, id), { code: 'invalid_params' });
  const nonTp1 = createSdkWalletSession({ DemosCtor: Demos, validateMnemonic, approve: async () => true });
  await nonTp1.create();
  assert.throws(() => nonTp1.bindCreateJournal({ get() {}, put() {}, withWalletLock() {} }, id), { code: 'unsupported' });
  nonTp1.lock();

  // Adapter pre-useLane refuses not_configured with zero HTTP requests.
  const adapter = createAgreementCreateJournal({ purchaseId: id, token, journalCapability: claimed.journalCapability, boundedJson });
  const beforeReqs = d.journalRequests.length;
  await assert.rejects(() => adapter.get('any'), { code: 'not_configured' });
  await assert.rejects(() => adapter.put('any', {}), { code: 'not_configured' });
  await assert.rejects(() => adapter.withWalletLock('any', () => {}, { handle: {}, journalLock: () => {} }), { code: 'not_configured' });
  assert.equal(d.journalRequests.length, beforeReqs);

  // Bind and check write profile updates dynamically.
  const lockCalls = [];
  const fenced = d.gate.fenceJournal(adapter, EmbeddedWalletError);
  const observingJournal = {
    get: (lane) => fenced.get(lane),
    put: (lane, rec) => fenced.put(lane, rec),
    withWalletLock: (lane, work, step) => {
      lockCalls.push({ lane, hasStep: Boolean(step), hasHandle: Boolean(step?.handle), hasLock: typeof step?.journalLock === 'function' });
      return fenced.withWalletLock(lane, work, step);
    },
  };
  const binding = d.session.bindCreateJournal(observingJournal, id);
  assert.equal(binding.lane, walletLane({ network: NETWORK, chainIdentity: CHAIN, address: d.address }));
  assert.deepEqual(d.session.getWriteProfile().transactionKinds, ['native-send', DEVNET_AGREEMENT_KIND]);
  assert.equal(d.session.getWriteProfile().nativeOnly, false);
  assert.throws(() => d.session.bindCreateJournal(observingJournal, id), { code: 'journal_bound' });

  // First useLane(A), then repeat useLane(B) throws synchronously journal_bound and leaves A usable.
  const laneA = binding.lane;
  const laneB = walletLane({ network: NETWORK, chainIdentity: CHAIN, address: '0x' + '22'.repeat(32) });
  adapter.useLane(laneA);
  assert.throws(() => adapter.useLane(laneB), { code: 'journal_bound' });
  await assert.rejects(() => adapter.get(laneB), { code: 'journal_lane' });
  await assert.rejects(() => adapter.get(JSON.stringify(['create', id])), { code: 'journal_lane' });
  assert.equal(d.journalRequests.length, beforeReqs, 'wrong-lane calls must send zero requests');

  // Missing or malformed lock step refuses tp1_fence_not_owned with zero work calls.
  let workRan = 0;
  for (const badStep of [undefined, null, {}, { handle: {} }, { journalLock: () => {} }]) {
    await assert.rejects(() => adapter.withWalletLock(laneA, () => { workRan++; }, badStep), { code: 'tp1_fence_not_owned' });
  }
  assert.equal(workRan, 0);

  // A live step gets the lane, the work and its own handle.
  const handle = {}, stepLock = async (lane, work, given) => ({ lane, worked: await work(), given });
  const underStep = await adapter.withWalletLock(laneA, () => 'done', { handle, journalLock: stepLock });
  assert.deepEqual([underStep.lane, underStep.worked], [laneA, 'done']);
  assert.strictEqual(underStep.given, handle);

  // Status mapping: 503 journal_locked, 409 evidence_conflict, swapped/malformed -> journal_error.
  for (const [status, body, expectedCode] of [
    [503, { error: 'journal_locked', message: 'secret server detail' }, 'journal_locked'],
    [409, { error: 'evidence_conflict', message: 'secret conflict detail' }, 'evidence_conflict'],
    [503, { error: 'evidence_conflict' }, 'journal_error'],
    [409, { error: 'journal_locked' }, 'journal_error'],
    [500, { error: 'server_error' }, 'journal_error'],
    [200, { wrong: true }, 'journal_error'],
  ]) {
    const mockAdapter = createAgreementCreateJournal({
      purchaseId: id,
      token,
      journalCapability: claimed.journalCapability,
      boundedJson: (url, opts) => boundedJson(url, {
        ...opts,
        fetchImpl: async () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }),
      }),
    });
    mockAdapter.useLane(laneA);
    await assert.rejects(
      () => mockAdapter.get(laneA),
      (err) => err instanceof Error && err.code === expectedCode && !err.message.includes('secret'),
    );
  }

  // A put answer counts only with a true or false `stored` beside its record.
  const answerPut = (body) => {
    const mockAdapter = createAgreementCreateJournal({ purchaseId: id, token, journalCapability: claimed.journalCapability,
      boundedJson: (url, opts) => boundedJson(url, { ...opts, fetchImpl: async () => Response.json(body) }) });
    mockAdapter.useLane(laneA);
    return mockAdapter.put(laneA, { stage: 'broadcast-started' });
  };
  for (const body of [{ record: null, stored: 'true' }, { record: null, stored: 1 }, { record: null, stored: null }, { record: null }, { stored: true }]) {
    await assert.rejects(() => answerPut(body), { code: 'journal_error' }, JSON.stringify(body));
  }
  assert.deepEqual(await answerPut({ record: null, stored: false }), { record: null, stored: false });

  // Two passes at once in one session on the bound journal give ONE signature, not two.
  d.session.setRelayAccess(claimed.relayAccess.capability);
  d.gate.expectAgreementCreate();
  const reqObj = JSON.parse(requestText);
  const covered = d.gate.coverCreate(d.session);
  const [firstPass, secondPass] = await Promise.allSettled([
    covered.request({ method: 'sendTransaction', params: [reqObj], effect: { operationId: id } }, { feeCeilingOs }),
    d.requestDuringCreate({ method: 'sendTransaction', params: [reqObj], effect: createEffect(id, d.ports.delivery) }, { feeCeilingOs }),
  ]);
  assert.equal(firstPass.status, 'fulfilled');
  assert.equal(firstPass.value.success, true, JSON.stringify(firstPass.value));
  assert.equal(d.signEvents.length, 1, 'two concurrent passes must sign once, not twice');
  assert.equal(d.node.broadcasts.length, 1);
  assert.ok(lockCalls.length >= 4 && lockCalls.every((c) => c.lane === laneA && c.hasStep && c.hasHandle && c.hasLock));
  if (secondPass.status === 'fulfilled') assert.equal(secondPass.value.success, false);

  // Original adapter still works for real HTTP get on laneA after repeat useLane(B) refusal.
  const readBack = await adapter.get(laneA);
  assert.equal(readBack.hash, d.node.broadcasts[0].hash);

  // After unbind, refused not_configured again; stale unbind does not disturb a newer binding.
  binding.unbind();
  assert.deepEqual(d.session.getWriteProfile().transactionKinds, ['native-send']);
  const afterUnbind = await d.session.request({ method: 'sendTransaction', params: [reqObj], effect: createEffect(id, d.ports.delivery) }, { feeCeilingOs });
  assert.equal(afterUnbind.success, false);
  assert.equal(afterUnbind.error.code, 'not_configured');

  const binding2 = d.session.bindCreateJournal(observingJournal, id);
  binding.unbind(); // stale unbind
  assert.deepEqual(d.session.getWriteProfile().transactionKinds, ['native-send', DEVNET_AGREEMENT_KIND]);

  // Opening another wallet clears the binding (refuses not_configured for the new wallet).
  const otherMnemonic = new Demos().newMnemonic(256);
  await d.session.importMnemonic(otherMnemonic);
  assert.deepEqual(d.session.getWriteProfile().transactionKinds, ['native-send']);
  binding2.unbind();

  // lock() clears binding and refuses bindCreateJournal with locked.
  const binding3 = d.session.bindCreateJournal(observingJournal, id);
  assert.deepEqual(d.session.getWriteProfile().transactionKinds, ['native-send', DEVNET_AGREEMENT_KIND]);
  d.session.lock();
  assert.throws(() => d.session.bindCreateJournal(observingJournal, id), { code: 'locked' });
  assert.deepEqual(d.session.getWriteProfile().transactionKinds, ['native-send']);
  binding3.unbind();
});

test('issued put, readback get and accepted put each carry the live send handle, locked-work errors pass through, and non-anchor writes ignore bound journal', async (t) => {
  const d = await createDirectDriver(t);
  const { id, token, claimed, requestText, feeCeilingOs } = await d.seedAndClaim();
  const adapter = createAgreementCreateJournal({ purchaseId: id, token, journalCapability: claimed.journalCapability, boundedJson });
  const fenced = d.gate.fenceJournal(adapter, EmbeddedWalletError);
  const hops = [];
  const recorder = {
    get: (lane) => fenced.get(lane),
    put: (lane, rec) => fenced.put(lane, rec),
    withWalletLock: (lane, work, step) => {
      const idx = hops.length;
      const entry = { idx, handle: step?.handle, ops: [] };
      hops.push(entry);
      return fenced.withWalletLock(lane, async () => {
        const res = await work();
        return res;
      }, step);
    },
  };
  // Track which journal op ran inside each withWalletLock hop.
  const origGet = recorder.get, origPut = recorder.put;
  recorder.get = (lane) => { hops.at(-1)?.ops.push('get'); return origGet(lane); };
  recorder.put = (lane, rec) => { hops.at(-1)?.ops.push(`put:${rec.stage}`); return origPut(lane, rec); };

  const binding = d.session.bindCreateJournal(recorder, id);
  let answer;
  try {
    adapter.useLane(binding.lane);
    d.session.setRelayAccess(claimed.relayAccess.capability);
    d.gate.expectAgreementCreate();
    answer = await d.gate.coverCreate(d.session).request(
      { method: 'sendTransaction', params: [JSON.parse(requestText)], effect: { operationId: id } },
      { feeCeilingOs },
    );
  } finally {
    binding.unbind();
  }

  assert.equal(answer.success, true, JSON.stringify({ answer, relay: d.relayRequests, journal: d.journalRequests }));
  // Hop 0: sign-phase nonce lane check; Hops 1, 2, 3: issued put, readback get, accepted put.
  assert.equal(hops.length, 4, JSON.stringify(hops.map((h) => h.ops)));
  assert.deepEqual(hops[0].ops, ['get']);
  assert.deepEqual(hops[1].ops, ['put:broadcast-started']);
  assert.deepEqual(hops[2].ops, ['get']);
  assert.deepEqual(hops[3].ops, ['put:broadcast-accepted']);
  const signHandle = hops[0].handle;
  const sendHandle = hops[1].handle;
  assert.ok(signHandle && sendHandle);
  assert.notStrictEqual(sendHandle, signHandle, 'send sites must never reuse the sign handle');
  assert.strictEqual(hops[2].handle, sendHandle, 'readback get uses live send handle');
  assert.strictEqual(hops[3].handle, sendHandle, 'accepted put uses live send handle');

  // Locked-work error passes through unchanged (preserving work refusal code and data),
  // whereas a bound journal refusal maps to EmbeddedWalletError without leaking raw text.
  await t.test('locked work error passes through unchanged and journal refusal maps without leaking raw text', async (st) => {
    const d2 = await createDirectDriver(st);
    const { id: id2, token: tok2, claimed: cl2, requestText: rt2, feeCeilingOs: fee2 } = await d2.seedAndClaim();
    const ad2 = createAgreementCreateJournal({ purchaseId: id2, token: tok2, journalCapability: cl2.journalCapability, boundedJson });
    const pendingHash = 'a'.repeat(64);
    let observedInLock = null, locked = false;
    // The lane is empty at the read before signing starts and holds a record at the read under the wallet lock.
    const j2 = {
      get: async () => (locked ? { stage: 'broadcast-started', hash: pendingHash, nonce: 1 } : undefined),
      put: (l, r) => ad2.put(l, r),
      withWalletLock: async (l, work, step) => ad2.withWalletLock(l, async () => {
        locked = true;
        try { return await work(); } catch (err) { observedInLock = err; throw err; }
      }, step),
    };
    const b2 = d2.session.bindCreateJournal(d2.gate.fenceJournal(j2, EmbeddedWalletError), id2);
    let workRes;
    try {
      ad2.useLane(b2.lane);
      d2.session.setRelayAccess(cl2.relayAccess.capability);
      d2.gate.expectAgreementCreate();
      workRes = await d2.gate.coverCreate(d2.session).request(
        { method: 'sendTransaction', params: [JSON.parse(rt2)], effect: { operationId: id2 } },
        { feeCeilingOs: fee2 },
      );
    } finally {
      b2.unbind();
    }
    assert.equal(workRes.success, false);
    assert.ok(observedInLock instanceof EmbeddedWalletError);
    assert.equal(observedInLock.code, 'outcome_unknown');
    assert.equal(workRes.error.code, 'outcome_unknown', 'work refusal must not be remapped to journal_error');
    assert.equal(workRes.data.hash, pendingHash, 'work refusal data.hash must be preserved');

    // Journal refusal (plain Error with typed code, not EmbeddedWalletError) must be mapped by storeLock without leaking raw text.
    const d3 = await createDirectDriver(st);
    const { id: id3, claimed: cl3, requestText: rt3, feeCeilingOs: fee3 } = await d3.seedAndClaim();
    const rawSecret = 'RAW_INTERNAL_JOURNAL_EXCEPTION_DETAIL_XYZ';
    const j3 = {
      get: async () => undefined,
      put: async () => undefined,
      withWalletLock: async () => { throw Object.assign(new Error(rawSecret), { code: 'tp1_fence_not_owned' }); },
    };
    const b3 = d3.session.bindCreateJournal(d3.gate.fenceJournal(j3, EmbeddedWalletError), id3);
    let journalRes;
    try {
      d3.session.setRelayAccess(cl3.relayAccess.capability);
      d3.gate.expectAgreementCreate();
      journalRes = await d3.gate.coverCreate(d3.session).request(
        { method: 'sendTransaction', params: [JSON.parse(rt3)], effect: { operationId: id3 } },
        { feeCeilingOs: fee3 },
      );
    } finally {
      b3.unbind();
    }
    assert.equal(journalRes.success, false);
    assert.equal(journalRes.error.code, 'tp1_fence_not_owned', 'plain journal error must map to EmbeddedWalletError so typed code survives');
    assert.equal(JSON.stringify(journalRes).includes(rawSecret), false, 'raw error text must never leak into public result');
  });
});

// Another tab of the same wallet: its own session over the shared browser storage and locks.
async function openTab(t, d, { approve = async () => true, locks = d.locks.tab(), indexedDB = d.indexedDB } = {}) {
  const session = createSdkWalletSession({ DemosCtor: d.DriverDemos, validateMnemonic, approve,
    transactionTransport: tp1Transport(d.publicOrigin), indexedDB, locks, clock: createFakeClock() });
  t.after(() => session.lock());
  await session.importMnemonic(d.mnemonic);
  return session;
}

test('a purchase journal read that fails before signing starts leaves the purchase usable', async (t) => {
  const d = await createDirectDriver(t);
  const { id, token, claimed, requestText, feeCeilingOs } = await d.seedAndClaim();
  let failNext = null;
  const adapter = createAgreementCreateJournal({ purchaseId: id, token, journalCapability: claimed.journalCapability,
    boundedJson: (url, opts) => {
      const answer = failNext;
      failNext = null;
      return boundedJson(url, answer ? { ...opts, fetchImpl: answer } : opts);
    } });
  const session = await openTab(t, d);
  const binding = session.bindCreateJournal(adapter, id);
  adapter.useLane(binding.lane);
  session.setRelayAccess(claimed.relayAccess.capability);
  const send = () => session.request({ method: 'sendTransaction', params: [JSON.parse(requestText)], effect: createEffect(id, d.ports.delivery) }, { feeCeilingOs });
  for (const [code, answer] of [
    ['journal_locked', async () => Response.json({ error: 'journal_locked' }, { status: 503 })],
    ['evidence_conflict', async () => Response.json({ error: 'evidence_conflict' }, { status: 409 })],
    ['journal_error', async () => { throw new TypeError('fetch failed'); }],
  ]) {
    failNext = answer;
    const refused = await send();
    assert.equal(refused.success, false, code);
    assert.equal(failNext, null, 'the lane read ran');
    const history = await session.request({ method: 'readEffectHistory', params: [{ lane: refused.data.lane }] });
    assert.deepEqual(history.data.records, [], `${code}: nothing is recorded for this purchase`);
    assert.equal(refused.error.code, code);
    assert.equal(refused.error.message, 'The wallet refused this request. Nothing was sent.', code);
  }
  assert.equal(d.signEvents.length, 0);
  const answer = await send();
  assert.equal(answer.success, true, JSON.stringify(answer));
  assert.equal(d.signEvents.length, 1);
  assert.equal(d.node.broadcasts.length, 1);
});

test('a journal bound for one purchase refuses the CREATE of another before anything is read or signed', async (t) => {
  const d = await createDirectDriver(t);
  const { id, token, claimed, requestText, feeCeilingOs } = await d.seedAndClaim();
  const adapter = createAgreementCreateJournal({ purchaseId: id, token, journalCapability: claimed.journalCapability, boundedJson });
  const session = await openTab(t, d);
  for (const purchaseId of [undefined, null, '', 7]) {
    assert.throws(() => session.bindCreateJournal(adapter, purchaseId), { code: 'invalid_params' }, String(purchaseId));
  }
  const binding = session.bindCreateJournal(adapter, id);
  adapter.useLane(binding.lane);
  session.setRelayAccess(claimed.relayAccess.capability);
  const send = (operationId) => session.request({ method: 'sendTransaction', params: [JSON.parse(requestText)], effect: createEffect(operationId, d.ports.delivery) }, { feeCeilingOs });
  const refused = await send('pur_another');
  assert.equal(refused.success, false);
  assert.equal(refused.error.code, 'not_configured', JSON.stringify(refused));
  assert.equal(d.journalRequests.length, 0);
  assert.equal(d.signEvents.length, 0);
  assert.equal(d.node.broadcasts.length, 0);
  const answer = await send(id);
  assert.equal(answer.success, true, JSON.stringify(answer));
  assert.equal(d.signEvents.length, 1);
});

test('two passes at once in one tab on the bound journal give one signature and one send', async (t) => {
  const d = await createDirectDriver(t);
  const { id, token, claimed, requestText, feeCeilingOs } = await d.seedAndClaim();
  Object.defineProperty(d.node, 'nonce', { get: () => 0, set() {} });
  let approvals = 0;
  const session = await openTab(t, d, { approve: async () => { approvals += 1; return true; } });
  const adapter = createAgreementCreateJournal({ purchaseId: id, token, journalCapability: claimed.journalCapability, boundedJson });
  adapter.useLane(session.bindCreateJournal(adapter, id).lane);
  session.setRelayAccess(claimed.relayAccess.capability);
  const signedBefore = d.innerSignCalls.length;
  const answers = await Promise.all([1, 2].map(() => session.request(
    { method: 'sendTransaction', params: [JSON.parse(requestText)], effect: createEffect(id, d.ports.delivery) }, { feeCeilingOs })));
  assert.equal(d.signEvents.length, 1, JSON.stringify(answers));
  assert.equal(d.innerSignCalls.length - signedBefore, 1);
  assert.equal(d.node.broadcasts.length, 1);
  assert.deepEqual(answers.map((a) => a.success).sort(), [false, true]);
  assert.equal(answers.find((a) => !a.success).error.code, 'busy');
  assert.equal(approvals, 1, 'the second pass is refused before it is shown');
  assert.equal(d.journalRequests.filter((r) => r.op === 'put').length, 2, 'one issued and one accepted put');
});

test('two tabs that both approved the CREATE on the bound journal give one signature and one send', async (t) => {
  const d = await createDirectDriver(t);
  const { id, token, claimed, requestText, feeCeilingOs } = await d.seedAndClaim();
  // The node still answers the nonce from before the send, as a node that lags behind does.
  Object.defineProperty(d.node, 'nonce', { get: () => 0, set() {} });
  let approvals = 0, bothApproved;
  const both = new Promise((resolve) => { bothApproved = resolve; });
  const approve = async () => { if (++approvals === 2) bothApproved(); await both; return true; };
  const tabs = await Promise.all([1, 2].map(async () => {
    const session = await openTab(t, d, { approve });
    const adapter = createAgreementCreateJournal({ purchaseId: id, token, journalCapability: claimed.journalCapability, boundedJson });
    adapter.useLane(session.bindCreateJournal(adapter, id).lane);
    session.setRelayAccess(claimed.relayAccess.capability);
    return session;
  }));
  const signedBefore = d.innerSignCalls.length;
  const answers = await Promise.all(tabs.map((session) => session.request(
    { method: 'sendTransaction', params: [JSON.parse(requestText)], effect: createEffect(id, d.ports.delivery) }, { feeCeilingOs })));
  assert.equal(approvals, 2, 'both tabs passed their opening checks');
  assert.equal(d.signEvents.length, 1, JSON.stringify(answers));
  assert.equal(d.innerSignCalls.length - signedBefore, 1);
  assert.equal(d.node.broadcasts.length, 1);
  assert.deepEqual(answers.map((a) => a.success).sort(), [false, true]);
  const refused = answers.find((a) => !a.success);
  assert.equal(refused.error.code, 'outcome_unknown');
  assert.equal(refused.error.cause, 'eb_lane_not_empty');
  assert.equal(refused.data.hash, d.node.broadcasts[0].hash);
  assert.equal(d.journalRequests.filter((r) => r.op === 'put').length, 2, 'one issued and one accepted put');
});

test('the largest queued CREATE passes the mounted saveKey checks before the wallet signs', async t => {
  // Use the fixture node for confirmation and broadcast only. The server must issue the key record itself.
  const d = await createDirectDriver(t, { relayAnswer: largeRequestRelay() });
  const request = await buildLargeCreateRequest(d, 'TEST-');
  const room = 64 * 1024 - utf8Length(canonicalize(request));
  request.transaction.content.data[1].metadata.networkBinding.settlementPublication.authority += '"'.repeat(Math.floor(room / 2)) + 'x'.repeat(room % 2);
  const { id, token, claimed, requestText, feeCeilingOs } = await d.seedAndClaim({ jobId: request.jobId, request });
  assert.equal(utf8Length(requestText), 64 * 1024);
  assert.equal(requestText, canonicalize(request));
  const session = await openTab(t, d);
  const adapter = createAgreementCreateJournal({ purchaseId: id, token, journalCapability: claimed.journalCapability, boundedJson });
  adapter.useLane(session.bindCreateJournal(adapter, id).lane);
  session.setRelayAccess(claimed.relayAccess.capability);
  const before = d.innerSignCalls.length;
  const answer = await session.request({ method: 'sendTransaction', params: [JSON.parse(requestText)],
    effect: createEffect(id, d.ports.delivery) }, { feeCeilingOs });
  assert.equal(answer.success, true, JSON.stringify(answer.error));
  const saves = d.relayRequests.filter(({ body }) => body && JSON.parse(body).method === 'saveKey');
  assert.deepEqual(saves.map(r => r.status), [200]);
  assert.deepEqual([d.innerSignCalls.length - before, d.node.broadcasts.length], [1, 1]);
  const { hash, content, referenceBlock, leaseId } = JSON.parse(saves[0].body);
  assert.equal(hash, d.node.broadcasts[0].hash);
  assert.deepEqual(content, d.node.broadcasts[0].content);
  const { db } = d.h.app;
  const events = db.prepare("SELECT data FROM operation_events WHERE operation_id = ? AND type = 'web_key_issued_create'").all(id);
  assert.equal(events.length, 1);
  const mark = JSON.parse(events[0].data);
  assert.deepEqual([mark.contentHash, mark.referenceBlock, mark.leaseHash], [hash, referenceBlock, sha256Hex(leaseId)]);
  const key = db.prepare('SELECT tx_hash, reference_block, lease_hash FROM signed_relay_keys WHERE capability_hash = ?').get(mark.capabilityHash);
  assert.deepEqual([key.tx_hash, key.reference_block, key.lease_hash], [hash, referenceBlock, mark.leaseHash]);
});

// The app queues a request of at most 64 KiB, and its relay confirms and sends only the queued one. For a larger request the
// node answers the confirmation and the broadcast, and the broadcast claim gets the lease's own answer again. Every read, the
// binding and the lease stay the app's. Only the wallet-only case above the app's cap needs a simulated key save.
function largeRequestRelay({ oversized = false } = {}) {
  let lease = null;
  return async ({ text, node }, forward) => {
    const body = text && JSON.parse(text);
    if (body.method === 'execute') {
      const answer = await node.fetch('https://node.chain.invalid/', { method: 'POST', body: text });
      return { status: answer.status, headers: { 'content-type': 'application/json' }, body: await answer.text() };
    }
    if (oversized && body.method === 'saveKey') {
      const { lane, leaseId, referenceBlock, content } = body, hash = sha256Hex(JSON.stringify(content));
      return { status: 200, headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ saved: true, hash, content, referenceBlock, lane, leaseHash: sha256Hex(leaseId), validForMs: 60_000 }) };
    }
    if (body.phase === 'broadcast') return lease;
    const answer = await forward();
    if (body.phase === 'signature') lease = answer;
    return answer;
  };
}

test('the largest record whose accepted form fits the journal is sent, and one byte more is refused before signing', async (t) => {
  // The check measures the widest block height and signature form, so the node answers those: then the signed record has the measured size.
  const widest = Number.MAX_SAFE_INTEGER, networkInfo = { chainId: widest, forks: { osDenomination: { activated: true, activationHeight: 0 }, signatureDomain: { activated: true, activationHeight: 0 } } };
  const answers = { getLastBlockNumber: widest, getNetworkInfo: networkInfo };
  const highestBlock = () => {
    const node = createAnsweringNode({ now: () => Date.now() }), answer = node.fetch;
    node.fetch = async (input, init) => {
      const response = init?.body && answers[JSON.parse(init.body).params?.[0]?.message];
      return response ? Response.json({ result: 200, response, require_reply: false, extra: null }) : answer(input, init);
    };
    return node;
  };
  // Each size has its own purchase, since a claimed purchase signs once.
  const run = async (label, { relay, ...shape } = {}) => {
    const d = await createDirectDriver(t, { ...relay, node: highestBlock() });
    const { id, token, claimed, feeCeilingOs } = await d.seedAndClaim();
    const bodies = [];
    let record = null;
    // Keeps the record in memory: the mounted route holds this purchase to the smaller request that was claimed.
    const adapter = createAgreementCreateJournal({ purchaseId: id, token, journalCapability: claimed.journalCapability,
      boundedJson: async (_url, { body }) => {
        const sent = JSON.parse(body);
        if (sent.op === 'get') return { status: 200, json: { record } };
        bodies.push(utf8Length(body));
        record = sent.record;
        return { status: 200, json: { record, stored: true } };
      } });
    const session = await openTab(t, d, { locks: createFakeLocks(), indexedDB: createFakeIndexedDb() });
    adapter.useLane(session.bindCreateJournal(adapter, id).lane);
    session.setRelayAccess(claimed.relayAccess.capability);
    const signed = d.innerSignCalls.length, sent = d.node.broadcasts.length;
    const request = await buildLargeCreateRequest(d, 'TEST-' + label, shape);
    const answer = await session.request({ method: 'sendTransaction', params: [request], effect: createEffect(id, d.ports.delivery) }, { feeCeilingOs });
    return { answer, bodies, signed: d.innerSignCalls.length - signed, sent: d.node.broadcasts.length - sent };
  };
  const fits = await run('"'.repeat(19_436) + 'x', { relay: { relayAnswer: largeRequestRelay({ oversized: true }) }, lineBreaks: 2 });
  assert.equal(fits.answer.success, true, JSON.stringify(fits.answer.error));
  assert.deepEqual(fits.bodies, [AGREEMENT_CREATE_JOURNAL_MAX_BYTES - 1, AGREEMENT_CREATE_JOURNAL_MAX_BYTES]);
  assert.deepEqual([fits.signed, fits.sent], [1, 1]);
  const over = await run('"'.repeat(19_434) + 'x'.repeat(6), { lineBreaks: 1 });
  assert.deepEqual([over.bodies, over.signed, over.sent], [[], 0, 0], 'its accepted form would be one byte too long');
  assert.equal(over.answer.success, false);
  assert.equal(over.answer.error.code, 'journal_envelope_too_large', JSON.stringify(over.answer));
});

test('pre-sign size check, adapter over-limit check, reply cap, and full installed client bridge finish', async (t) => {
  // 1. Adapter over-limit refusal (zero HTTP requests) and reply limit check (541,485).
  let recordedMaxBytes = null;
  let httpCalls = 0;
  const checkAdapter = createAgreementCreateJournal({
    purchaseId: 'pur_size',
    token: 'tok_size',
    journalCapability: 'A'.repeat(43),
    boundedJson: async (url, opts) => {
      recordedMaxBytes = opts.maxBytes;
      httpCalls += 1;
      return { status: 200, json: { record: null } };
    },
  });
  const testLane = walletLane({ network: NETWORK, chainIdentity: CHAIN, address: '0x' + '11'.repeat(32) });
  checkAdapter.useLane(testLane);
  await checkAdapter.get(testLane);
  assert.equal(REPLY_MAX_BYTES, 541_485);
  assert.equal(recordedMaxBytes, REPLY_MAX_BYTES, 'reply maxBytes must equal the full journal reply cap of 541,485 bytes');
  assert.equal(httpCalls, 1);

  const overhead = utf8Length(canonicalValue({ token: 'tok_size', op: 'put', lane: testLane, record: { p: '' } }));
  const overPayload = { p: 'a'.repeat(AGREEMENT_CREATE_JOURNAL_MAX_BYTES - overhead + 1) };
  assert.equal(utf8Length(canonicalValue({ token: 'tok_size', op: 'put', lane: testLane, record: overPayload })), AGREEMENT_CREATE_JOURNAL_MAX_BYTES + 1);
  await assert.rejects(() => checkAdapter.put(testLane, overPayload), { code: 'journal_envelope_too_large' });
  assert.equal(httpCalls, 1, 'adapter over-limit put must send zero HTTP requests');

  // Multibyte UTF-8 over-limit check (2-byte character pushes UTF-8 length over limit while JS .length stays under).
  const multiRecord = { p: 'é'.repeat(Math.ceil((AGREEMENT_CREATE_JOURNAL_MAX_BYTES - overhead + 1) / 2)) };
  assert.ok(canonicalValue({ token: 'tok_size', op: 'put', lane: testLane, record: multiRecord }).length < AGREEMENT_CREATE_JOURNAL_MAX_BYTES);
  assert.ok(utf8Length(canonicalValue({ token: 'tok_size', op: 'put', lane: testLane, record: multiRecord })) > AGREEMENT_CREATE_JOURNAL_MAX_BYTES);
  await assert.rejects(() => checkAdapter.put(testLane, multiRecord), { code: 'journal_envelope_too_large' });
  assert.equal(httpCalls, 1);

  // 2. Pre-sign refusal in sdk-provider before inner signer when candidate record + wrapper exceeds the journal limit.
  await t.test('pre-sign size check refuses journal_envelope_too_large with zero inner signatures and zero puts', async (st) => {
    const d = await createDirectDriver(st);
    const { id, token, claimed, feeCeilingOs } = await d.seedAndClaim();
    const adapter = createAgreementCreateJournal({ purchaseId: id, token, journalCapability: claimed.journalCapability, boundedJson });
    const large = await largeAgreement(false);
    // The candidate issued record + wrapper crosses the journal limit while the request passes the 96 KiB wallet check.
    const overReq = await buildLargeCreateRequest(d, 'TEST-' + '"'.repeat(22_000));

    // Use a session matching the oversized networkBinding (still valid TP-1 pin, real innerSigner, real checkEnvelope).
    const overSession = createSdkWalletSession({
      DemosCtor: d.DriverDemos,
      validateMnemonic,
      approve: async () => true,
      transactionTransport: tp1Transport(d.publicOrigin),
      indexedDB: createFakeIndexedDb(),
      locks: createFakeLocks(),
      clock: createFakeClock(),
    });
    st.after(() => overSession.lock());
    await overSession.importMnemonic(d.mnemonic);
    const bOver = overSession.bindCreateJournal(adapter, id);
    adapter.useLane(bOver.lane);
    overSession.setRelayAccess(claimed.relayAccess.capability);
    const beforeInner = d.innerSignCalls.length;
    const beforeConfirms = d.node.confirms.length;
    const beforePuts = d.journalRequests.filter((r) => r.op === 'put').length;
    const beforeBroadcasts = d.node.broadcasts.length;
    let answer;
    try {
      answer = await overSession.request(
        { method: 'sendTransaction', params: [overReq], effect: createEffect(id, d.ports.delivery) },
        { feeCeilingOs },
      );
    } finally {
      bOver.unbind();
    }
    assert.equal(answer.success, false, JSON.stringify(answer));
    assert.equal(answer.error.code, 'journal_envelope_too_large', JSON.stringify(answer));
    const history = await overSession.request({ method: 'readEffectHistory', params: [{ lane: answer.data.lane }] });
    assert.deepEqual(history.data.records, [], 'signing-started was not saved');
    assert.equal(d.innerSignCalls.length, beforeInner, 'zero inner signatures');
    assert.equal(d.node.confirms.length, beforeConfirms, 'zero confirmations');
    assert.equal(d.journalRequests.filter((r) => r.op === 'put').length, beforePuts, 'zero journal puts');
    assert.equal(d.node.broadcasts.length, beforeBroadcasts, 'zero broadcasts');
    assert.ok(large.record.stage === 'broadcast-started');
  });

  // 3. Real installed client bridge finish: anchor -> browser pass -> resume -> verifyReceipt === 'valid' + restart recovery signs nothing.
  await t.test('installed client bridge finishes on the same lane and restart recovery signs nothing', async (st) => {
    const d = await createDirectDriver(st);
    const jobId = c0.input.jobId;
    const buyerDid = `did:demos:agent:${d.address.slice(2)}`;
    const seller = makeParty('seller');
    const artifact = signedAgreement({ role: 'buyer', address: d.address, primaryClaim: buyerDid, signBytes: (txt) => {
      // Signed by buyer's Demos key via sync fixture? Use a valid client-complete Agreement signed by both parties.
      const s = makeParty('buyer');
      return s.signBytes(txt);
    } }, seller, jobId, 4096, '"');
    // Build a client-valid signed Agreement using the buyer's real key and a fresh seller key.
    const sellerDemos = new Demos();
    await sellerDemos.connectWallet(sellerDemos.newMnemonic(256), { algorithm: 'ed25519' });
    const buyerDemos = new Demos();
    await buyerDemos.connectWallet(d.mnemonic, { algorithm: 'ed25519' });
    const sellerDid = `did:demos:agent:${sellerDemos.getAddress().slice(2)}`;
    const parties = [
      { role: 'buyer', primaryClaim: buyerDid, bundleHash: 'e'.repeat(64), vetRecordRef: { anchor: { kind: 'storage-program', locator: compositeVerificationAddress(jobId, buyerDid) }, contentHash: 'f'.repeat(64) } },
      { role: 'seller', primaryClaim: sellerDid, bundleHash: 'e'.repeat(64), vetRecordRef: { anchor: { kind: 'storage-program', locator: compositeVerificationAddress(jobId, sellerDid) }, contentHash: 'f'.repeat(64) } },
    ];
    const deliverable = { deliverableType: 'storage-program', hash: 'd'.repeat(64), schemaUrl: 'https://schema.invalid/max' };
    const clientDraft = {
      payeeBoundAgreementVersion: '1',
      derivedFromPattern: 'fixed-price',
      jobId,
      listingRef: { listingId: c0.input.verifiedListing.pin.listingId, version: c0.input.verifiedListing.pin.version, contentHash: c0.input.verifiedListing.pin.contentHash },
      generatedAt: c0.input.generatedAt - 1,
      parties,
      terms: {
        deliverable,
        deadline: c0.input.generatedAt - 1 + 3_600_000,
        price: { currency: 'DEM', amount: '2.5' },
        rail: { railId: 'demos-native:DEM', railVersion: 1 },
        payoutBindings: [{ payeeAddress: sellerDemos.getAddress(), phaseIndex: 2, railId: 'demos-native:DEM' }],
      },
    };
    // Fill to 24 KiB with worst-case escaped ASCII before signing.
    const placeholderSigs = parties.map(({ primaryClaim }) => ({ party: primaryClaim, algorithm: 'ed25519', value: 'x'.repeat(86) }));
    const remaining = 24 * 1024 - utf8Length(canonicalize({ ...clientDraft, signatures: placeholderSigs }));
    deliverable.schemaUrl += '"'.repeat(Math.floor(remaining / 2)) + 'x'.repeat(remaining % 2);
    const agreeMsg = `dacs-payee-bound-agreement:v1:${sha256Hex(canonicalize(clientDraft))}`;
    const [bSig, sSig] = await Promise.all([
      buyerDemos.signMessage(agreeMsg, { algorithm: 'ed25519', raw: true }),
      sellerDemos.signMessage(agreeMsg, { algorithm: 'ed25519', raw: true }),
    ]);
    const fullArtifact = {
      ...clientDraft,
      signatures: [
        { party: buyerDid, algorithm: 'ed25519', value: Buffer.from(bSig.data.replace(/^0x/, ''), 'hex').toString('base64url') },
        { party: sellerDid, algorithm: 'ed25519', value: Buffer.from(sSig.data.replace(/^0x/, ''), 'hex').toString('base64url') },
      ],
    };
    assert.equal(utf8Length(canonicalize(fullArtifact)), 24 * 1024);
    assert.ok(artifact);

    // Build source session + bridge over the app's real clientJournal and answering node.
    const srcDir = mkdtempSync(join(tmpdir(), 'bridge-src-'), { mode: 0o700 });
    st.after(() => rmSync(srcDir, { recursive: true, force: true }));
    const owner = createNodeTransportOwner({ endpoint: 'https://node.chain.invalid/', transportAuthority: 'tp1-node', fetchImpl: d.node.fetch });
    st.after(() => owner.close());
    const local = owner.currentLocal();
    const readAuthority = async ({ sessionId, participants }) => ({
      local,
      chainIdentity: CHAIN,
      provenance: 'test-bridge',
      sessionId,
      participants: participants.map((claim) => ({ claim, profile: tp1Binding.profile, modules: TESTNET_PROFILE_TP1.tuple })),
    });
    const tp1Binding = await bindTp1Profile({ record: TP1_APPROVED_IDENTITY_RECORD, local, readAuthority });
    const srcJournal = openDurableWalletJournal({ path: join(srcDir, 'src-journal.sqlite'), mode: 'create', maxValueBytes: AGREEMENT_CREATE_JOURNAL_MAX_BYTES + AGREEMENT_CREATE_FINISH_HEADROOM_BYTES });
    st.after(() => srcJournal.close());
    const keyBuf = new TextEncoder().encode(TEST_PHRASE);
    const srcSession = await createNodeWalletSession({
      admission: { binding: tp1Binding, currentLocal: owner.currentLocal },
      owner,
      journal: srcJournal,
      key: keyBuf,
      approve: async () => false,
      stopped: () => false,
      feeCeilingOs: PAID_WRITE_FEE_CEILING_OS,
      clock: d.clock,
    });
    st.after(async () => { keyBuf.fill(0); await srcSession.close(); });

    // Seed purchase row first so delivery.walletFactoryFor(id) can bind to it.
    const expiresAt = new Date(d.clock.now() + HOUR).toISOString();
    const plan = createFixedPriceAgreementSigningPlan(clientDraft);
    const terms = {
      buyer: { accountId: d.accountId, wallet: d.address },
      seller: { claim: sellerDid, payee: sellerDemos.getAddress() },
      network: NETWORK,
      protocol: { jobId },
    };
    const { operation, handoffToken: token } = d.h.app.services.ops.createIdempotent({
      accountId: d.accountId,
      kind: 'purchase',
      idempotencyKey: `bridge-${jobId}`,
      request: { jobId },
      status: 'agreement_pending',
      terms,
      termsHash: sha256Hex(canonicalize(terms)),
      expiresAt,
      state: { protocol: { stage: 'agreement-signing', planned: { draft: clientDraft, plan } } },
    });
    const opId = operation.id;
    const handoffExpiresAt = new Date(Math.max(d.clock.now(), Date.now()) + HOUR).toISOString();
    d.h.app.db.prepare('UPDATE operations SET handoff_expires_at = ?, job_id = ? WHERE id = ?').run(handoffExpiresAt, jobId, opId);
    saveRow(d.h, { operationId: opId, accountId: d.accountId, wallet: d.address });
    d.h.app.services.switchOn.reserveEffectIds({ operationId: opId, accountId: d.accountId, wallet: d.address, effect: 'agreementSubmit' });

    const bridge = createPurchaseWalletBridge({
      walletFactory: () => ({
        rpcUrl: 'https://node.chain.invalid/',
        network: NETWORK,
        journal: d.clientJournal,
        sourceCapability: srcSession.transport,
        requestWallet: d.ports.delivery.walletFactoryFor(opId),
      }),
    });
    const bridgeInput = {
      writer: buyerDid,
      logicalAddress: `dacs3:agreement:${jobId}`,
      artifactKind: 'Agreement',
      artifact: fullArtifact,
    };
    const anchored = await bridge.anchor(bridgeInput, PAID_WRITE_FEE_CEILING_OS);
    assert.equal(anchored.status, 'indeterminate');
    assert.equal(anchored.code, 'outcome_unknown');

    // Claim delivery through real challenge/claim routes, then run browser pass over real adapter.
    const liveStart = d.ports.starts.issue(d.h.app.services.ops.get(d.accountId, opId), d.address);
    const { status: chStatus, json: served } = await boundedJson(`${d.publicOrigin}/portal/api/purchase/${encodeURIComponent(opId)}/agreement-create/challenge`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: canonicalValue({ token, start: liveStart.id }),
      maxBytes: 4096,
      accept: (j, { status }) => status === 200 && Boolean(j?.challengeId),
    });
    assert.equal(chStatus, 200);
    const claimSig = await buyerDemos.signMessage(served.message, { algorithm: 'ed25519', raw: false });
    const { status: clStatus, json: claimed } = await boundedJson(`${d.publicOrigin}/portal/api/purchase/${encodeURIComponent(opId)}/agreement-create/claim`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: canonicalValue({ token, challengeId: served.challengeId, signature: claimSig.data, feeCeilingOs: served.delivery.feeCeilingOs }),
      maxBytes: 98_304,
      accept: (j, { status }) => status === 200 && j?.delivery?.state === 'claimed',
    });
    assert.equal(clStatus, 200);
    const reqText = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(claimed.request, 'base64'));
    assert.equal(sha256Hex(reqText), claimed.delivery.requestHash);

    // Test helper subclass: sorts tx.content canonically before hashing and signing.
    // Unsorted real Demos.sign() key-order coverage is in test/agreement-create-signed-form.test.mjs.
    const CanonicalDemos = class extends d.DriverDemos {
      async sign(tx, opts) {
        const origSign = this.crypto.sign.bind(this.crypto);
        let hooked = false;
        this.crypto.sign = async (alg, bytes) => {
          if (!hooked && tx.content?.gcr_edits) {
            hooked = true;
            tx.content = JSON.parse(canonicalize(tx.content));
            tx.hash = sha256Hex(JSON.stringify(tx.content));
            bytes = new TextEncoder().encode(tx.hash);
          }
          return origSign(alg, bytes);
        };
        try { return await super.sign(tx, opts); } finally { this.crypto.sign = origSign; }
      }
    };
    const plainSession = createSdkWalletSession({
      DemosCtor: CanonicalDemos,
      validateMnemonic,
      approve: async () => true,
      transactionTransport: tp1Transport(d.publicOrigin),
      indexedDB: createFakeIndexedDb(),
      locks: createFakeLocks(),
      clock: createFakeClock(),
    });
    st.after(() => plainSession.lock());
    await plainSession.importMnemonic(d.mnemonic);
    const adapter = createAgreementCreateJournal({ purchaseId: opId, token, journalCapability: claimed.journalCapability, boundedJson });
    const binding = plainSession.bindCreateJournal(adapter, opId);
    let passAnswer;
    try {
      adapter.useLane(binding.lane);
      plainSession.setRelayAccess(claimed.relayAccess.capability);
      passAnswer = await plainSession.request(
        { method: 'sendTransaction', params: [JSON.parse(reqText)], effect: createEffect(opId, d.ports.delivery) },
        { feeCeilingOs: served.delivery.feeCeilingOs },
      );
    } finally {
      binding.unbind();
    }
    assert.equal(passAnswer.success, true, JSON.stringify(passAnswer));
    assert.equal(d.node.broadcasts.length, 1);
    const sentTx = d.node.broadcasts[0];
    const walletKey = 'sr2/wallet/' + binding.lane;
    const pendingRow = await d.clientJournal.get(walletKey);
    assert.equal(pendingRow.stage, 'sr2-readback-pending');
    assert.equal(pendingRow.hash, sentTx.hash);
    assert.equal(pendingRow.anchorReceipt, undefined);
    assert.equal(pendingRow.observation, undefined);

    // Record source-side issued transfer under devnet/native-transfer/<hash> so sourceSession readback verifies inclusion.
    const observedBinding = await srcSession.transport.observeBinding();
    await srcJournal.put(`devnet/native-transfer/${sentTx.hash}`, {
      stage: 'broadcast-started',
      hash: sentTx.hash,
      nonce: sentTx.content.nonce,
      signedTransaction: sentTx,
      networkBinding: observedBinding,
    });

    // Bridge resume completes verified receipt write on the same wallet key with ZERO new signatures/sends/HTTP puts.
    const putsBeforeResume = d.journalRequests.filter((r) => r.op === 'put').length;
    const signsBeforeResume = d.signEvents.length;
    const resumed = await bridge.resume(bridgeInput);
    assert.equal(resumed.status, 'native-read-visible', JSON.stringify(resumed));
    assert.equal(resumed.plan.stage, 'verified');
    assert.equal(resumed.plan.transactionHash, sentTx.hash);
    assert.equal(d.signEvents.length, signsBeforeResume, 'resume must sign nothing');
    assert.equal(d.node.broadcasts.length, 1, 'resume must broadcast nothing');
    assert.equal(d.journalRequests.filter((r) => r.op === 'put').length, putsBeforeResume, 'no third HTTP put');

    // Independently read finished record from app journal AND via authenticated journal get POST.
    const finishedDirect = await d.clientJournal.get(walletKey);
    const finishedViaHttp = await adapter.get(binding.lane);
    assert.equal(canonicalValue(finishedDirect), canonicalValue(finishedViaHttp));
    assert.equal(finishedDirect.stage, 'broadcast-accepted');
    assert.equal(finishedDirect.observation, 'native-read-visible');
    assert.equal(finishedDirect.anchorReceipt.transactionRef.value, sentTx.hash);
    assert.equal(await bridge.verifyReceipt({ receipt: finishedDirect.anchorReceipt, ...bridgeInput, expectedWriter: buyerDid }), 'valid');

    const issuedLen = utf8Length(canonicalValue({ ...pendingRow, stage: 'broadcast-started' }));
    const finishedLen = utf8Length(canonicalValue(finishedDirect));
    assert.ok(finishedLen - issuedLen <= AGREEMENT_CREATE_FINISH_HEADROOM_BYTES, `growth ${finishedLen - issuedLen} > headroom`);
    assert.ok(finishedLen <= AGREEMENT_CREATE_JOURNAL_MAX_BYTES + AGREEMENT_CREATE_FINISH_HEADROOM_BYTES, `finished ${finishedLen} > storage cap`);

    // Rule 3: after a restart, recovery stage5 signs nothing and sends nothing.
    const dialogs = [];
    const recGate = createIntentGate({ approve: async (r) => { dialogs.push(r); r.onShown?.(); return false; }, now: () => d.clock.now() });
    recGate.attach(plainSession);
    const stage5 = createStage5({ descriptors: {}, makeJournal: () => { throw new Error('must not make journal'); }, boundedJson: () => { throw new Error('must not call http'); }, session: {}, now: () => d.clock.now() });
    const recAns = await stage5({
      id: opId, token, address: d.address, gate: recGate, api: () => { throw new Error('must not call api'); },
      origin: d.publicOrigin, view: {}, start: { intent: { id: liveStart.id, expiresAt }, resume: { kind: 'create-recovery', delivery: { id: claimed.delivery.id, state: 'claimed' } } }, recovery: true,
    });
    assert.equal(recAns.answer, 'readback_only');
    assert.equal(dialogs.length, 1);
    assert.equal(d.signEvents.length, signsBeforeResume, 'recovery after restart signs nothing');
    assert.equal(d.node.broadcasts.length, 1, 'recovery after restart broadcasts nothing');
  });

  // 4. Verify loopback HTTPS proxy helper starts and forwards x-forwarded-proto cleanly.
  await t.test('loopback HTTPS proxy starts with ephemeral TLS material and closes cleanly', async () => {
    const d = await createDirectDriver(t);
    const proxy = await startLoopbackHttpsProxy(d.h.origin);
    try {
      assert.match(proxy.origin, /^https:\/\/127\.0\.0\.1:\d+$/);
      assert.match(proxy.cert, /^-----BEGIN CERTIFICATE-----/);
      // Only a request that trusts this certificate gets an answer.
      assert.equal((await pageFetch(proxy, new CookieJar())('/health')).status, 200);
      await assert.rejects(fetch(`${proxy.origin}/health`), (error) => error.cause?.code === 'DEPTH_ZERO_SELF_SIGNED_CERT');
    } finally {
      await proxy.close();
    }
  });
});
