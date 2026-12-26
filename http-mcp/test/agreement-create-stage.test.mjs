// The forward Agreement stage over scripted routes and a scripted wallet: the order of its steps, each stop before the wallet is
// asked, the outcome read from each wallet answer, its report and the final read of the purchase. The gate is the real one.
import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { createStage5 } from '../public/portal-intent/create-stage.mjs';
import { approvalRevision } from '../public/portal-intent/effect-context.mjs';
import { renderChallengeMessage, PURPOSES } from '../src/wallet/challenges.mjs';
import { buildIntent, IntentMismatch } from '../public/portal-intent/intent.mjs';
import { sameWireProfile } from '../public/portal/seller-session-delegation.mjs';
import { createDescriptorStore } from '../public/portal/agreement-create-descriptor.mjs';
import { createFakeIndexedDb } from './helpers/indexeddb-double.mjs';
import { now as NOW, purchase } from './helpers/tp1-create-content.mjs';

const ORIGIN = 'https://portal.example', HASH = 'ab'.repeat(32), AGREEMENT = 'cd'.repeat(32);
const input = purchase(sameWireProfile), intent = await buildIntent(input);
const PURCHASE = input.view.id, NONCE = 1;
const fullView = () => ({ id: PURCHASE, status: 'agreement_pending', termsHash: input.view.termsHash, evidence: {}, terms: structuredClone(input.view.terms) });
const RELAY = { capability: 'R'.repeat(43), expiresAt: '2026-10-27T12:00:00.000Z' }, JOURNAL = 'J'.repeat(43);

