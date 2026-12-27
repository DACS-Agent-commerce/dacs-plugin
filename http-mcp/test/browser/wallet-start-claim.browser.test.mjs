// The testnet-tp1 wallet with a purchase Start's gate around its SDK class (DACS_INTENT_APPROVAL=on): which operator
// authentications one Agreement CREATE may make, and that a payment outside a Start is not held to them. The session
// module is the one the server serves with the switch on. start.mjs is not loaded: it imports from the served page.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { transactionWallet } from '../helpers/tp1-transaction-wallet.mjs';
import { applyIntentHooks } from '../../src/portal/intent-hooks.mjs';
import { createIntentGate } from '../../public/portal-intent/gate.mjs';
import { OPERATOR_AUTH_TOTAL, TP1_BROADCAST_CLAIM_AUTH_SIGNATURES } from '../../public/portal-intent/intent.mjs';

const portal = new URL('../../public/portal/', import.meta.url);
const served = applyIntentHooks(fileURLToPath(portal)).get('embedded-wallet/sdk-provider.mjs').body.toString()
  .replaceAll("from './", "from '" + new URL('embedded-wallet/', portal).href).replaceAll("from '../", "from '" + portal.href);
const { createSdkWalletSession, EmbeddedWalletError } = await import('data:text/javascript;base64,' + Buffer.from(served).toString('base64'));

const EXPIRES = 600_000;
const RAW = { algorithm: 'ed25519', raw: true };
const DIGEST = 'a'.repeat(64);
const posts = (w) => w.posts.map(({ extra }) => extra);

// A wallet whose SDK class and journal are fenced by a gate, as start.mjs opens it. `signers` lists which of the class's
// signers each authentication used, and `phases` the CREATE phases the gate was asked for.
async function startWallet(t, kind, options = {}) {
  const time = { now: 0 }, dialogs = [], signers = [], phases = [];
  let approve;
  const gate = createIntentGate({ checkSignature: async () => true, approve: (request) => { dialogs.push(request); return approve(request); }, now: () => time.now });
  const w = await transactionWallet(t, kind, { ...options, open(session) {
    ({ approve } = session);
    // The gate cannot check a testnet Agreement at this point of the work, so a CREATE is approved by the wallet's own dialog.
    const opened = createSdkWalletSession({ ...session, approve: kind === 'pay' ? gate.approve : approve,
      DemosCtor: gate.fenceSdk(session.DemosCtor, EmbeddedWalletError), anchorJournal: gate.fenceJournal(session.anchorJournal, EmbeddedWalletError) });
    gate.attach(opened);
    return opened;
  } });
  for (const name of ['signMessage', 'signEffectAuth', 'signClaimAuth']) {
    const sign = w.demos[name];
    w.demos[name] = (...args) => { signers.push(name); return sign.apply(w.demos, args); };
  }
  const { holdSourcePhase } = w.demos;
  w.demos.holdSourcePhase = (phase, init) => { phases.push(phase); return holdSourcePhase.call(w.demos, phase, init); };
  // One approved Start that covers only the Agreement CREATE, and that CREATE's request.
  w.start = async () => {
    const wallet = w.demos.getAddress(), hash = 'c'.repeat(64);
    await gate.open({ purchase: 'purchase', wallet, account: 'account', job: 'job', termsHash: hash, steps: ['agreementCreate'], writes: [{ step: 'agreementCreate', nonce: 1 }],
      profile: 'devnet', fees: { perWriteOs: '4', totalOs: '4' }, listing: { listingId: 'listing', version: 1, contentHash: hash }, anchor: { locator: 'dacs1:listing' },
      seller: { address: wallet, did: 'did:demos:agent:seller' }, price: { amount: '2.5', asset: 'DEM', amountOs: '2500000000' }, identity: { bundleHash: hash, presentedAt: 0 },
      agreement: { deliverable: { deliverableType: 'text', hash }, deadlineAfterMs: 60_000, generatedAt: 0, deadline: 60_000, sellerBundleHash: hash },
      network: { name: 'TEST', rail: 'demos-native:DEM' }, expiresAt: EXPIRES });
    return gate.coverCreate(w.session).request({ method: 'sendTransaction', params: [w.request], effect: w.effect }, w.limits);
  };
  return Object.assign(w, { gate, time, dialogs, signers, phases, claim: () => w.demos.signClaimAuth(DIGEST, RAW) });
}

