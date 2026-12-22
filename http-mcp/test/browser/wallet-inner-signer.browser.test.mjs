import test from 'node:test';
import assert from 'node:assert/strict';
import { messages } from '../helpers/tp1-messages.mjs';
import { createWorld } from '../helpers/effect-boundary-doubles.mjs';
import { settle } from '../helpers/wallet-fence-doubles.mjs';
import { txSignatureText } from '../../public/portal/embedded-wallet/tx-signature.mjs';
import { SELLER_SESSION_DELEGATION_PREFIX } from '../../public/portal/seller-session-delegation.mjs';

test('identity lookup repeats authority, approval, stop and wallet checks at the primitive', async (t) => {
  const w = await messages(t);
  for (const purpose of ['account-login', 'link-wallet', 'approval']) {
    w.effect.operationId = 'purchase';
    const sign = () => purpose === 'approval' ? w.sign() : w.call('sign', w.challenge(purpose));
    assert.equal(w.demos.rpc_url, null);
    assert.equal((await sign()).success, true);
    for (const [code, change] of [
      ['writes_stopped', () => { w.stop = () => Response.json({ stopped: true }); }],
      ['tp1_authority_failed', () => { w.authority = () => Response.json({ error: 'tp1_authority_failed' }, { status: 409 }); }],
      ['tp1_local_binding_changed', () => { w.demos.rpc_url = w.profile.rpcUrl; }],
      ...['', 'broken', 'https://other.invalid'].map((url) => ['tp1_local_binding_invalid', () => { w.demos.rpc_url = url; }]),
      ['locked', () => w.session.lock()],
    ]) {
      await w.reload();
      w.stop = w.authority = undefined;
      w.effect.operationId = code;
      const crypto = w.demos.crypto, lookup = crypto.getIdentity.bind(crypto);
      crypto.getIdentity = async (...args) => { const identity = await lookup(...args); change(); return identity; };
      const count = w.signatures.length;
      const answer = await sign();
      assert.equal(answer.error?.code, code, purpose + JSON.stringify(answer));
      assert.equal(w.signatures.length, count);
    }
    await w.reload();
  }
  w.stops = 0;
  let live = true;
  w.stop = (n) => { if (n === 3) live = false; };
  assert.equal((await w.sign({ approval: () => live || 'approval_consumed' })).error.code, 'approval_consumed');
  w.stop = undefined;
  const refused = await w.sign({ approvalRefresh: () => { throw Error('private'); } });
  assert.equal(refused.error.code, 'approval_consumed');
  assert.ok(!JSON.stringify(refused).includes('private'));
  assert.deepEqual([w.signatures.length, w.sent.length], [3, 1]);
});

test('approval and claim signatures commit before their one submission', async (t) => {
  for (const purpose of ['approval', 'create-claim']) await t.test(purpose, async (t) => {
    const w = await messages(t, purpose);
    const answer = await w.sign({ submit(signature) {
      assert.deepEqual(w.rows().map((r) => r.kind), ['signed', 'dispatch-started']);
      assert.equal(Buffer.from(w.rows()[0].bytes).toString('hex'), signature);
      return 'done';
    } });
    assert.equal(answer.data?.submitted, 'done');
    assert.equal(w.rows().at(-1).kind, 'dispatch-acknowledged');
  });
});

test('failed or interrupted approval and claim commits submit nothing', async (t) => {
  for (const purpose of ['approval', 'create-claim']) await t.test(purpose, async (t) => {
    const w = await messages(t, purpose), signed = (rows) => rows[0]?.kind === 'signed';
    w.indexedDB.abortAt(signed, Error('disk full'));
    assert.equal((await w.sign()).error.code, 'eb_persist_failed');
    assert.deepEqual(w.rows(), []);
    await w.reload();
    w.indexedDB.cutAt(signed, 'before');
    void w.sign();
    while (!w.indexedDB.dead) await settle();
    await w.reload();
    assert.deepEqual(w.rows(), []);
    assert.deepEqual(w.sent, []);
    assert.equal(w.signatures.length, 2);
  });
});

async function adapter() {
  const { createInnerSigner } = await import('../../public/portal/embedded-wallet/inner-signer.mjs');
  const signer = createInnerSigner({ profile: 'testnet-tp1' }), calls = [];
  const result = { signature: new Uint8Array(64).fill(13) };
  const demos = { crypto: { sign(...args) { calls.push(args); return result; } } };
  signer.install(demos);
  return { signer, calls, demos, result, createInnerSigner };
}

const hash = 'a'.repeat(64);
async function transaction({ permitted = hash, offered = hash, check = () => true, algorithm = 'ed25519', dual = false, code }) {
  const { signer, calls, demos, result } = await adapter(), world = createWorld();
  const tx = { hash, content: { amount: 1 }, signature: null };
  demos.dual_sign = dual;
  const run = world.runPass({ async sign(handle) {
    signer.armStep({ handle, kind: 'transaction', tx, signatureText: () => permitted, check });
    const got = await demos.crypto.sign(algorithm, new TextEncoder().encode(offered));
    assert.equal(got, result);
    tx.signature = { type: algorithm, data: '0x' + Buffer.from(got.signature).toString('hex') };
  } });
  if (code) {
    await assert.rejects(run, { code });
    assert.equal(calls.length, 0);
  } else {
    await run;
    assert.equal(calls.length, 1);
    assert.deepEqual(world.sent, [new TextEncoder().encode(JSON.stringify(tx))]);
  }
}