// One claimed purchase whose routes, wallet and store answer as `over` says. `steps` lists what the stage did, in order.
function world(over = {}) {
  const w = { steps: [], posts: [], views: 0, unbound: 0, wallet: [], now: NOW, idb: createFakeIndexedDb(), ...over };
  w.requestText ??= canonicalize({ kind: 'devnet-agreement-storage-create', transaction: { content: { nonce: NONCE } } });
  w.requestHash ??= sha256Hex(w.requestText);
  const delivery = { id: 'd'.repeat(22), state: 'issued', requestHash: w.requestHash, feeCeilingOs: intent.fees.perWriteOs, retirement: null, ...over.delivery };
  const expiresAt = over.challengeExpiresAt ?? new Date(NOW + 60_000).toISOString();
  const served = { challengeId: `chl_${'c'.repeat(16)}`, expiresAt, delivery, message: renderChallengeMessage({
    origin: ORIGIN, purpose: PURPOSES.AGREEMENT_CREATE_CLAIM, address: intent.wallet, nonce: 'n'.repeat(22), issuedAt: new Date(NOW).toISOString(), expiresAt: String(expiresAt),
    binding: { operation: intent.purchase, 'terms-hash': intent.termsHash, 'agreement-hash': AGREEMENT, start: intent.record, delivery: delivery.id, 'request-hash': delivery.requestHash,
      'delivery-expires': String(over.deliveryExpires ?? intent.expiresAt), account: intent.account } }) };
  const claimed = { delivery: { id: delivery.id, state: 'claimed', requestHash: w.requestHash, kind: 'agreement-create', feeCeilingOs: delivery.feeCeilingOs },
    request: Buffer.from(w.requestText).toString('base64'), journalCapability: JOURNAL, relayAccess: { ...RELAY } };
  const answers = {
    challenge: () => ({ status: 200, json: over.served ? over.served(served) : served }),
    claim: () => ({ status: 200, json: over.claimed ? over.claimed(claimed) : claimed }),
    result: () => ({ status: 200, json: { recorded: true, count: 1 } }), ...over.answers };
  w.boundedJson = async (url, options) => {
    const action = url.split('/').at(-1);
    w.steps.push(action);
    w.posts.push({ url, action, ...options });
    const { status, json } = await answers[action]();
    if (options.accept(json, { status }) !== true) throw Object.assign(new Error('bounded_shape'), { code: 'bounded_shape' });
    return { status, json };
  };
  const store = createDescriptorStore({ indexedDB: w.idb });
  w.descriptors = { read: async (id) => { w.steps.push('read'); return store.read(id); }, commit: async (record) => { await store.commit(record); w.steps.push('commit'); }, ...over.descriptors };
  w.saved = () => store.read(PURCHASE);
  w.session = {
    bindCreateJournal(adapter, id) { w.steps.push('bind'); over.bind?.(); w.bound = { adapter, id }; return { lane: 'lane', unbind() { w.steps.push('unbind'); w.unbound += 1; } }; },
    setRelayAccess(capability) { w.steps.push('relay'); over.relay?.(); w.relay = capability; },
    async request(args, options) { w.steps.push('wallet'); w.wallet.push({ args, options }); return w.answer(args); },
    ...over.session,
  };
  w.answer ??= () => ({ success: true, data: { hash: HASH, nonce: NONCE }, error: null });
  w.gate = {
    checkedClaimContext() { over.context?.(); return Object.freeze({ intent, agreementHash: AGREEMENT }); },
    async signCreateClaim(given, { origin, start, submit }) { w.steps.push('sign'); w.claimArgs = { given, origin, start }; if (over.sign) return over.sign(submit); return { submitted: await submit('signature') }; },
    expectAgreementCreate() { w.steps.push('arm'); over.arm?.(); },
    coverCreate(session) { over.cover?.(); return { request: (args, options) => session.request(args, options) }; },
    openReadbackOnly() { throw new Error('no dialog on the forward path'); },
  };
  w.api = async (path, body) => { w.steps.push('view'); w.views += 1; w.viewed = { path, body }; return over.view ? over.view() : fullView(); };
  w.makeJournal = (options) => { w.journalOptions = options; return { adapter: true }; };
  w.run = (args = {}) => createStage5({ descriptors: w.descriptors, makeJournal: w.makeJournal, boundedJson: w.boundedJson, session: w.session, now: () => { w.clockReads = (w.clockReads ?? 0) + 1; return w.now; } })({
    id: PURCHASE, token: 'token', address: intent.wallet, gate: w.gate, api: w.api, origin: ORIGIN, view: input.view, start: { intent: { id: intent.record, expiresAt: input.start.intent.expiresAt } }, ...args });
  return w;
}
const done = (w, outcome, code) => (result) => {
  assert.deepEqual(result, { kind: 'create', outcome, code, view: fullView() });
  assert.ok(Object.isFrozen(result));
  assert.equal(w.views, 1);
};
const BEFORE_CLAIM = ['read', 'challenge', 'sign'], CLAIMED = [...BEFORE_CLAIM, 'claim'];
const WHOLE = [...CLAIMED, 'commit', 'bind', 'relay', 'arm', 'wallet', 'unbind', 'result', 'view'];