test('a Start allows one claim signature and stops after a drop', async (t) => {
  await t.test('the CREATE makes the five listed authentications, each with its own signer', async (t) => {
    const w = await startWallet(t, 'create');
    const answer = await w.start();
    assert.equal(answer.success, true, JSON.stringify(answer.error));
    assert.deepEqual(w.signers, ['signMessage', 'signMessage', 'signEffectAuth', 'signClaimAuth', 'signEffectAuth']);
    assert.equal(w.auths.length, OPERATOR_AUTH_TOTAL + TP1_BROADCAST_CLAIM_AUTH_SIGNATURES);
    assert.match(w.dialogs[0].message, /operator RPC auth signatures: 5 on testnet-tp1 and 4 on other profiles\./);
    assert.deepEqual([posts(w), w.sent], [['confirmTx', 'broadcastTx'], w.signed]);
    assert.equal(w.gate.lastRefusal, null);
    await assert.rejects(w.demos.signEffectAuth(DIGEST, RAW), { code: 'eb_effect_outside_stage' });
  });

  await t.test('a claim signature outside the broadcast phase is refused, unsigned', async (t) => {
    for (const when of ['during the bind', 'after the claim']) {
      const w = await startWallet(t, 'create'), { put } = w.journal;
      const refused = async () => { const signed = w.auths.length; await assert.rejects(w.claim(), { field: 'step' }); assert.equal(w.auths.length, signed); };
      let asked = 0;
      if (when === 'during the bind') w.phase = async (phase) => { if (phase === 'bind') { asked++; await refused(); } };
      else w.journal.put = async (key, row) => { if (row.stage === 'broadcast-started') { asked++; await refused(); } return put(key, row); };
      const answer = await w.start();
      assert.deepEqual([answer.success, asked, w.auths.length], [true, 1, 5], when);
      w.restore();
    }
  });

  await t.test('a second claim signature, a drop or an expiry stops the CREATE before its broadcast', async (t) => {
    // The drop and the expiry come while the claim's own signature is being made.
    const during = (change) => ({ extend: (Runtime) => class extends Runtime {
      async signMessage(...args) { const signed = await super.signMessage(...args); if (w.auths.length === 4) change(w); return signed; }
    } });
    let w;
    for (const [name, options, arrange, claims, field] of [
      ['a second claim', {}, () => { w.phase = async (phase) => { if (phase === 'broadcast') await assert.rejects(w.claim(), { code: 'step' }); }; }, 1, 'step'],
      ['a drop', during(() => w.gate.finish()), () => {}, 0, 'superseded'],
      ['an expiry', during(() => { w.time.now = EXPIRES; }), () => {}, 0, 'expiry'],
    ]) {
      w = await startWallet(t, 'create', options);
      arrange();
      const answer = await w.start();
      assert.equal(answer.success, false, name);
      assert.equal(w.gate.lastRefusal?.field, field, name);
      assert.deepEqual([w.auths.length, w.events.filter((event) => event === 'broadcast').length, posts(w)], [4, claims, ['confirmTx']], name);
      assert.equal(w.rows().at(-1).kind, 'broadcast-withheld');
      assert.deepEqual(w.journal.snapshot(), [], 'the CREATE was never issued');
      w.restore();
    }
  });

  await t.test('a claim answered for another binding or lease is not broadcast', async (t) => {
    for (const change of [{ binding: { bindingId: 'c'.repeat(64) } }, { binding: { connectionId: 'other' } }, { leaseId: 'other' }]) {
      const w = await startWallet(t, 'create');
      w.phase = (phase) => (phase === 'broadcast' ? { leaseId: 'lease', ...change, binding: { ...w.observe(), ...change.binding } } : undefined);
      const answer = await w.start();
      assert.deepEqual([answer.success, posts(w), w.auths.length], [false, ['confirmTx'], 4], JSON.stringify(change));
      w.restore();
    }
  });

  await t.test('on another profile the broadcast phase opens no claim', async (t) => {
    const w = await startWallet(t, 'create', { profile: 'devnet-agreement' });
    const claims = [];
    w.phase = async (phase) => { if (phase === 'broadcast') claims.push(await w.claim().then(() => 'signed', (error) => error.field)); };
    const answer = await w.start();
    assert.deepEqual(claims, ['step']);
    assert.equal(answer.success, true, JSON.stringify(answer.error));
    assert.deepEqual([claims.length, w.signers.filter((name) => name !== 'signClaimAuth'), w.auths.length], [1, ['signMessage', 'signMessage'], 2]);
  });
});

test('a native payment in a wallet with Start enabled claims once and broadcasts', async (t) => {
  const w = await startWallet(t, 'pay');
  const answer = await w.send();
  assert.equal(answer.success, true, JSON.stringify(answer.error));
  assert.deepEqual(w.signers, ['signMessage', 'signMessage', 'signEffectAuth', 'signClaimAuth', 'signEffectAuth']);
  assert.deepEqual([w.phases, w.gate.lastRefusal], [[], null], 'no phase of a CREATE is asked for');
  assert.deepEqual(w.dialogs.map(({ method }) => method), ['sendTransaction']);
  assert.equal(w.events.filter((event) => event === 'broadcast').length, 1);
  assert.deepEqual([posts(w), w.sent, answer.data.hash], [['confirmTx', 'broadcastTx'], w.signed, w.signed.hash]);
});
