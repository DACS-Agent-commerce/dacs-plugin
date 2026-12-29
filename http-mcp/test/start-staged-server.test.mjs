// The Start routes of a wallet purchase: what a Start checks before it opens anything, what it resumes from the saved steps, and
// what each step takes and refuses. The world is test/helpers/staged-start-world.mjs; it lifts the purchase hold in this process.
import { DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';
import { createStartIntents, HOUR, JOB, MINUTE, NONCE, PAID_WRITE_FEE_CEILING_OS, refusal, refused, SECRET, stagedWorld, STEPS, until } from './helpers/staged-start-world.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

const { PURCHASE_SERVICE_ACTIVE } = await import('../src/sdk/activation-seams.mjs');
const { createEphemeralWallet } = await import('./fixtures/wallet.mjs');
const { startHarness } = await import('./helpers/harness.mjs');
const { postJson, recordingClient } = await import('./helpers/switch-on-world.mjs');
const { admittedSessionWorld } = await import('./helpers/admitted-session.mjs');

const ROUTES = ['start', 'begin', 'delegation', 'presentation', 'context', 'sign'];
const REFUSED = [409, 'intent_refused'], UNAVAILABLE = [503, 'not_configured'], INVALID = [409, 'bootstrap_disposition_invalid'];
const RESTARTED = 'The plugin restarted during this purchase, so it cannot be started again here. This request signed and sent nothing. Open the saved purchase to see where it stands.';
/** The status, code and cause of an answer that tells a seller's refusal. */
const sellerRefused = (answer) => [...refused(answer), answer.body.cause];
/** The answer's text without the seller's signed Listing, which is served whole. */
const served = ({ body }) => JSON.stringify({ ...body, start: { ...body.start, listing: undefined } });
/** What a Start resumes with after each saved client step, and the step it opens; the draft's own pair is `delegation`. */
function resumeAfter(step, p) {
  const { bundle } = p.identity ?? {}, identity = { bundle }, challenge = { sessionNonce: NONCE }, challengeScope = { generatedAt: p.challengeScope.generatedAt };
  const begin = (needsProof) => [{ kind: 'begin', message: p.sessionBegin.buyerProofMessage, scope: p.sessionBegin.scope, needsProof }, 'begin'];
  const pending = (next) => [{ kind: 'pending', next, identity, challenge, challengeScope }, next];
  const planned = () => ({ identity, challenge, challengeScope, agreement: { draft: p.planned.draft },
    context: { vetRefs: { buyer: p.planned.draft.parties.find(party => party.role === 'buyer').vetRecordRef, seller: p.planned.draft.parties.find(party => party.role === 'seller').vetRecordRef } } });
  return { begin: () => begin(true), body: () => begin(false), claim: () => begin(false), draft: () => [null, 'delegation'],
    signed: () => [{ kind: 'reuse-delegation' }, 'delegation'], challenge: () => [{ kind: 'reuse-delegation' }, 'delegation'],
    bundle: () => pending('presentation'), capability: () => pending('presentation'), answer: () => pending('context'), resolved: () => pending('context'),
    planned: () => [{ kind: 'accepted', ...planned() }, 'sign'], signatures: () => [{ kind: 'signed', ...planned(), delivery: null }, 'sign'] }[step]();
}
const handoffCases = (now) => [[null, 'none'], ['soon', 'malformed'], ['2099-01-01T00:00:00Z', 'not in the saved form'], [new Date(now - 1).toISOString(), 'ended']];
const claimed = { id: 'TEST-delivery', state: 'claimed', feeCeilingOs: '1' };
const over = (kind, code, status = 'agreement_rejected') => ({ status, protocol: { stage: 'bootstrap-failed', bootstrapEnd: { kind, code } } });

test('a Start refuses a wrong request wallet before seller session selection', async (t) => {
  const world = await stagedWorld(t);
  assert.deepEqual(refused(await world.start({ address: createEphemeralWallet().address })), [409, 'wrong_wallet']);
  world.quiet();
  assert.equal(world.record(), null);
  world.unlink();
  assert.deepEqual(refused(await world.start()), [409, 'wrong_wallet'], 'an unlinked wallet');
  world.relink('acct_other');
  assert.deepEqual(refused(await world.start()), [409, 'wrong_wallet'], 'a wallet of another account');
  world.relink();
  assert.deepEqual(refused(await world.start({ token: 'x'.repeat(43) })), [404, 'not_found'], 'another token');
  const open = world.row().handoffExpiresAt;
  for (const [handoff, name] of handoffCases(world.clock.at)) {
    world.write({ handoff_expires_at: handoff });
    assert.deepEqual(refused(await world.start()), [404, 'not_found'], name);
  }
  // Ended by the wall clock while this server's own clock still stands before it.
  world.write({ handoff_expires_at: new Date(Date.now() - 1000).toISOString() });
  world.clock.at -= HOUR;
  assert.deepEqual(refused(await world.start()), [404, 'not_found'], 'ended by the wall clock');
  world.clock.at += HOUR;
  world.quiet();
  world.write({ handoff_expires_at: open });
  assert.equal((await world.start()).status, 200);
});

test('a Start selects only the admitted binding after request wallet ownership is checked', async (t) => {
  const world = await stagedWorld(t), order = [];
  world.points.selector = () => { order.push('selector'); };
  world.points['agreementBeginRequest:entry'] = () => { order.push('begin'); };
  const answer = await world.start(), { start } = answer.body, begin = world.protocol().sessionBegin;
  assert.equal(answer.status, 200, answer.text);
  assert.deepEqual(order, ['selector', 'begin']);
  assert.deepEqual([world.selected.length, world.selected[0].id, world.selected[0].terms.buyer.wallet], [1, world.id, world.wallet.address]);
  assert.deepEqual(world.calls, [{ action: 'agreementBeginRequest', args: { operationId: world.id, token: world.token, address: world.wallet.address } }]);
  // The Listing is the saved one, byte for byte.
  assert.equal(JSON.stringify(start.listing), JSON.stringify(world.protocol().listing));
  assert.deepEqual(Object.keys(start), ['intent', 'listing', 'delegation', 'wallet', 'resume']);
  assert.deepEqual(start.intent, { id: world.record().id, expiresAt: new Date(world.record().expiresAt).toISOString() });
  assert.deepEqual([start.delegation, start.resume], [null, { kind: 'begin', message: begin.buyerProofMessage, scope: begin.scope, needsProof: true }]);
  assert.doesNotMatch(served(answer), SECRET);

  const refusing = async (name, options, change = () => {}) => {
    const other = await stagedWorld(t, { options });
    change(other);
    assert.deepEqual(refused(await other.start()), UNAVAILABLE, name);
    assert.deepEqual([other.actions(), other.sends, other.nonces, other.record(), other.protocol().sessionBegin], [[], [], [], null, undefined], name);
  };
  await refusing('no binding', {}, (other) => { other.binding = null; });
  await refusing('a selector that rejects', { admittedBindingFor: async () => { throw refusal('not_found'); } });
  await refusing('a selector that throws', { admittedBindingFor: () => { throw new Error('TEST closed'); } });
  await refusing('no selector', { admittedBindingFor: undefined });
  // The selector knows only the very object the authenticated read gave out.
  await refusing('a purchase this reader did not answer', (other) => ({ readPurchase: (id, token) => { const read = other.ops.getByHandoff(id, token); return read && { ...read }; } }));
});

test('a Start answers the wallet\'s next nonce and a nonce read that finishes late is dropped', async (t) => {
  const world = await stagedWorld(t);
  assert.deepEqual((await world.start()).body.start.wallet, { plannedNonce: 42 });
  assert.deepEqual(world.nonces, [world.wallet.address]);

  const late = async (name, change, check) => {
    const other = await stagedWorld(t), gate = other.hold('nonce'), older = other.start();
    await gate.reached;
    delete other.points.nonce;
    const issued = other.record(), newer = await change(other);
    gate.release();
    const answer = await older;
    assert.deepEqual(refused(answer), REFUSED, name);
    assert.equal(answer.body.start, undefined, name);
    check(other, issued, newer);
  };
  await late('a newer Start', (other) => other.start(), (other, issued, newer) => {
    assert.equal(newer.status, 200);
    assert.notEqual(other.record().id, issued.id);
    assert.deepEqual([other.record().id, other.record().stage], [newer.body.start.intent.id, 'begin']);
  });
  await late('expiry', (other) => { other.clock.at += 11 * MINUTE; }, (other) => assert.equal(other.record(), null));
  await late('unlink', (other) => other.unlink(), (other) => assert.equal(other.record(), null));

  const none = async (name, options, message = /nonce/) => {
    const other = await stagedWorld(t, { options }), answer = await other.start();
    assert.deepEqual(refused(answer), UNAVAILABLE, name);
    assert.match(answer.body.message, message, name);
    assert.equal(other.record(), null, name);
    return other;
  };
  await none('a failed read', { chain: { getAddressNonce: async () => { throw new Error('TEST unreachable'); } } });
  for (const value of [1.5, -1, '41', null, NaN, Number.MAX_SAFE_INTEGER]) await none(String(value), { chain: { getAddressNonce: async () => value } });
  for (const chain of [undefined, null, {}]) (await none('no reader', { chain })).quiet();
});

test('only the unsigned begin message precedes wallet approval', async (t) => {
  const world = await stagedWorld(t), base = { operationId: world.id, token: world.token };
  const step = (name) => world.calls.findLast(({ action }) => action === name);
  assert.equal((await world.start()).status, 200);
  assert.deepEqual([world.actions(), world.sends, world.nonces.length], [['agreementBeginRequest'], [], 1]);
  assert.deepEqual([world.protocol().sessionDelegation, world.protocol().sessionBegin.body], [undefined, undefined]);
  world.forget();
  assert.deepEqual(refused(await world.stage('begin')), REFUSED, 'no proof');
  world.quiet();
  assert.deepEqual(refused(await world.stage('begin', { buyerProofSignature: 'A'.repeat(86) })), [409, 'bad_signature']);
  assert.deepEqual([world.sends, world.record().stage, world.protocol().sessionBegin.body], [[], 'begin', undefined]);
  world.forget();

  const proof = world.signed.begin(), begun = await world.stage('begin', proof);
  assert.equal(begun.status, 200, begun.text);
  const { sessionDelegation: { payload }, delegationMessage: message } = world.protocol();
  assert.deepEqual(begun.body, { delegation: { payload, message } });
  assert.deepEqual(world.calls, [{ action: 'agreementBeginAccept', args: { ...base, ...proof } }, { action: 'agreementIdentity', args: { ...base, address: world.wallet.address } }]);
  assert.equal(world.record().stage, 'delegation');

  const approval = world.signed.delegation(), challenged = await world.stage('delegation', approval), { identity, challenge, challengeScope: { generatedAt } } = world.protocol();
  assert.deepEqual(challenged.body, { challenge, challengeScope: { generatedAt }, identity: { bundle: identity.bundle, message: identity.message } });
  assert.deepEqual([step('agreementDelegation').args, world.record().stage], [{ ...base, ...approval }, 'presentation']);

  const presentation = world.signed.presentation(), presented = await world.stage('presentation', presentation);
  assert.deepEqual(presented.body, { next: 'context', challengeScope: { generatedAt } });
  assert.deepEqual([step('agreementIdentityAccept').args, world.record().stage], [{ ...base, presentationSignature: presentation.signature }, 'context']);

  const planned = await world.stage('context'), { draft } = world.protocol().planned;
  assert.deepEqual(planned.body, { identity: { bundle: identity.bundle }, challengeScope: { generatedAt },
    context: { vetRefs: { buyer: draft.parties.find(party => party.role === 'buyer').vetRecordRef, seller: draft.parties.find(party => party.role === 'seller').vetRecordRef } }, agreement: { draft } });
  assert.deepEqual([step('agreementContextAccept').args, step('agreementPlan').args], [base, { ...base, signature: presentation.signature, intentGeneratedAt: generatedAt }]);
  assert.equal(world.record().stage, 'sign');

  const signed = await world.stage('sign', world.signed.sign());
  assert.deepEqual([signed.status, signed.body.id, signed.body.delivery.id, signed.body.delivery.state], [200, world.id, 'TEST-delivery', 'issued']);
  assert.deepEqual([step('agreementSubmit').args, world.record().stage], [{ ...base, ...world.signed.sign() }, 'sign']);
  assert.deepEqual(world.actions(), ['agreementBeginAccept', 'agreementIdentity', 'agreementDelegation', 'agreementIdentityAccept', 'agreementContextAccept', 'agreementPlan', 'agreementSubmit']);
  assert.deepEqual(world.sends, ['begin', 'bootstrap', 'identity', 'challenge', 'context']);
  for (const answer of [begun, challenged, presented, planned, signed]) assert.doesNotMatch(served(answer), SECRET);

  // The unmodified begin caller takes only the purchases object its own server composed.
  const foreign = await stagedWorld(t, { options: (other) => ({ purchases: Object.freeze({ ...other.purchases }) }) });
  assert.deepEqual(refused(await foreign.start()), UNAVAILABLE);
  assert.deepEqual([foreign.actions(), foreign.sends, foreign.record()], [[], [], null]);
});

test('a refused Start removes the record it issued and leaves no record to continue', async (t) => {
  const cases = [
    ['no binding', (world) => { world.binding = null; }, UNAVAILABLE],
    ['a rejected selection', () => {}, UNAVAILABLE],
    ['expiry', (world) => { world.clock.at += 11 * MINUTE; }, REFUSED],
    ['unlink', (world) => world.unlink(), REFUSED],
  ];
  for (const [name, change, expected] of cases) {
    const world = await stagedWorld(t);
    assert.equal((await world.start()).status, 200);
    const first = world.record();
    world.forget();
    const gate = world.hold('selector'), held = world.points.selector;
    if (name === 'a rejected selection') world.points.selector = async () => { await held(); throw new Error('TEST closed'); };
    const second = world.start();
    await gate.reached;
    const issued = world.record();
    assert.deepEqual([issued.stage, world.starts.get(first.id)], ['start', null], name);
    assert.notEqual(issued.id, first.id, name);
    change(world);
    gate.release();
    assert.deepEqual(refused(await second), expected, name);
    assert.deepEqual([world.record(), world.starts.get(first.id), world.starts.get(issued.id)], [null, null, null], name);
    assert.deepEqual([world.actions(), world.sends], [[], []], name);
    for (const { id } of [first, issued]) assert.deepEqual(refused(await world.stage('begin', world.signed.begin(), id)), REFUSED, name);
    assert.deepEqual([world.actions(), world.sends], [[], []], name);
  }

  const world = await stagedWorld(t), gate = world.hold('selector'), older = world.start();
  await gate.reached;
  delete world.points.selector;
  const newer = await world.start(), current = world.record();
  gate.release();
  assert.deepEqual([refused(await older), newer.status], [REFUSED, 200]);
  assert.equal(world.record(), current, 'the newer record survives');
  assert.deepEqual([current.id, current.stage], [newer.body.start.intent.id, 'begin']);
});

test('an agreement_pending purchase whose time is over and that ranOut did not end is refused before a session opens and before the reserved Start id is used', async (t) => {
  let reserved = 0, endedCalls = 0;
  const world = await stagedWorld(t, {
    options: { reservedStartId: () => { reserved += 1; return 'reserved-start-id'; } },
    routerOptions: { endPurchase: async () => { endedCalls += 1; return { ended: { state: 'record-unreadable' }, walletRelease: null }; } },
  });
  const openExpiry = world.row().expiresAt;
  world.clock.at += 31 * MINUTE;
  const elapsed = await world.start();
  assert.deepEqual(refused(elapsed), REFUSED, 'elapsed by the server clock');
  assert.equal(elapsed.body.message, 'The time to approve this purchase is over. Open the saved purchase to see where it stands.');
  assert.deepEqual([endedCalls, reserved, world.record()], [1, 0, null]);
  world.quiet();
  world.clock.at -= 31 * MINUTE;

  // Elapsed by the wall clock while the server clock still stands before it.
  world.write({ expires_at: new Date(Date.now() - 1000).toISOString() });
  world.clock.at -= HOUR;
  assert.deepEqual(refused(await world.start()), REFUSED, 'elapsed by the wall clock');
  assert.deepEqual([endedCalls, reserved, world.record()], [2, 0, null]);
  world.quiet();
  world.clock.at += HOUR;

  // Once still open, the reserved Start id has not been spent and is issued to the first real Start.
  world.write({ expires_at: openExpiry });
  const started = await world.start();
  assert.deepEqual([started.status, started.body.start.intent.id, reserved], [200, 'reserved-start-id', 1]);
});

test('a purchase in a later status past its time is refused as ended or moved on before any Start record or session opens, not as one that still waits for its Agreement', async (t) => {
  const world = await stagedWorld(t);
  world.write({ status: 'awaiting_approval' });
  world.clock.at += 31 * MINUTE;
  const answer = await world.start();
  assert.deepEqual(refused(answer), REFUSED);
  assert.equal(answer.body.message, 'the purchase ended or moved on. Start again to go on from the saved steps.');
  assert.deepEqual([world.record(), world.selected.length, world.actions(), world.sends, world.nonces], [null, 0, [], [], []], 'no Start record, session selection, client step, seller message or nonce read');
});

test('a missing buyer binding after the purchase closed or its link ended answers 409 or 404 and not 503', async (t) => {
  const cases = [
    ['closed purchase', (world) => world.write({ status: 'cancelled' }), REFUSED],
    ['ended handoff link', (world) => world.write({ handoff_expires_at: new Date(world.clock.at - 1).toISOString() }), [404, 'not_found']],
  ];
  for (const [name, change, expected] of cases) {
    const world = await stagedWorld(t), gate = world.hold('selector'), pending = world.start();
    await gate.reached;
    world.binding = null;
    change(world);
    gate.release();
    assert.deepEqual(refused(await pending), expected, name);
    assert.deepEqual([world.record(), world.actions(), world.nonces], [null, [], []], name);
  }
});

test('an older Start request that finishes after a newer Start answers refused and changes nothing', async (t) => {
  const world = await stagedWorld(t), gate = world.hold('selector'), older = world.start();
  await gate.reached;
  const newer = world.start();
  await until(() => world.selected.length === 2);
  gate.release();
  const [first, second] = await Promise.all([older, newer]);
  assert.deepEqual([refused(first), second.status], [REFUSED, 200], second.text);
  assert.deepEqual([world.actions(), world.sends, world.nonces.length], [['agreementBeginRequest'], [], 1]);
  assert.deepEqual([world.record().id, world.record().stage], [second.body.start.intent.id, 'begin']);
});

test('a Start resumes from the last saved seller step', async (t) => {
  const { startPlan, sessionKeyChanged } = await import('../src/portal/start-disposition.mjs');
  for (const cut of [...STEPS, 'claimed']) {
    const step = cut === 'claimed' ? 'signatures' : cut, world = await stagedWorld(t, { stored: true });
    assert.equal((await world.start()).status, 200);
    world.saveThrough(step);
    if (cut === 'claimed') world.delivery = claimed;
    world.forget();
    const row = world.rowText(), p = world.protocol();
    const [resume, stage] = cut === 'claimed' ? [{ kind: 'create-recovery', delivery: { id: claimed.id, state: 'claimed' } }, 'recovery'] : resumeAfter(step, p);
    const answer = await world.start(), record = world.record();
    assert.equal(answer.status, 200, `${cut}: ${answer.text}`);
    assert.deepEqual(answer.body.start.resume, resume, cut);
    assert.deepEqual(answer.body.start.delegation, STEPS.indexOf(step) >= STEPS.indexOf('draft') && cut !== 'claimed' ? { payload: p.sessionDelegation.payload, message: p.delegationMessage } : null, cut);
    assert.deepEqual([record.stage, record.recovery === true, record.id], [stage, cut === 'claimed', answer.body.start.intent.id], cut);
    assert.deepEqual([world.actions(), world.sends, world.rowText()], [[], [], row], cut);
    assert.deepEqual([world.selected.length, world.nonces.length, answer.body.start.wallet.plannedNonce], cut === 'claimed' ? [0, 0, null] : [1, 1, 42], cut);
    assert.doesNotMatch(served(answer), SECRET, cut);

    // After a restart the old record is unknown, and the saved row alone still tells the same place.
    await world.restart();
    world.forget();
    assert.equal(world.starts.get(record.id), null);
    if (ROUTES.includes(stage)) assert.deepEqual(refused(await world.stage(stage, {}, record.id)), REFUSED, cut);
    assert.deepEqual(startPlan(world.protocol(), { delivery: world.delivery && { id: claimed.id, state: 'claimed' }, sessionGone: false }), resume, cut);
    world.quiet();
    assert.equal(world.rowText(), row, cut);
  }
  // A signed proof whose answer never came back stays what it is: not a claim, and nothing to sign again.
  const lost = await stagedWorld(t);
  await lost.start();
  lost.saveThrough('body');
  assert.equal((await lost.start()).body.start.resume.needsProof, false);

  for (const [change, resume] of [[over('failed-bootstrap', 'context_challenge_expired'), { kind: 'failed', code: 'context_challenge_expired', freshPurchase: true }],
    [over('vet-non-pass', 'party_vet_non_pass'), { kind: 'failed', code: 'party_vet_non_pass', freshPurchase: false }]]) {
    const world = await stagedWorld(t);
    world.saveThrough('challenge');
    world.write(change);
    const answer = await world.start();
    assert.deepEqual([answer.status, answer.body.start?.resume, answer.body.start?.delegation, answer.body.status], [200, resume, null, 'agreement_rejected']);
    assert.equal(world.record().stage, 'failed');
    world.quiet();
  }

  const world = await stagedWorld(t);
  await world.start();
  world.saveThrough('answer');
  world.clock.at += 6 * MINUTE;
  assert.equal((await world.start()).body.start.resume.next, 'context', 'an accepted challenge may end afterwards');
  const p = (step) => { world.saveThrough(step); return world.protocol(); };
  const broken = [
    ['a plan without a signed bundle', { ...p('planned'), buyerBundle: undefined }], ['a plan without a resolved context', { ...p('planned'), contextAcceptance: undefined }],
    ['a plan of another time', { ...p('planned'), challengeScope: { ...p('planned').challengeScope, generatedAt: 1 } }],
    ['a plan without the buyer\'s Vet reference', { ...p('planned'), planned: { draft: { ...p('planned').planned.draft, parties: p('planned').planned.draft.parties.slice(0, 1) } } }],
    ['signatures without a plan', { ...p('signatures'), planned: undefined }], ['a foreign nonce', { ...p('bundle'), challenge: { ...p('bundle').challenge, sessionNonce: '00'.repeat(32) } }],
    ['no nonce', { ...p('bundle'), challenge: undefined }], ['a foreign context nonce', { ...p('answer'), contextChallenge: { answer: { sessionNonce: '00'.repeat(32) } } }],
    ['a signed bundle in place of the unsigned one', { ...p('bundle'), identity: { ...p('bundle').identity, bundle: p('bundle').buyerBundle } }],
    ['an identity without a delegation signature', { ...p('challenge'), sessionDelegation: { payload: p('challenge').sessionDelegation.payload } }],
    ['a delegation signature without its message', { ...p('signed'), delegationMessage: undefined }],
    ['a delegation without a claim', { ...p('draft'), sessionBegin: { ...p('draft').sessionBegin, claim: undefined } }],
    ['a delegation of another job', { ...p('draft'), sessionDelegation: { payload: { ...p('draft').sessionDelegation.payload, jobId: 'other' } } }],
    ['a context without its challenge answer', { ...p('resolved'), contextChallenge: undefined }], ['no begin at all', {}],
    ...['scope', 'buyerProofMessage', 'requestId', 'proofPayload'].map((name) => [`a begin without ${name}`, { ...p('begin'), sessionBegin: { ...p('begin').sessionBegin, [name]: undefined } }]),
    ['an unknown end', { ...p('begin'), bootstrapEnd: { kind: 'TEST', code: 'x' } }], ['an end without a code', { ...p('begin'), bootstrapEnd: { kind: 'vet-non-pass' } }],
  ];
  for (const [name, protocol] of broken) assert.throws(() => startPlan(protocol, { delivery: null, sessionGone: false }), { code: 'bootstrap_disposition_invalid' }, name);
  assert.throws(() => startPlan(p('planned'), { delivery: { id: 'x', state: 'issued' }, sessionGone: false }), { code: 'bootstrap_disposition_invalid' }, 'a delivery before the Agreement signature');
  world.saveThrough('planned');
  world.write({ protocol: { buyerBundle: undefined } });
  world.forget();
  assert.deepEqual(refused(await world.start()), INVALID);
  assert.deepEqual([world.actions(), world.record()], [[], null]);
  for (const [name, value] of [['jobId', 'other'], ['seller', `did:demos:agent:${'22'.repeat(32)}`], ['buyer', `did:demos:agent:${'22'.repeat(32)}`]]) {
    world.saveThrough('begin');
    const { sessionBegin } = world.protocol();
    world.write({ protocol: { sessionBegin: { ...sessionBegin, scope: { ...sessionBegin.scope, [name]: value } } } });
    assert.deepEqual([refused(await world.start()), world.actions(), world.record()], [INVALID, [], null], `a begin step for another ${name}`);
  }

  world.saveThrough('draft');
  world.write({ protocol: { sessionBegin: { ...world.protocol().sessionBegin, claim: `did:demos:agent:${'11'.repeat(32)}` } } });
  assert.equal(sessionKeyChanged(world.protocol()), true);
  assert.deepEqual(refused(await world.start()), [409, 'session_gone_reapprove']);
  assert.deepEqual([world.actions(), world.sends, world.record()], [[], [], null]);
});

test('after a plugin restart the server refuses a new Start on an unfinished purchase', async (t) => {
  for (const step of STEPS) {
    const world = await stagedWorld(t, { stored: true });
    assert.equal((await world.start()).status, 200);
    world.saveThrough(step);
    assert.equal((await world.start()).status, 200, `${step}: the first process still resumes`);
    await world.restart();
    world.forget();
    const row = world.rowText();
    for (const turn of ['first', 'second']) {
      const answer = await world.start();
      assert.deepEqual([...refused(answer), answer.body.message, answer.body.start], [...REFUSED, RESTARTED, undefined], `${step}: ${turn}`);
      world.quiet();
      assert.deepEqual([world.record(), world.rowText()], [null, row], step);
    }
  }
  const fresh = await stagedWorld(t, { stored: true });
  await fresh.restart();
  assert.equal((await fresh.start()).body.start?.resume.kind, 'begin', 'nothing was begun yet');
  for (const [name, change, kind] of [['failed', (world) => world.write(over('failed-bootstrap', 'seller_rate_limited')), 'failed'], ['claimed', (world) => { world.saveThrough('signatures'); world.delivery = claimed; }, 'create-recovery']]) {
    const world = await stagedWorld(t, { stored: true });
    world.saveThrough('begin');
    change(world);
    await world.restart();
    assert.equal((await world.start()).body.start?.resume.kind, kind, name);
    world.quiet();
  }
});

test('an unsigned presentation request is the expiry report and signs nothing', async (t) => {
  const world = await stagedWorld(t);
  await world.openStage('presentation');
  const report = { action: 'agreementDelegation', args: { operationId: world.id, token: world.token } };
  const live = await world.stage('presentation');
  assert.deepEqual(refused(live), REFUSED);
  assert.match(live.body.message, /a presentation signature is required/);
  assert.deepEqual([world.calls, world.sends, world.record().stage], [[report], [], 'presentation']);
  world.clock.at += 6 * MINUTE;
  assert.deepEqual(refused(await world.stage('presentation')), [409, 'context_challenge_expired']);
  assert.deepEqual([world.calls, world.sends, world.protocol().buyerBundle], [[report, report], [], undefined]);
  world.forget();
  const next = await world.start();
  assert.deepEqual([next.body.status, next.body.start.resume, next.body.start.delegation], ['agreement_rejected', { kind: 'failed', code: 'context_challenge_expired', freshPurchase: true }, null]);
  world.quiet();
});

test('context and planning resume from authenticated answers only', async (t) => {
  for (const [code, answered] of [['plan_in_progress', 'plan_in_progress'], ['agreement_context_held', 'context_attempt_pending']]) {
    const world = await stagedWorld(t), record = await world.openStage('context');
    world.fail('agreementPlan:entry', refusal(code));
    const answer = await world.stage('context');
    assert.deepEqual([...refused(answer), answer.body.agreement], [202, answered, undefined]);
    assert.equal(world.record(), record, 'no transition');
    assert.equal((await world.stage('context')).status, 200, 'the next request reads the same purchase');
    assert.deepEqual(world.actions(), ['agreementContextAccept', 'agreementPlan', 'agreementPlan'], 'the resolved context is not asked again');
  }
  for (const [point, actions] of [['agreementContextAccept:entry', ['agreementContextAccept', 'agreementContextAccept', 'agreementPlan']], ['saved:resolved', ['agreementContextAccept', 'agreementPlan']]]) {
    const world = await stagedWorld(t), record = await world.openStage('context');
    world.fail(point, refusal('seller_unavailable'));
    assert.deepEqual(refused(await world.stage('context')), [409, 'seller_unavailable'], point);
    assert.equal(world.record(), record, point);
    assert.equal((await world.stage('context')).status, 200, point);
    assert.deepEqual([world.actions(), world.sends], [actions, ['context']], point);
  }

  const asked = await stagedWorld(t);
  await asked.openStage('context');
  const handoff = (entry) => ({ contextAcceptance: { requestId: 'TEST-context' }, delegatedCommandHandoffs: { 'TEST-context': { route: DACS_SELLER_HTTP_PATHS.context, ...entry } } });
  asked.write({ protocol: handoff({ stage: 'answered', answerClass: 'unknown', refusal: { status: 503, error: 'seller_unavailable', message: 'x' } }) });
  assert.equal((await asked.stage('context')).status, 200);
  assert.deepEqual([asked.actions(), asked.sends], [['agreementPlan'], ['context-again']], 'only a verified unknown answer goes to the plan step without a resolution');

  const pending = await stagedWorld(t);
  await pending.openStage('context');
  pending.write({ protocol: handoff({ stage: 'pending' }) });
  assert.equal((await pending.stage('context')).status, 200);
  assert.deepEqual(pending.actions(), ['agreementContextAccept', 'agreementPlan'], 'an unanswered command is the client\'s to reconcile');

  const unresolved = await stagedWorld(t), kept = await unresolved.openStage('context');
  unresolved.points['agreementContextAccept:end'] = () => unresolved.write({ protocol: { contextAcceptance: { requestId: 'TEST-context' } } });
  assert.deepEqual(refused(await unresolved.stage('context')), REFUSED);
  assert.deepEqual([unresolved.actions(), unresolved.record()], [['agreementContextAccept'], kept], 'no plan without the seller\'s resolved context');

  const final = await stagedWorld(t);
  await final.openStage('context');
  final.write({ protocol: handoff({ stage: 'answered', answerClass: 'definite', refusal: { status: 409, error: 'context_refused', message: 'TEST no' } }) });
  for (const again of [() => final.stage('context'), () => final.start()]) assert.deepEqual(sellerRefused(await again()), [409, 'seller_refused', 'context_refused']);
  assert.deepEqual([final.actions(), final.sends], [[], []]);

  for (const [path, stage, code] of [['begin', 'begin', 'approval_scope_changed'], ['bootstrap', 'delegation', 'session_refused'], ['identity', 'presentation', 'identity_refused']]) {
    const world = await stagedWorld(t);
    await world.openStage(stage);
    world.refuses = { [path]: code };
    const first = await world.stage(stage, world.signed[stage]());
    assert.deepEqual([...sellerRefused(first), first.body.message], [409, 'seller_refused', code, 'the seller did not accept this request']);
    const sent = [...world.sends], calls = world.calls.length;
    assert.deepEqual(sent, [path]);
    assert.deepEqual(sellerRefused(await world.stage(stage)), [409, 'seller_refused', code], `${path}: the saved refusal is final`);
    assert.deepEqual(sellerRefused(await world.start()), [409, 'seller_refused', code], `${path}: also for a new Start`);
    assert.deepEqual([world.sends, world.calls.length], [sent, calls], path);
  }

  for (const [stage, action] of [['begin', 'agreementBeginAccept'], ['delegation', 'agreementDelegation'], ['presentation', 'agreementIdentityAccept'], ['context', 'agreementContextAccept'], ['context', 'agreementPlan'], ['sign', 'agreementSubmit']]) {
    const world = await stagedWorld(t), record = await world.openStage(stage);
    world.fail(`${action}:entry`, refusal('seller_answer_invalid'));
    assert.deepEqual(refused(await world.stage(stage, world.signed[stage]())), [409, 'seller_answer_invalid'], action);
    assert.equal(world.record(), record, `${action}: an unverified answer advances nothing`);
  }
});

test('saved wallet signatures cannot be supplied again', async (t) => {
  const rows = [['begin', 'body', 'agreementBeginAccept'], ['delegation', 'signed', 'agreementDelegation'], ['presentation', 'bundle', 'agreementIdentityAccept'], ['sign', 'signatures', 'agreementSubmit']];
  for (const [stage, saved, action] of rows) {
    const world = await stagedWorld(t);
    await world.start();
    world.saveThrough(saved);
    await world.start();
    const record = world.record(), again = world.signed[stage](), row = world.rowText();
    assert.equal(record.stage, stage);
    world.forget();
    assert.deepEqual(refused(await world.stage(stage, again)), REFUSED, stage);
    assert.equal(world.reads.timeline, 1, stage);
    assert.ok(world.reads.row >= 1, stage);
    world.quiet();
    assert.deepEqual([world.record(), world.rowText()], [record, row], stage);
    const answer = await world.stage(stage);
    assert.equal(answer.status, 200, `${stage}: ${answer.text}`);
    assert.deepEqual(world.calls[0], { action, args: { operationId: world.id, token: world.token, ...(stage === 'presentation' ? { presentationSignature: 'TEST-secret-presentation' } : {}) } }, stage);
  }
  const world = await stagedWorld(t);
  await world.openStage('context');
  assert.deepEqual(refused(await world.stage('context', { signature: 'A'.repeat(86) })), REFUSED);
  assert.deepEqual([world.reads.timeline, world.reads.row], [0, 0], 'context takes no signature at all');
  assert.equal((await world.stage('context')).status, 200);
  assert.equal(world.calls.at(-1).args.signature, 'TEST-secret-presentation', 'the plan gets the saved presentation');
  for (const [stage, field] of [['begin', 'buyerProofSignature'], ['delegation', 'delegationSignature'], ['sign', 'agreementSignature']]) {
    const other = await stagedWorld(t);
    await other.openStage(stage);
    const answer = await other.stage(stage);
    assert.deepEqual(refused(answer), REFUSED, `${field} is needed`);
    other.quiet();
  }
});

test('a copy of the saved signature, as hex or base64url, is the same step and asks the seller nothing again', async (t) => {
  // `takes` is the member in which the client step takes the signature. A presentation whose challenge the seller has not answered yet goes on
  // with that question, and there the client step takes the saved signature as it was saved.
  const presented = ({ buyerBundle }) => buyerBundle.presentation.signatures[0];
  const rows = [['begin', 'claim', 'buyerProofSignature', ({ sessionBegin }) => sessionBegin.body.buyerProof], ['delegation', 'challenge', 'delegationSignature', ({ sessionDelegation }) => sessionDelegation],
    ['presentation', 'answer', 'signature', presented, 'presentationSignature'], ['presentation', 'capability', 'signature', presented, 'presentationSignature', ['challenge']], ['sign', 'signatures', 'agreementSignature', ({ signatures }) => signatures]];
  for (const [stage, last, field, holder, takes = field, sends = []] of rows) for (const encoding of ['hex', 'base64url']) {
    const world = await stagedWorld(t), signature = Buffer.alloc(64, 7);
    // The open step still asks for the signature; an older request saves it meanwhile.
    await world.openStage(stage);
    world.saveThrough(last);
    const protocol = world.protocol(), held = holder(protocol);
    held[stage === 'sign' ? 'agreement' : 'signature'] = signature.toString('base64url');
    world.write({ protocol });
    const other = await world.stage(stage, { [field]: Buffer.alloc(64, 8).toString(encoding) });
    assert.deepEqual(refused(other), REFUSED, `${stage}: another signature`);
    const answer = await world.stage(stage, { [field]: signature.toString(encoding) });
    assert.equal(answer.status, 200, `${stage}: ${answer.text}`);
    assert.deepEqual(world.sends, sends, `${stage} at ${last}: the seller gets only what it has not answered yet`);
    assert.deepEqual(world.calls.map(({ args }) => args[takes]).filter((taken) => taken !== undefined), sends.map(() => signature.toString('base64url')), `${stage} at ${last}: the client step gets no second signature`);
  }
});

test('a restart cannot authorize a different seller key', async (t) => {
  const world = await stagedWorld(t, { stored: true });
  await world.start();
  world.saveThrough('draft');
  const { body: { start: { intent } } } = await world.start(), before = world.rowText();
  await world.restart();
  world.forget();
  assert.deepEqual(refused(await world.stage('delegation', world.signed.delegation(), intent.id)), REFUSED);
  assert.deepEqual(refused(await world.start()), REFUSED);
  assert.equal(world.rowText(), before);
  world.quiet();

  const live = await stagedWorld(t), record = await live.openStage('delegation');
  live.write({ protocol: { sessionBegin: { ...live.protocol().sessionBegin, claim: `did:demos:agent:${'22'.repeat(32)}` } } });
  assert.deepEqual(refused(await live.stage('delegation', live.signed.delegation())), [409, 'session_gone_reapprove']);
  assert.equal(live.record(), record);
  assert.deepEqual(refused(await live.start()), [409, 'session_gone_reapprove']);
  assert.deepEqual([live.actions(), live.sends, live.record()], [[], [], null]);
});

test('a late begin failure cannot advance a replaced Start', async (t) => {
  // Only a Start of a purchase that is over replaces one whose begin request runs.
  const over = { status: 'agreement_rejected', protocol: { stage: 'bootstrap-failed', bootstrapEnd: { kind: 'failed-bootstrap', code: 'seller_rate_limited' } } };
  const changes = { replacement: async (world) => { world.write(over); assert.equal((await world.start()).status, 200); },
    'a refused Start': async (world) => { const record = world.record(); assert.deepEqual(refused(await world.start()), REFUSED); assert.equal(world.record(), record); },
    expiry: async (world) => { world.clock.at += 11 * MINUTE; }, unlink: async (world) => world.unlink() };
  for (const [name, change] of Object.entries(changes)) {
    const world = await stagedWorld(t);
    await world.openStage('begin');
    const gate = world.hold('agreementBeginAccept:entry'), take = world.points['agreementBeginAccept:entry'];
    world.points['agreementBeginAccept:entry'] = async () => { await take(); throw refusal('session_refused'); };
    const late = world.stage('begin', world.signed.begin());
    await gate.reached;
    await change(world);
    const current = world.record();
    gate.release();
    assert.deepEqual(refused(await late), name === 'a refused Start' ? [409, 'session_refused'] : REFUSED, name);
    assert.deepEqual([world.actions(), world.record(), world.protocol().sessionDelegation], [['agreementBeginAccept'], current, undefined], name);
    if (name === 'a refused Start') continue;

    const other = await stagedWorld(t), held = other.hold('agreementBeginRequest:entry'), wait = other.points['agreementBeginRequest:entry'];
    other.points['agreementBeginRequest:entry'] = async () => { await wait(); throw refusal('session_refused'); };
    const start = other.start();
    await held.reached;
    if (name === 'replacement') assert.deepEqual(refused(await other.start()), REFUSED, 'the begin save of the older Start is still running');
    else await change(other);
    held.release();
    assert.deepEqual(refused(await start), REFUSED, name);
    assert.deepEqual([other.actions(), other.record()], [['agreementBeginRequest'], null], name);
  }
  for (const [error, expected] of [[refusal('approval_withdrawn'), [409, 'approval_withdrawn']], [refusal('write-fee-cap'), [409, 'write-fee-cap']], [new Error('TEST broken'), [500, 'server_error']]]) {
    const world = await stagedWorld(t), record = await world.openStage('begin');
    world.fail('agreementBeginAccept:entry', error);
    assert.deepEqual(refused(await world.stage('begin', world.signed.begin())), expected);
    assert.deepEqual([world.record(), world.actions()], [record, ['agreementBeginAccept']]);
    const other = await stagedWorld(t);
    other.fail('agreementBeginRequest:entry', error);
    assert.deepEqual(refused(await other.start()), expected);
    assert.equal(other.record(), null);
  }
  const lost = await stagedWorld(t);
  await lost.openStage('begin');
  lost.fail('saved:claim', new Error('TEST answer lost'));
  assert.equal((await lost.stage('begin', lost.signed.begin())).status, 500);
  lost.forget();
  assert.deepEqual(refused(await lost.stage('begin', lost.signed.begin())), REFUSED, 'the proof is saved');
  assert.equal((await lost.stage('begin')).status, 200);
  assert.deepEqual([lost.actions(), lost.sends], [['agreementIdentity'], []]);
});

test('a latched startup failure answers the six Start routes with its code and the plan route is gone', async (t) => {
  let asked = 0;
  const world = await stagedWorld(t, { routerOptions: { startupRefusal: (id, token) => { asked += 1; return token === world.token ? refusal('tp1_local_binding_invalid') : null; } } });
  for (const [index, route] of ROUTES.entries()) {
    const answer = await world.send(`intent/${route}`, { token: world.token, ...(route === 'start' ? { address: world.wallet.address } : { intent: 'x' }) });
    assert.deepEqual([...refused(answer), asked], [409, 'tp1_local_binding_invalid', index + 1], route);
  }
  assert.deepEqual(world.reads, { timeline: 0, row: 0, passive: 0 });
  world.quiet();
  assert.equal((await world.send('intent/plan', { token: world.token, intent: 'x' })).status, 404);
  const open = await stagedWorld(t);
  assert.equal((await open.send('intent/plan', { token: open.token, intent: 'x' })).status, 404);
});

test('the Start answer forwards the installed fee ceiling, refuses when it is missing, and the off composition keeps the base refusal', async (t) => {
  assert.equal(PAID_WRITE_FEE_CEILING_OS, '18000000000');
  assert.equal((await (await stagedWorld(t)).start()).body.paidWriteFeeCeilingOs, '18000000000');
  for (const paidWriteFeeCeilingOs of [undefined, null, '', '0', '018', '1.5', 18000000000]) {
    const world = await stagedWorld(t, { options: { paidWriteFeeCeilingOs } }), answer = await world.start();
    assert.deepEqual(refused(answer), UNAVAILABLE, String(paidWriteFeeCeilingOs));
    assert.match(answer.body.message, /fee ceiling/);
    world.quiet();
    assert.equal(world.record(), null);
  }
  for (const name of ['agreementIdentity', 'agreementDelegation', 'agreementIdentityAccept', 'agreementContextAccept', 'agreementPlan', 'agreementSubmit']) {
    const world = await stagedWorld(t, { options: ({ purchases }) => ({ purchases: { ...purchases, [name]: undefined } }) }), answer = await world.start();
    assert.deepEqual([...refused(answer), answer.body.message.includes(name)], [...UNAVAILABLE, true], name);
    world.quiet();
  }
  const other = await stagedWorld(t);
  other.write({ terms: JSON.stringify({ ...other.row().terms, protocol: { jobId: JOB, sellerTransport: { delegation: 'x' }, wireProfile: { wireProfile: 'another' } } }) });
  assert.deepEqual(refused(await other.start()), [409, 'intent_unsupported']);
  other.quiet();

  // SDK purchases off, intent approval on.
  const added = ['agreementDelegation', 'sessionRenewal', 'sessionRenewalAccept', 'agreementIdentityAccept', 'agreementContextAccept'];
  assert.deepEqual(added.filter((name) => !PURCHASE_SERVICE_ACTIVE.includes(name)), []);
  assert.ok(createStartIntents({ purchases: {}, accounts: {} }).mount, 'the inputs of a running server are optional');
  const h = await startHarness({ env: { DACS_INTENT_APPROVAL: 'on' } });
  t.after(() => h.close());
  for (const name of added) await assert.rejects(h.app.services.purchases[name]({}), { code: 'sdk_purchases_off' }, name);
  for (const route of ROUTES) {
    const body = { token: 'x'.repeat(43), ...(route === 'start' ? { address: 'not a wallet' } : { intent: 'x' }) };
    const answer = await postJson(h, `/portal/api/purchase/none/intent/${route}`, body);
    assert.deepEqual([...refused(answer), /sdk_part_missing: P19/.test(answer.body.message)], [...UNAVAILABLE, true], route);
    assert.deepEqual(refused(await postJson(h, `/portal/api/purchase/none/intent/${route}`, { ...body, port: 1 })), REFUSED, `${route}: a malformed body`);
  }

  // A running server hands the three staged steps to the buyer's session once each and refuses both renewal calls.
  const supported = ['agreementDelegation', 'agreementIdentityAccept', 'agreementContextAccept'], reached = async () => { throw refusal('invalid_state', 'TEST reached the session'); };
  const client = recordingClient({ session: Object.fromEntries(supported.map((name) => [name, reached])) }), on = await admittedSessionWorld(t, { appOptions: { purchaseClientNamespace: client.purchaseClientNamespace } });
  const { prepared, approvalUrl } = await on.openSession(await on.linkBuyer()), { purchases } = on.h.app.services;
  const args = { operationId: prepared.id, token: new URLSearchParams(new URL(approvalUrl).hash.slice(1)).get('t') };
  const called = () => client.calls.splice(0).filter(({ name }) => added.includes(name)).map(({ name, args: [given] }) => [name, given]);
  called();
  for (const name of supported) {
    await assert.rejects(purchases[name]({ ...args, marker: name }), { message: 'TEST reached the session' }, name);
    assert.deepEqual(called(), [[name, { ...args, marker: name }]], name);
  }
  for (const name of ['sessionRenewal', 'sessionRenewalAccept']) await assert.rejects(purchases[name](args), { code: 'session_gone_reapprove' }, name);
  assert.deepEqual([called(), ['agreementBeginRequest', 'agreementBeginAccept'].filter((name) => name in purchases)], [[], []]);
});