test('a claim is saved before the journal is bound, asks the wallet once, reports once and reads the purchase once', async () => {
  const w = world();
  done(w, 'submitted', null)(await w.run());
  assert.deepEqual(w.steps, WHOLE);
  assert.equal(w.clockReads, 1);
  const base = `/portal/api/purchase/${PURCHASE}/agreement-create`, [challenge, claim, result] = w.posts;
  assert.deepEqual(w.posts.map(({ url, method, credentials, maxBytes, deadlineMs }) => [url, method, credentials, maxBytes, deadlineMs]),
    [[`${base}/challenge`, 'POST', 'same-origin', 4096, 35_000], [`${base}/claim`, 'POST', 'same-origin', 98_304, 35_000], [`${base}/result`, 'POST', 'same-origin', 4096, 35_000]]);
  assert.equal(challenge.body, canonicalize({ token: 'token', start: intent.record }));
  assert.equal(claim.body, canonicalize({ token: 'token', challengeId: w.claimArgs.given.challengeId, signature: 'signature', feeCeilingOs: intent.fees.perWriteOs }));
  assert.equal(result.body, canonicalize({ token: 'token', hash: HASH, nonce: NONCE, state: 'submitted' }));
  assert.deepEqual([challenge.headers, claim.headers], [{ 'content-type': 'application/json' }, { 'content-type': 'application/json' }]);
  assert.deepEqual(result.headers, { 'content-type': 'application/json', 'x-dacs-create-journal': JOURNAL });
  assert.deepEqual([w.claimArgs.origin, w.claimArgs.start], [ORIGIN, intent.record]);
  assert.deepEqual(await w.saved(), { operationId: PURCHASE, deliveryId: 'd'.repeat(22), requestHash: w.requestHash, request: w.requestText, kind: 'agreement-create',
    agreementHash: AGREEMENT, approvalRevision: await approvalRevision(intent), journalCapability: JOURNAL, relayCapabilities: [RELAY], confirmation: null });
  assert.deepEqual(w.journalOptions, { purchaseId: PURCHASE, token: 'token', journalCapability: JOURNAL, boundedJson: w.boundedJson });
  assert.deepEqual(w.bound, { adapter: { adapter: true }, id: PURCHASE });
  assert.equal(w.relay, RELAY.capability);
  assert.deepEqual(w.wallet, [{ args: { method: 'sendTransaction', params: [JSON.parse(w.requestText)], effect: { operationId: PURCHASE } }, options: { feeCeilingOs: intent.fees.perWriteOs } }]);
  assert.deepEqual(w.viewed, { path: `/portal/api/purchase/${PURCHASE}/view`, body: { token: 'token' } });
});

test('a purchase with a saved claim, or one that cannot be read, is only read back', async () => {
  const w = world();
  await w.run();
  w.steps.length = 0; w.views = 0;
  done(w, 'readback_only', 'claim_already_made')(await w.run());
  assert.deepEqual(w.steps, ['read', 'view']);
  const broken = world({ descriptors: { read: async () => { throw new Error('unreadable'); } } });
  done(broken, 'readback_only', 'descriptor_unreadable')(await broken.run());
  assert.deepEqual(broken.steps, ['view']);
});

test('a refusal before the claim is sent is thrown, with nothing sent, saved or asked of the wallet', async () => {
  const mismatch = (field) => (error) => error instanceof IntentMismatch && error.field === field;
  const cases = [
    ['no checked Agreement', { context() { throw new IntentMismatch('agreement', 'not checked'); } }, mismatch('agreement'), []],
    ['a used delivery', { delivery: { state: 'claimed' } }, mismatch('claim'), ['read', 'challenge']],
    ['a withdrawn request', { delivery: { retirement: 'pending' } }, mismatch('claim'), ['read', 'challenge']],
    ['no fee limit', { delivery: { feeCeilingOs: undefined } }, mismatch('fee'), ['read', 'challenge']],
    ['an unreadable fee limit', { delivery: { feeCeilingOs: '4e9' } }, mismatch('fee'), ['read', 'challenge']],
    ['a fee limit above the Start', { delivery: { feeCeilingOs: String(BigInt(intent.fees.perWriteOs) + 1n) } }, mismatch('fee'), ['read', 'challenge']],
    ['another message', { served: (s) => ({ ...s, message: s.message.replace(intent.account, 'acct_other') }) }, mismatch('claim'), ['read', 'challenge']],
    ['a numeric expiry', { served: (s) => ({ ...s, expiresAt: NOW + 60_000 }) }, mismatch('claim'), ['read', 'challenge']],
    ['an expiry in another form', { challengeExpiresAt: '2026-10-28T00:00:00Z' }, mismatch('claim'), ['read', 'challenge']],
    ['an extra member', { served: (s) => ({ ...s, more: 1 }) }, mismatch('claim'), ['read', 'challenge']],
    ['a refused challenge', { answers: { challenge: () => ({ status: 409, json: { error: 'start_not_live' } }) } }, mismatch('claim'), ['read', 'challenge']],
    ['the exact expiry', { now: NOW + 60_000 }, mismatch('expiry'), ['read', 'challenge']],
    ['a refused signature', { sign() { throw new IntentMismatch('expiry', 'the start expired'); } }, mismatch('expiry'), BEFORE_CLAIM],
    ...[Number.NaN, Number.POSITIVE_INFINITY, NOW + 0.5, String(NOW)].map((now) => ['a bad time', { now }, { name: 'TypeError', message: 'stage5 clock gave a bad time' }, ['read', 'challenge']]),
  ];
  for (const [label, over, expected, steps] of cases) {
    const w = world(over);
    await assert.rejects(w.run(), expected, label);
    assert.deepEqual(w.steps, steps, label);
    assert.equal(await w.saved(), null, label);
  }
  const last = world({ now: NOW + 59_999 });
  done(last, 'submitted', null)(await last.run());
  await assert.rejects(world().run({ start: { intent: {} } }), { name: 'TypeError', message: /start/ });
});