test('the inner signer refuses missing arms, unsupported algorithms, wrong bytes and rejected content', async () => {
  const { createInnerSigner, demos, calls } = await adapter();
  assert.throws(() => createInnerSigner({}), TypeError);
  await assert.rejects(demos.crypto.sign('ed25519', new Uint8Array()), { code: 'eb_inner_unarmed' });
  assert.equal(calls.length, 0);
  await transaction({ offered: 'different', code: 'eb_inner_bytes_mismatch' });
  await transaction({ algorithm: 'other', code: 'eb_inner_unsupported' });
  await transaction({ dual: true, code: 'eb_inner_unsupported' });
  await transaction({ check: () => false, code: 'eb_inner_content_mismatch' });
  await transaction({ check: () => 'debit_limit', code: 'debit_limit' });
  await transaction({});
});

test("the inner signer permits only the node-derived transaction text: the bare hash while the fork is explicitly inactive, demos-tx:v1:<chainId>:<hash> once active, nothing when getNetworkInfo is unreadable or malformed, and the persisted artifact equals the runtime's signed object byte for byte", async () => {
  const node = (activated, chainId = 7) => ({ chainId, forks: { signatureDomain: { activated } } });
  for (const answer of [null, 1, {}, { forks: {} }, node(1), node(true, 2 ** 53), node(true, -1), node(true), node(false)]) {
    const permitted = typeof answer?.forks?.signatureDomain?.activated === 'boolean' ? txSignatureText(answer, hash) : null;
    const tagged = 'demos-tx:v1:7:' + hash;
    for (const offered of [hash, tagged]) await transaction({ permitted, offered, code: offered === permitted ? undefined : 'eb_inner_bytes_mismatch' });
  }
});

test("a page cannot arm an RPC-authentication digest; the adapter permits only exact digest bytes inside a live boundary callback", async (t) => {
  const w = await messages(t);
  for (const text of [hash, 'demos-tx:v1:7:' + hash]) assert.equal((await w.call('sign', text)).error.code, 'transaction_preimage_refused');
  assert.equal((await w.call('sign', 'authenticate')).error.code, 'tp1_effect_context_required');
  assert.equal(w.consents.length + w.signatures.length, 0);
  const { signer, demos, calls } = await adapter();
  const { createSessionBoundary } = await import('../../public/portal/embedded-wallet/session-boundary.mjs');
  const boundary = createSessionBoundary({ ...w, innerSigner: signer, liveness: () => true, readStopped: async () => false,
    transportRpcUrl: w.profile.rpcUrl, rpcUrl: () => null, pin: { digest: () => 'pin', refresh: async () => {} } });
  const bytes = Uint8Array.of(1), inCallback = () => boundary.inCallback();
  const sign = (value) => demos.crypto.sign('ed25519', value);
  for (const predicate of [undefined, inCallback]) assert.throws(() => signer.armNested({ bytes, inCallback: predicate }), { code: 'eb_inner_unarmed' });
  await boundary.message({ ...w.effect, lane: w.lane, bytes, identity: { ...w.effect, pinVersion: 'p' },
    sign: (arm) => { arm(); return sign(bytes); }, async submit() {
      signer.armNested({ bytes, inCallback });
      await assert.rejects(sign(Uint8Array.of(2)), { code: 'eb_inner_bytes_mismatch' });
      await assert.rejects(sign(bytes), { code: 'eb_inner_unarmed' });
      signer.armNested({ bytes, inCallback });
      await sign(bytes);
      signer.armNested({ bytes, inCallback });
    } });
  await assert.rejects(sign(bytes), { code: 'eb_inner_unarmed' });
  assert.equal(calls.length, 2);
});

test("under TP-1, the existing native-only storage guard holds non-CREATE content before consent; identity writes and proof payload refuse unsupported", async (t) => {
  const w = await messages(t);
  for (const method of ['addGithubIdentity', 'addTwitterIdentity', 'removeWeb2Identity', 'getWeb2IdentityProofPayload']) {
    assert.equal((await w.session.request({ method, params: [] })).error.code, 'unsupported');
  }
  assert.equal((await w.call('sendTransaction', { content: { type: 'storageProgram' } })).error.code, 'held_for_review');
  assert.equal(w.consents.length + w.signatures.length, 0);
  assert.deepEqual(w.requests, []);
});

test('a pinned wallet signs the identity, delegation and Agreement messages as their exact bytes, once each after consent', async (t) => {
  for (const [purpose, text] of [
    ['identity-presentation', 'dacs-bundle-presentation:v1:' + hash],
    ['delegation', SELLER_SESSION_DELEGATION_PREFIX + '{"version":"1"}'],
    ['agreement', 'dacs-payee-bound-agreement:v1:' + hash],
  ]) await t.test(purpose, async (t) => {
    const w = await messages(t, purpose);
    const answer = await w.sign({}, text);
    assert.equal(answer.data?.submitted, 'accepted', JSON.stringify(answer));
    assert.deepEqual(w.consents.map((request) => request.message), [text]);
    assert.deepEqual(w.signatures.map(([algorithm, bytes]) => [algorithm, Buffer.from(bytes).toString()]), [['ed25519', text]]);
    assert.deepEqual(w.sent, [answer.data.signature]);
  });
});

test("through the real runtime the signed record holds the 64 signature bytes of a message and the UTF-8 JSON of the signed transaction, while the runtime and the page receive the primitive's own result", async (t) => {
  const w = await messages(t);
  const result = await w.sign();
  assert.equal(w.received, w.result);
  assert.equal(w.rows()[0].bytes.length, 64);
  assert.equal(Buffer.from(w.rows()[0].bytes).toString('hex'), result.data.signature);
  w.badResult = { signature: new Uint8Array(63) };
  assert.equal((await w.sign({ operationId: 'bad' })).error.code, 'eb_signed_bytes_invalid');
  assert.deepEqual(w.indexedDB.committedRecords(w.lane.replace('purchase', 'bad')), []);
});
