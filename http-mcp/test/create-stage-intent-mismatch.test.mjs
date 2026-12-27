// An IntentMismatch thrown before the wallet is asked stays a refusal; one thrown after the wallet was asked counts as unknown and is read back.
import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { createEffectLane, createStage5 } from '../public/portal-intent/create-stage.mjs';
import { IntentMismatch, buildIntent } from '../public/portal-intent/intent.mjs';
import { sameWireProfile } from '../public/portal/seller-session-delegation.mjs';
import { createDescriptorStore } from '../public/portal/agreement-create-descriptor.mjs';
import { PURPOSES, renderChallengeMessage } from '../src/wallet/challenges.mjs';
import { createFakeIndexedDb } from './helpers/indexeddb-double.mjs';
import { now as NOW, purchase } from './helpers/tp1-create-content.mjs';

const ORIGIN = 'https://portal.example', AGREEMENT = 'cd'.repeat(32), JOURNAL = 'J'.repeat(43);
const RELAY = { capability: 'R'.repeat(43), expiresAt: '2026-10-27T12:00:00.000Z' };
const input = purchase(sameWireProfile), intent = await buildIntent(input);
const PURCHASE = input.view.id, NONCE = 1;
const fullView = () => ({ id: PURCHASE, status: 'agreement_pending', termsHash: input.view.termsHash, evidence: {}, terms: structuredClone(input.view.terms) });

function world({ arm, cover, request, history = true, feeCeilingOs = intent.fees.perWriteOs } = {}) {
  const posts = [], idb = createFakeIndexedDb();
  let views = 0, unbound = 0;
  const requestText = canonicalize({ kind: 'devnet-agreement-storage-create', transaction: { content: { nonce: NONCE } } });
  const requestHash = sha256Hex(requestText);
  const delivery = { id: 'd'.repeat(22), state: 'issued', requestHash, feeCeilingOs, retirement: null };
  const expiresAt = new Date(NOW + 60_000).toISOString();
  const served = {
    challengeId: `chl_${'c'.repeat(16)}`,
    expiresAt,
    delivery,
    message: renderChallengeMessage({
      origin: ORIGIN, purpose: PURPOSES.AGREEMENT_CREATE_CLAIM, address: intent.wallet, nonce: 'n'.repeat(22),
      issuedAt: new Date(NOW).toISOString(), expiresAt,
      binding: { operation: intent.purchase, 'terms-hash': intent.termsHash, 'agreement-hash': AGREEMENT, start: intent.record,
        delivery: delivery.id, 'request-hash': requestHash, 'delivery-expires': String(intent.expiresAt), account: intent.account },
    }),
  };
  const claimed = {
    delivery: { id: delivery.id, state: 'claimed', requestHash, kind: 'agreement-create', feeCeilingOs },
    request: Buffer.from(requestText).toString('base64'),
    journalCapability: JOURNAL,
    relayAccess: { ...RELAY },
  };
  const answers = {
    challenge: () => ({ status: 200, json: served }),
    claim: () => ({ status: 200, json: claimed }),
    result: () => ({ status: 200, json: { recorded: true, count: 1 } }),
    retire: () => ({ status: 200, json: { retirement: { state: 'pending-retirement' } } }),
  };
  const retired = [];
  const boundedJson = async (url, { body, headers }) => {
    const action = url.split('/').at(-1);
    posts.push(action);
    if (action === 'retire') retired.push({ body: JSON.parse(body), headers });
    const { status, json } = answers[action]();
    return { status, json };
  };
  const session = {
    bindCreateJournal: () => ({ lane: 'lane', unbind() { unbound += 1; } }),
    setRelayAccess() {},
    request: async () => (request ? request() : { success: true, data: { hash: 'ab'.repeat(32), nonce: NONCE }, error: null }),
  };
  if (history) session.readCreateHistory = async id => ({ lane: createEffectLane(id), identity: null, hash: null, records: [] });
  const gate = {
    checkedClaimContext: () => Object.freeze({ intent, agreementHash: AGREEMENT }),
    signCreateClaim: async (_given, { submit }) => ({ submitted: await submit('signature') }),
    expectAgreementCreate: () => arm?.(),
    coverCreate: (s) => {
      if (cover) return cover(s);
      return { request: (args, opts) => s.request(args, opts) };
    },
    openReadbackOnly() { throw new Error('unexpected openReadbackOnly'); },
  };
  const run = () => createStage5({ descriptors: createDescriptorStore({ indexedDB: idb }), makeJournal: () => ({}), boundedJson, session, now: () => NOW })({
    id: PURCHASE, token: 'token', address: intent.wallet, gate, api: async () => { views += 1; return fullView(); }, origin: ORIGIN,
    start: { intent: { id: intent.record, expiresAt: input.start.intent.expiresAt } },
  });
  return { run, posts, retired, views: () => views, unbound: () => unbound };
}

test('IntentMismatch thrown before the wallet is asked stays a refusal', async () => {
  for (const [label, over] of [
    ['expectAgreementCreate', { arm: () => { throw new IntentMismatch('expiry', 'expired'); } }],
    ['coverCreate', { cover: () => { throw new IntentMismatch('step', 'already used'); } }],
    ['inside coverCreate wrapper before provider.request', { cover: () => ({ request: async () => { throw new IntentMismatch('fee', 'over ceiling'); } }) }],
  ]) {
    const w = world(over);
    const out = await w.run();
    assert.deepEqual(out, { kind: 'create', outcome: 'refused', code: 'intent_mismatch', view: fullView() }, label);
    assert.deepEqual([w.views(), w.unbound(), w.posts], [1, 1, ['challenge', 'claim', 'retire']], label);
    assert.deepEqual(w.retired, [{ body: { token: 'token', hash: null, history: [] }, headers: { 'content-type': 'application/json', 'x-dacs-create-journal': JOURNAL } }], label);
    const unreadable = world({ ...over, history: false });
    assert.deepEqual(await unreadable.run(), out, label);
    assert.deepEqual([unreadable.views(), unreadable.unbound(), unreadable.posts], [1, 1, ['challenge', 'claim']], label);
  }
});

test('IntentMismatch thrown after the wallet is asked counts as unknown and is read back, regardless of error text', async () => {
  // Even with a message saying "Nothing was signed", once session.request ran the outcome is unknown.
  const w = world({ request: () => { throw new IntentMismatch('step', 'the wallet was asked for a broadcast claim signature outside the Agreement record\'s broadcast phase'); } });
  const out = await w.run();
  assert.deepEqual(out, { kind: 'create', outcome: 'unknown', code: 'outcome_unknown', view: fullView() });
  assert.deepEqual([w.views(), w.unbound(), w.posts.includes('result'), w.posts.includes('retire')], [1, 1, false, false]);
});