test('a claim whose answer is missing, different or unreadable stops before anything is saved', async () => {
  const lost = () => { throw new Error('network'); };
  const raw = (text) => (c) => ({ ...c, request: Buffer.from(text).toString('base64') });
  const change = (part) => (c) => ({ ...c, delivery: { ...c.delivery, ...part } });
  const signedText = (text, over = {}) => ({ requestText: text, requestHash: sha256Hex(text), ...over });
  const cases = [
    ['claim_answer_missing', { answers: { claim: lost } }],
    ['claim_answer_missing', { answers: { claim: () => ({ status: 409, json: { delivery: { state: 'expired' } } }) } }],
    ['claim_answer_missing', { answers: { claim: () => ({ status: 200, json: [] }) } }],
    ['claim_answer_missing', { sign: async (submit) => { await submit('signature'); throw new IntentMismatch('expiry', 'dropped'); } }],
    ['claim_answer_missing', { sign: async (submit) => { await submit('signature'); return {}; } }],
    ['claim_answer_mismatch', { claimed: (c) => ({ status: 200, json: c }) }],
    ['claim_answer_mismatch', { claimed: (c) => ({ ...c, more: 1 }) }],
    ['claim_answer_mismatch', { claimed: change({ id: 'e'.repeat(22) }) }],
    ['claim_answer_mismatch', { claimed: change({ state: 'issued' }) }],
    ['claim_answer_mismatch', { claimed: change({ requestHash: 'ef'.repeat(32) }) }],
    ['claim_answer_mismatch', { claimed: change({ feeCeilingOs: '1' }) }],
    ['claim_answer_mismatch', { claimed: change({ kind: '' }) }],
    ['claim_answer_mismatch', { claimed: change({ more: 1 }) }],
    ['claim_answer_mismatch', { claimed: (c) => ({ ...c, journalCapability: 'short' }) }],
    ['claim_answer_mismatch', { claimed: (c) => ({ ...c, relayAccess: { ...RELAY, capability: 'short' } }) }],
    ['claim_answer_mismatch', { claimed: (c) => ({ ...c, relayAccess: { capability: RELAY.capability } }) }],
    ['claim_answer_mismatch', { claimed: (c) => ({ ...c, request: 5 }) }],
    ['claim_request_invalid', { claimed: raw('{"changed":1}') }],
    ['claim_request_invalid', { claimed: (c) => ({ ...c, request: `${c.request}\n` }) }],
    ['claim_request_invalid', { claimed: (c) => ({ ...c, request: '*' }) }],
    ['claim_request_invalid', { claimed: (c) => ({ ...c, request: Buffer.from([0xff, 0xfe]).toString('base64') }) }],
    ['claim_request_invalid', signedText('{"b":1,"a":2}')],
    ['claim_request_invalid', signedText('not json')],
    ['claim_request_invalid', signedText('\uFEFF{"a":1}')],
    ['claim_request_invalid', signedText(JSON.stringify({ a: 'e\u0301' }))],
    ['claim_request_invalid', signedText(canonicalize({ a: 'x'.repeat(65_529) }))],
  ];
  for (const [code, over] of cases) {
    const w = world(over), label = `${code} ${Object.keys(over)}`;
    done(w, 'readback_only', code)(await w.run());
    assert.deepEqual(w.steps, [...CLAIMED, 'view'], label);
    assert.equal(await w.saved(), null, label);
  }
  const composed = world(signedText(canonicalize({ a: '\u00e9', transaction: { content: { nonce: NONCE } } })));
  done(composed, 'submitted', null)(await composed.run());
});

test('a claim that could not be saved, or whose journal or relay is refused, never reaches the wallet', async () => {
  const unsaved = world({ descriptors: { commit: async () => { throw new Error('aborted'); } } });
  done(unsaved, 'readback_only', 'descriptor_commit_failed')(await unsaved.run());
  assert.deepEqual(unsaved.steps, [...CLAIMED, 'view']);
  for (const code of ['invalid_params', 'unsupported', 'locked', 'journal_bound']) {
    const refuse = () => { throw Object.assign(new Error('refused'), { code }); };
    const unbound = world({ bind: refuse });
    done(unbound, 'readback_only', code)(await unbound.run());
    assert.deepEqual(unbound.steps, [...CLAIMED, 'commit', 'bind', 'view'], code);
    assert.equal(unbound.unbound, 0);
    const relay = world({ relay: refuse });
    done(relay, 'readback_only', code)(await relay.run());
    assert.deepEqual(relay.steps, [...CLAIMED, 'commit', 'bind', 'relay', 'unbind', 'view'], code);
    assert.notEqual(await relay.saved(), null);
  }
  for (const over of [{ arm() { throw new IntentMismatch('expiry', 'expired'); } }, { cover() { throw new IntentMismatch('step', 'used'); } }]) {
    const w = world(over);
    done(w, 'refused', 'intent_mismatch')(await w.run());
    assert.deepEqual(w.steps, [...CLAIMED, 'commit', 'bind', 'relay', 'arm', 'unbind', 'view']);
    assert.equal(w.unbound, 1);
  }
});

test('each wallet answer gives one outcome, and only this request\'s own hash and nonce are reported', async () => {
  const pair = { hash: HASH, nonce: NONCE }, failed = (code, data = null, cause) => () => ({ success: false, data, error: { code, message: 'secret text', ...(cause && { cause }) } });
  const cases = [
    [() => ({ success: true, data: {}, error: null }), 'unknown', 'outcome_unknown', null],
    [() => ({ success: true, data: { hash: HASH, nonce: NONCE + 1 }, error: null }), 'unknown', 'outcome_unknown', null],
    [() => ({ success: true, data: { hash: HASH.toUpperCase(), nonce: NONCE }, error: null }), 'unknown', 'outcome_unknown', null],
    [() => undefined, 'unknown', 'outcome_unknown', null],
    [() => { throw new Error('secret text'); }, 'unknown', 'outcome_unknown', null],
    [failed('outcome_unknown', { ...pair, state: 'unknown' }), 'unknown', 'outcome_unknown', 'unknown'],
    [failed('outcome_unknown', { ...pair, state: 'withheld' }), 'unknown', 'outcome_unknown', 'unknown'],
    [failed('outcome_unknown', { ...pair, state: 'unknown' }, 'confirm_rejected'), 'unknown', 'outcome_unknown', 'unknown'],
    [failed('outcome_unknown', { state: 'unknown' }, 'confirm_unknown'), 'unknown', 'outcome_unknown', null],
    [failed('confirm_unknown', { ...pair, state: 'held' }), 'unknown', 'confirm_unknown', 'unknown'],
    [failed('writes_stopped', { ...pair, state: 'unknown' }), 'unknown', 'writes_stopped', 'unknown'],
    [failed('writes_stopped', { ...pair, state: 'withheld' }), 'rejected', 'writes_stopped', 'rejected'],
    [failed('writes_stopped', { ...pair, state: 'held' }), 'rejected', 'writes_stopped', 'rejected'],
    [failed('writes_stopped', { hash: HASH, nonce: NONCE + 1, state: 'held' }), 'unknown', 'writes_stopped', null],
    [failed('writes_stopped', { hash: HASH, state: 'withheld' }), 'unknown', 'writes_stopped', null],
    [failed('eb_lane_not_empty', { ...pair, state: 'acknowledged' }), 'unknown', 'eb_lane_not_empty', 'unknown'],
    [failed('eb_lane_not_empty', { state: 'acknowledged' }), 'unknown', 'eb_lane_not_empty', null],
    [failed('eb_lane_not_empty', { ...pair, state: 'other' }), 'unknown', 'eb_lane_not_empty', 'unknown'],
    [failed('user_rejected', { state: 'withheld' }), 'refused', 'user_rejected', null],
    [failed('journal_envelope_too_large', { state: 'held' }), 'refused', 'journal_envelope_too_large', null],
    [failed('expiry'), 'refused', 'expiry', null],
    [failed('not_configured'), 'refused', 'not_configured', null],
    [failed('user_rejected', { state: 'other' }), 'unknown', 'user_rejected', null],
    [failed('internal_error'), 'unknown', 'internal_error', null],
    [failed('Free text from a node'), 'unknown', 'outcome_unknown', null],
    [() => ({ success: false, data: null, error: null }), 'unknown', 'outcome_unknown', null],
  ];
  for (const [answer, outcome, code, state] of cases) {
    const w = world({ answer }), label = `${outcome} ${code} ${state} ${answer}`;
    const result = await w.run();
    done(w, outcome, code)(result);
    assert.equal(JSON.stringify(result).includes('secret text'), false);
    assert.deepEqual(w.posts.filter((p) => p.action === 'result').map((p) => JSON.parse(p.body)), state === null ? [] : [{ token: 'token', hash: HASH, nonce: NONCE, state }], label);
    assert.deepEqual([w.wallet.length, w.unbound], [1, 1], label);
    assert.ok(w.steps.indexOf('unbind') < w.steps.indexOf('view') && (state === null || w.steps.indexOf('unbind') < w.steps.indexOf('result')), label);
  }
});

test('a lost report changes nothing, and a purchase that cannot be read gives no view', async () => {
  for (const result of [() => { throw new Error('network'); }, () => ({ status: 409, json: { error: 'evidence_limit', count: 9 } }), () => ({ status: 200, json: { recorded: true } })]) {
    const w = world({ answers: { result } });
    done(w, 'submitted', null)(await w.run());
    assert.deepEqual(w.steps, WHOLE);
  }
  const part = (name, value) => () => { const v = fullView(); v.terms[name] = value; return v; };
  const views = [() => { throw new Error('404'); }, () => ({}), () => null, () => [], () => ({ ...fullView(), id: 'pur_other' }), () => ({ ...fullView(), status: '' }),
    () => ({ ...fullView(), termsHash: undefined }), () => ({ ...fullView(), evidence: [] }), () => ({ ...fullView(), terms: null }),
    part('listing', null), part('seller', []), part('price', undefined), part('buyer', 'x'), part('network', ''), part('rail', null)];
  for (const view of views) {
    const w = world({ view }), result = await w.run();
    assert.deepEqual(result, { kind: 'create', outcome: 'submitted', code: null, view: null });
    assert.equal(w.views, 1);
  }
  const more = world({ view: () => ({ ...fullView(), delivery: { id: 'd' }, canDecline: true }) });
  assert.deepEqual((await more.run()).view, { ...fullView(), delivery: { id: 'd' }, canDecline: true });
});

test('the last millisecond of a delivery is usable only before its expiry, even with a longer challenge', async () => {
  const deliveryExpires = NOW + 1000;
  const live = world({ deliveryExpires, now: deliveryExpires - 1 });
  done(live, 'submitted', null)(await live.run());
  assert.deepEqual(live.steps, WHOLE);
  for (const now of [deliveryExpires, deliveryExpires + 1]) {
    const w = world({ deliveryExpires, now });
    await assert.rejects(w.run(), { name: 'IntentMismatch', field: 'expiry' });
    assert.deepEqual(w.steps, ['read', 'challenge']);
    assert.equal(await w.saved(), null);
  }
});

test('the claimed bytes must decode exactly even when converting them to different text would match the hash', async () => {
  const text = canonicalize({ value: '\uFFFD' });
  const bytes = Buffer.from(text);
  const offset = bytes.indexOf('\uFFFD');
  const malformed = Buffer.concat([bytes.subarray(0, offset), Buffer.from([0xff]), bytes.subarray(offset + 3)]);
  const prefixed = Buffer.from('\uFEFF' + text);
  for (const request of [malformed, prefixed]) {
    assert.equal(new TextDecoder().decode(request), text);
    const w = world({ requestText: text, claimed: (claim) => ({ ...claim, request: request.toString('base64') }) });
    done(w, 'readback_only', 'claim_request_invalid')(await w.run());
    assert.deepEqual(w.steps, [...CLAIMED, 'view']);
    assert.equal(await w.saved(), null);
  }
});

test('binding waits for the descriptor commit to finish before the wallet is asked', async () => {
  const w = world(), commit = w.descriptors.commit;
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  w.descriptors.commit = async (record) => {
    entered.resolve();
    await release.promise;
    await commit(record);
  };
  const running = w.run();
  try {
    await Promise.race([entered.promise, running]);
    assert.deepEqual(w.steps, CLAIMED);
    assert.equal(await w.saved(), null);
  } finally { release.resolve(); }
  done(w, 'submitted', null)(await running);
  assert.deepEqual(w.steps, WHOLE);
});

test('a saved claim whose commit answer was lost is only read back on the next Start', async () => {
  const w = world();
  w.idb.loseAnswerAt(() => true, new Error('answer lost'));
  done(w, 'readback_only', 'descriptor_commit_failed')(await w.run());
  assert.deepEqual(w.steps, [...CLAIMED, 'view']);
  const saved = await w.saved();
  assert.equal(saved.operationId, PURCHASE);
  const next = world({ idb: w.idb });
  done(next, 'readback_only', 'claim_already_made')(await next.run());
  assert.deepEqual(next.steps, ['read', 'view']);
  assert.deepEqual(await next.saved(), saved);
});

test('a matching nonce must be a nonnegative safe integer before a CREATE result is reported', async () => {
  const matching = (nonce) => world({
    requestText: JSON.stringify({ transaction: { content: { nonce } } }),
    answer: () => ({ success: true, data: { hash: HASH, nonce }, error: null }),
  });
  for (const nonce of [0, Number.MAX_SAFE_INTEGER]) {
    const w = matching(nonce);
    done(w, 'submitted', null)(await w.run());
    assert.deepEqual(w.steps, WHOLE);
  }
  for (const nonce of [-1, 0.5]) {
    const w = matching(nonce);
    done(w, 'unknown', 'outcome_unknown')(await w.run());
    assert.deepEqual(w.steps, WHOLE.filter((step) => step !== 'result'));
  }
  const unsafe = matching(Number.MAX_SAFE_INTEGER + 1);
  done(unsafe, 'readback_only', 'claim_request_invalid')(await unsafe.run());
  assert.deepEqual(unsafe.steps, [...CLAIMED, 'view']);
});

test('an unknown CREATE uses only the public answer and the current request pair', async () => {
  let reads = 0;
  const pair = { hash: HASH, nonce: NONCE };
  const error = { code: 'outcome_unknown', get cause() { reads++; return 'confirm_rejected'; } };
  const w = world({ answer: () => ({ success: false, error, data: { state: 'withheld', history: pair } }) });
  done(w, 'unknown', 'outcome_unknown')(await w.run());
  assert.equal(reads, 0);
  assert.deepEqual(w.steps, WHOLE.filter((step) => step !== 'result'));
});
