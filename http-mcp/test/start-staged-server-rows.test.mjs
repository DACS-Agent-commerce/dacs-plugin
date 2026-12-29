// The Start routes of a wallet purchase, row by row: what each answer carries, what each body may hold, and what a request finds
// when the purchase, the wallet or the Start changed before or during its client step. The world is
// test/helpers/staged-start-world.mjs; it lifts the purchase hold in this process.
import { JOB, MINUTE, refusal, refused, SECRET, stagedWorld, until } from './helpers/staged-start-world.mjs';
import { planFor } from './helpers/saved-agreement.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import http from 'node:http';
import { transaction } from '../src/store/database.mjs';
import { TEST_FEE_LIMIT } from './helpers/fee-limits.mjs';

const { DEVNET_AGREEMENT_KIND, DEVNET_AGREEMENT_PROFILE } = await import('@kynesyslabs/dacs-client');
const { createAgreementCreateDelivery, CREATE_JOURNAL_HEADER } = await import('../src/portal/agreement-create-delivery.mjs');
const { shownPurchase } = await import('../src/sdk/unsent-agreement.mjs');
const { createAgreementCreateRouter } = await import('../src/portal/agreement-create-routes.mjs');
const { tp1WireProfile } = await import('../public/portal/tp1-profile.mjs');
const { createChallengeService } = await import('../src/wallet/challenges.mjs');
const { createRelayAccess } = await import('../src/wallet/relay-access.mjs');
const { createSignedLaneReader } = await import('../src/wallet/signed-relay-admission.mjs');
const { testCreateAdmission } = await import('./helpers/create-grant.mjs');
const { startHarness } = await import('./helpers/harness.mjs');
const { linkedUser } = await import('./helpers/flows.mjs');
const { accountOf, loadedOn, openClientService, postJson, routedFetch, seedHandoffPurchase, tp1Node } = await import('./helpers/switch-on-world.mjs');
const installed = await import('@kynesyslabs/dacs-client');

const ROUTES = ['start', 'begin', 'delegation', 'presentation', 'context', 'sign'], REFUSED = [409, 'intent_refused'];
const SIGNATURE = { begin: 'buyerProofSignature', delegation: 'delegationSignature', presentation: 'signature', sign: 'agreementSignature' };
const VIEW = ['id', 'status', 'terms', 'termsHash', 'delivery', 'expiresAt'];
const claimed = { id: 'TEST-delivery', state: 'claimed', feeCeilingOs: '1' };
const turns = async (count = 20) => { for (let turn = 0; turn < count; turn += 1) await new Promise(setImmediate); };
/** The answer to a request that must not wait for the one still running. */
async function atOnce(answer, what) {
  let timer;
  const waited = new Promise((_, reject) => { timer = setTimeout(() => reject(new assert.AssertionError({ message: `${what}: it waits behind the running request` })), 5000); });
  try { return await Promise.race([answer, waited]); } finally { clearTimeout(timer); }
}
/** The stage's own request, signed where the row holds no signature yet. */
const own = (world, stage) => world.stage(stage, world.signed[stage]());

/**
 * A server with SDK purchases on whose client namespace answers `ceiling(read)` as its fee ceiling, and a linked buyer with a
 * purchase whose begin ended. `made` lists the fee ceiling each purchase factory got and `reads` the passive reader's calls.
 */
async function runningServer(t, ceiling = () => installed.PAID_WRITE_FEE_CEILING_OS) {
  const made = [], services = [], reads = [], node = tp1Node();
  let asked = 0;
  const factory = (name) => (options) => {
    made.push([name, options.feeCeilingOs]);
    const service = installed[name](options);
    if (name !== 'createPurchaseService') return service;
    if (!options.passiveOnly) services.push(service);
    return options.passiveOnly ? Object.fromEntries(Object.entries(service).map(([key, value]) => [key, typeof value === 'function' ? (...args) => { reads.push(key); return value(...args); } : value])) : service;
  };
  const purchaseClientNamespace = Object.defineProperty({ ...installed, createProtocolPurchases: factory('createProtocolPurchases'), createPurchaseService: factory('createPurchaseService') },
    'PAID_WRITE_FEE_CEILING_OS', { enumerable: true, get: () => ceiling(asked += 1) });
  const h = await startHarness({ fetchImpl: routedFetch(node), configure: loadedOn(), appOptions: { purchaseClientNamespace } });
  t.after(() => h.close());
  const user = await linkedUser(h), wallet = user.wallet.address;
  const purchase = seedHandoffPurchase(h, { accountId: accountOf(h, user), wallet, status: 'agreement_rejected', jobId: JOB, protocol: { jobId: JOB, wireProfile: tp1WireProfile(), sellerTransport: { delegation: 'dacs-seller-http:v1:delegation:' } },
    terms: { seller: { claim: user.wallet.claim }, network: 'demos-testnet' }, state: { protocol: { stage: 'bootstrap-failed', bootstrapEnd: { kind: 'failed-bootstrap', code: 'seller_rate_limited' }, listing: { TEST: 'listing' } } } });
  const start = () => postJson(h, `/portal/api/purchase/${purchase.id}/intent/start`, { token: purchase.token, address: wallet });
  return { h, user, services, made, reads, purchase, start };
}

test('an enabled Start and sign answer carry the TP-1 view and call no passive result reader', async (t) => {
  const { h, purchase, reads, start } = await runningServer(t);
  reads.length = 0;
  const real = await start();
  assert.equal(real.status, 200, JSON.stringify(real.body));
  assert.deepEqual(Object.keys(real.body).sort(), [...VIEW, 'paidWriteFeeCeilingOs', 'start'].sort());
  assert.deepEqual(reads.filter((name) => ['portalEvidence', 'planRunning', 'status', 'verifyDeal'].includes(name)), []);
  assert.deepEqual([real.body.id, real.body.status, real.body.start.resume.kind], [purchase.id, 'agreement_rejected', 'failed']);
  assert.equal(h.app.services.switchOn.starts.current(purchase.id).id, real.body.start.intent.id);

  // Here every passive result reader refuses not_configured, so an answer that asked one would be a 503.
  const world = await stagedWorld(t), begun = await world.start();
  assert.deepEqual([begun.status, Object.keys(begun.body)], [200, [...VIEW, 'start', 'paidWriteFeeCeilingOs']]);
  await world.openStage('sign');
  const signed = await own(world, 'sign');
  assert.deepEqual([signed.status, Object.keys(signed.body)], [200, VIEW]);
  assert.equal(world.reads.passive, 0);
  assert.doesNotMatch(signed.text, SECRET);

  const named = await stagedWorld(t, { config: { sellerIdentities: 'on' }, routerOptions: { sellerIdentities: { cached: () => ({ name: 'TEST seller' }) } } });
  const answer = await named.start();
  assert.deepEqual([answer.status, answer.body.sellerIdentity], [200, { name: 'TEST seller' }]);

  // answerView carries the shown status from shownPurchase on both Start and sign.
  for (const purchaseStatus of ['expired', 'agreement_pending']) {
    let complete = true;
    const recovery = await stagedWorld(t, { routerOptions: {
      shownPurchase: ({ accountId, operationId, status }) => shownPurchase({ ops: recovery.ops,
        delivery: { releaseRecord: () => ({ complete, operationId, delivery: { ...claimed, requestHash: 'a'.repeat(64) } }) },
        accountId, operationId, status, now: () => recovery.clock.at }),
    } });
    recovery.saveThrough('signatures');
    recovery.delivery = claimed;
    recovery.write({ status: purchaseStatus, protocol: { walletAnchorClaimed: true } });
    const readOnlyStart = async () => {
      const changes = () => recovery.db.prepare('SELECT total_changes() AS n').get().n;
      const before = changes(), answer = await recovery.start();
      recovery.quiet();
      assert.equal(recovery.reads.passive, 0);
      assert.equal(changes(), before);
      return answer;
    };
    const recoveryView = await readOnlyStart();
    assert.equal(recoveryView.status, 200, purchaseStatus);
    assert.deepEqual([recoveryView.status, recoveryView.body.status, recoveryView.body.start.resume.kind], [200, 'agreement_pending', 'create-recovery']);
    assert.deepEqual([recovery.record().stage, recovery.record().recovery, recoveryView.body.start.wallet.plannedNonce], ['recovery', true, null]);
    assert.throws(() => recovery.starts.check(recovery.id, recovery.token, recovery.intent), { code: 'intent_refused' });
    if (purchaseStatus === 'expired') {
      complete = false;
      assert.deepEqual(refused(await readOnlyStart()), REFUSED);
      assert.equal(recovery.record(), null);
      complete = true;
      recovery.write({ protocol: { signatures: undefined } });
      assert.deepEqual(refused(await readOnlyStart()), REFUSED);
      assert.equal(recovery.record(), null);
    }
  }
  const signShown = await stagedWorld(t, { routerOptions: { shownPurchase: ({ status }) => ({ status: status === 'agreement_pending' ? 'shown_pending' : status }) } });
  assert.equal((await signShown.start()).body.status, 'shown_pending');
  await signShown.openStage('sign');
  assert.equal((await own(signShown, 'sign')).body.status, 'shown_pending');
});

test('a purchase that is closed or gets another status during a Start is refused before any step, and its Start admits nothing', async (t) => {
  for (const status of ['declined', 'failed', 'cancelled', 'expired', 'terms_changed', 'superseded', 'payment_failed']) {
    const world = await stagedWorld(t);
    assert.equal((await world.start()).status, 200);
    assert.equal(world.starts.admit(world.id, world.token, world.intent).id, world.id);
    world.write({ status });
    assert.throws(() => world.starts.admit(world.id, world.token, world.intent), { code: 'intent_refused', message: /this purchase is no longer open/ }, status);
    world.forget();
    const answer = await world.start();
    assert.deepEqual(refused(answer), REFUSED, status);
    // No wallet fetched its request, so no saved step is left to go on from.
    assert.equal(answer.body.message, 'This purchase has ended. Open the saved purchase to see where it stands.', status);
    world.quiet();
    // The purchase ends and its request is fetched while the buyer's session opens: the next Start reads it back.
    const late = await stagedWorld(t);
    late.points.selector = () => { late.write({ status }); late.delivery = claimed; };
    const fetched = await late.start();
    assert.deepEqual([...refused(fetched), late.actions(), late.nonces], [...REFUSED, [], []], status);
    assert.equal(fetched.body.message, 'the purchase ended or moved on. Start again to go on from the saved steps.', status);
  }
  // The purchase leaves the status it was read in while the buyer's session opens.
  const moved = await stagedWorld(t);
  moved.points.selector = () => moved.write({ status: 'awaiting_approval' });
  const answer = await moved.start();
  assert.deepEqual([...refused(answer), moved.actions(), moved.nonces], [...REFUSED, [], []]);
  assert.match(answer.body.message, /the purchase ended or moved on/);
});

test('Start and sign take the buyer binding only from the admitted row and refuse a binding id in the request', async (t) => {
  const world = await stagedWorld(t);
  for (const name of ['binding', 'bindingId', 'approval', 'port']) assert.deepEqual(refused(await world.start({ [name]: 'TEST' })), REFUSED, name);
  world.quiet();
  assert.equal((await world.start()).status, 200);
  assert.deepEqual(world.selected.map(({ id }) => id), [world.id]);
  await world.openStage('sign');
  for (const name of ['binding', 'bindingId', 'approval', 'port', 'anchorSignature']) assert.deepEqual(refused(await world.stage('sign', { ...world.signed.sign(), [name]: 'TEST' })), REFUSED, name);
  world.quiet();
  assert.equal((await own(world, 'sign')).status, 200);
  assert.deepEqual([world.actions(), world.selected], [['agreementSubmit'], []], 'sign selects no session itself');
});

test('the base pass route accepts a Start record marked for recovery and refuses one that is not', async (t) => {
  const world = await stagedWorld(t), now = () => world.clock.at;
  await world.start();
  world.saveThrough('signatures');
  const delivery = createAgreementCreateDelivery({ db: world.db, starts: world.starts, now, signedLane: createSignedLaneReader({ db: world.db }), gates: { purchasesOn: () => true, stopped: () => false, bindingCause: () => null, pathHeld: () => false } });
  const relayAccess = createRelayAccess({ db: world.db, now });
  const { mintRelay: grantRelay } = testCreateAdmission({ db: world.db, relayAccess, accounts: world.accounts, delivery, now });
  const mintRelay = () => grantRelay(world.id, world.record().expiresAt);
  Object.defineProperty(world, 'delivery', { get: () => delivery.forOperation(world.id) });
  await delivery.walletFactoryFor(world.id)({ anchorJournal: null }).request({ method: 'sendTransaction', params: [{ kind: DEVNET_AGREEMENT_KIND, profile: DEVNET_AGREEMENT_PROFILE, network: world.row().terms.network, owner: world.wallet.claim,
    artifactKind: 'Agreement', jobId: JOB, logicalAddress: 'agreement', contentHash: 'content', envelopeHash: 'envelope', transaction: { content: ['exact request'] } }] }, TEST_FEE_LIMIT);
  assert.equal(world.delivery.state, 'issued');
  const resumed = await world.start(), signing = world.record();
  assert.deepEqual([resumed.body.start.resume.kind, resumed.body.start.resume.delivery, signing.recovery], ['signed', { id: world.delivery.id, state: 'issued' }, undefined]);
  delivery.bindStart({ operationId: world.id, start: signing });
  const { journalCapability } = transaction(world.db, () => delivery.claim({ operationId: world.id, start: signing, consume() {}, mintRelay }));

  const server = http.createServer(express().use(createAgreementCreateRouter({ delivery, challenges: createChallengeService({ db: world.db, origin: 'https://plugin.test', ttlSeconds: 60, now }), purchases: { portalOperation: (id, token) => world.ops.getByHandoff(id, token) },
    accounts: world.accounts, relayAccess, starts: world.starts, now })));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  const pass = (record) => postJson({ origin: `http://127.0.0.1:${server.address().port}` }, `/portal/api/purchase/${world.id}/agreement-create/pass`,
    { token: world.token, start: record.id, hash: 'd3'.repeat(32), history: [{ seq: 1, kind: 'signed', passId: 'approval' }] }, { [CREATE_JOURNAL_HEADER]: journalCapability });
  assert.deepEqual(refused(await pass(signing)), [409, 'start_not_recovery']);
  const recovery = await world.start(), record = world.record();
  assert.deepEqual([recovery.body.start.resume, record.recovery, record.stage], [{ kind: 'create-recovery', delivery: { id: world.delivery.id, state: 'claimed' } }, true, 'recovery']);
  const accepted = await pass(record);
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
  assert.equal(delivery.events(world.delivery.id).at(-1).body.startRecordId, record.id);
});

test('a late signed presentation cannot advance the Start', async (t) => {
  const world = await stagedWorld(t), record = await world.openStage('presentation'), presentation = world.signed.presentation();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const gate = world.hold('saved:bundle');
  let answer = null;
  world.stage('presentation', presentation).then((value) => { answer = value; });
  await gate.reached;
  const poll = async () => { const polled = await world.stage('presentation'); assert.deepEqual(refused(polled), [202, 'context_attempt_pending']); };
  t.mock.timers.tick(7999);
  await poll();
  assert.equal(answer, null, 'no answer after 7,999 ms');
  t.mock.timers.tick(1);
  await until(() => answer, 'the answer at 8,000 ms');
  assert.deepEqual(refused(answer), [202, 'context_attempt_pending']);
  await poll();
  assert.deepEqual(refused(await world.stage('presentation', presentation)), REFUSED, 'the signature is not taken a second time');
  assert.deepEqual([world.actions(), world.record()], [['agreementIdentityAccept'], record]);
  gate.release();
  await until(() => world.protocol().contextChallenge?.answer);
  await turns();
  assert.equal(world.record(), record, 'the late result moves nothing');
  assert.equal((await world.stage('presentation')).body.next, 'context');
  assert.deepEqual([world.actions(), world.sends, world.record().stage], [['agreementIdentityAccept'], ['identity', 'challenge'], 'context']);
  assert.equal((await world.stage('context')).status, 200);
  assert.deepEqual(world.actions(), ['agreementIdentityAccept', 'agreementContextAccept', 'agreementPlan']);

  const failed = await stagedWorld(t), before = await failed.openStage('presentation'), kept = failed.signed.presentation(), held = failed.hold('saved:capability'), wait = failed.points['saved:capability'];
  failed.points['saved:capability'] = async () => { await wait(); throw refusal('seller_unavailable'); };
  const late = failed.stage('presentation', kept);
  await held.reached;
  t.mock.timers.tick(8000);
  assert.deepEqual(refused(await late), [202, 'context_attempt_pending']);
  held.release();
  await turns();
  assert.equal(failed.record(), before);
  assert.equal((await failed.stage('presentation')).body.next, 'context');
  assert.deepEqual(failed.calls.map(({ args }) => args.presentationSignature), [kept.signature, kept.signature], 'the saved presentation is used again');
  assert.deepEqual(failed.sends, ['identity', 'challenge']);

  const moved = await stagedWorld(t), context = await moved.openStage('context');
  moved.points['saved:planned'] = () => { const { planned } = moved.protocol(); moved.write({ protocol: { planned: { ...planned, draft: { ...planned.draft, generatedAt: 1 } } } }); };
  assert.deepEqual(refused(await moved.stage('context')), REFUSED);
  assert.equal(moved.record(), context, 'a plan of another time opens no Agreement step');
});

test('each Start route refuses malformed structure and scopes parser errors to that route', async (t) => {
  let asked = 0;
  for (const preflight of [false, true]) {
    const world = await stagedWorld(t, preflight ? { routerOptions: { startupRefusal: () => { asked += 1; return null; } } } : {});
    const malformed = async (route, body, field, options) => {
      const answer = await world.send(`intent/${route}`, body, options);
      assert.deepEqual([...refused(answer), answer.body.message], [...REFUSED, `malformed request: ${field}`], `${route} ${field}`);
    };
    for (const route of ROUTES) {
      const valid = { token: 'a'.repeat(256), ...(route === 'start' ? { address: 'b'.repeat(128) } : { intent: 'c'.repeat(128) }) }, sized = { token: 256, address: 128, intent: 128, [SIGNATURE[route]]: 300 };
      for (const field of [...Object.keys(valid), ...(SIGNATURE[route] ? [SIGNATURE[route]] : [])]) {
        for (const value of ['', 1, null, {}, ['x'], 'x'.repeat(sized[field] + 1)]) await malformed(route, { ...valid, [field]: value }, field);
        if (field in valid) await malformed(route, { ...valid, [field]: undefined }, field);
      }
      for (const name of ['binding', 'bindingId', 'approval', 'port', 'registry', 'anchorSignature', '__proto__x']) await malformed(route, { ...valid, [name]: 'x' }, 'body');
      if (route === 'context') await malformed(route, { ...valid, signature: 'x' }, 'body');
      await malformed(route, [valid], 'body');
      for (const text of ['{"token":', 'null', '"x"', '7']) await malformed(route, text, 'body');
      const padded = (length) => { const text = JSON.stringify({ ...valid, token: '' }); return text + ' '.repeat(length - text.length); };
      for (const chunked of [false, true]) {
        await malformed(route, padded(65_536), 'token', { chunked });
        await malformed(route, padded(65_537), 'body', { chunked });
      }
      assert.deepEqual(world.reads, { timeline: 0, row: 0, passive: 0 }, route);
      world.quiet();
      const longest = await world.send(`intent/${route}`, { ...valid, ...(SIGNATURE[route] ? { [SIGNATURE[route]]: 's'.repeat(300) } : {}) });
      assert.deepEqual([...refused(longest), world.reads.timeline], [404, 'not_found', 1], `${route}: the longest fields are read`);
      world.forget();
    }
    assert.equal(preflight ? asked > 0 : asked === 0, true);
    for (const [body, status] of [['{"token":', 400], [' '.repeat(65_537), 413]]) {
      const answer = await world.send('report', body);
      assert.deepEqual([answer.status, answer.body.error], [status, undefined], 'another route keeps the parser\'s own answer');
    }
    const broken = await world.send('intent/start', {}, { id: '%ZZ' });
    assert.deepEqual([broken.status, broken.body.error], [400, undefined], 'an error that is not the parser\'s passes on');
  }

  const world = await stagedWorld(t), fill = (length) => `\n"é${'x'.repeat(length)}`, listing = world.protocol().listing;
  world.write({ protocol: { listing: { ...listing, padding: fill(0) } } });
  const start = 65_536 - Buffer.byteLength((await world.start()).text);
  world.write({ protocol: { listing: { ...listing, padding: fill(start) } } });
  const largest = await world.start();
  assert.deepEqual([largest.status, Buffer.byteLength(largest.text), largest.body.start.listing.padding], [200, 65_536, fill(start)]);
  world.write({ protocol: { listing: { ...listing, padding: fill(start + 1) } } });
  const above = await world.start();
  assert.deepEqual([...refused(above), /^answer too large/.test(above.body.message), world.record()], [...REFUSED, true, null]);

  const draft = async (length) => {
    const planning = await stagedWorld(t);
    await planning.openStage('context');
    planning.points['saved:planned'] = () => {
      const draft = structuredClone(planning.protocol().planned.draft);
      draft.terms.deliverable.schemaUrl = fill(length);
      planning.write({ protocol: { planned: planFor(draft) } });
    };
    return { answer: await planning.stage('context'), stage: planning.record().stage };
  };
  const plan = 65_536 - Buffer.byteLength((await draft(0)).answer.text), whole = await draft(plan), over = await draft(plan + 1);
  assert.deepEqual([whole.answer.status, Buffer.byteLength(whole.answer.text), whole.stage], [200, 65_536, 'sign']);
  assert.deepEqual([...refused(over.answer), over.stage], [...REFUSED, 'context']);
});

/** Every client step in order with the stage whose request makes it. */
const STEPS = [['begin', 'agreementBeginAccept'], ['begin', 'agreementIdentity'], ['delegation', 'agreementDelegation'], ['presentation', 'agreementIdentityAccept'],
  ['context', 'agreementContextAccept'], ['context', 'agreementPlan'], ['sign', 'agreementSubmit']];

test('a fee refusal stops each active purchase step', async (t) => {
  const first = await stagedWorld(t);
  first.fail('agreementBeginRequest:entry', refusal('write-fee-cap'));
  assert.deepEqual(refused(await first.start()), [409, 'write-fee-cap']);
  assert.deepEqual([first.actions(), first.nonces, first.record()], [['agreementBeginRequest'], [], null]);
  for (const [stage, action] of STEPS) {
    const world = await stagedWorld(t), record = await world.openStage(stage);
    world.fail(`${action}:entry`, refusal('write-fee-cap'));
    assert.deepEqual(refused(await own(world, stage)), [409, 'write-fee-cap'], action);
    assert.deepEqual([world.actions().at(-1), world.record()], [action, record], action);
  }
});

test('a failed Start leaves no plugin seller key to dispose', async (t) => {
  for (const fail of [(world) => { world.binding = null; }, (world) => world.fail('agreementBeginRequest:entry', refusal('seller_unavailable'))]) {
    const world = await stagedWorld(t), other = world.starts.issue({ ...world.row(), id: 'TEST-other' }, world.wallet.address);
    fail(world);
    assert.notEqual((await world.start()).status, 200);
    assert.deepEqual([world.record(), world.starts.current('TEST-other')], [null, other], 'only this request\'s record is gone');
    assert.deepEqual(Object.keys(world.starts).sort(), ['admit', 'check', 'current', 'get', 'issue', 'mount', 'restarted', 'revoke'], 'a Start store holds records and nothing that signs');
    assert.deepEqual(Object.keys(other).sort(), ['accountId', 'arrival', 'expiresAt', 'id', 'operationId', 'renewal', 'resume', 'stage', 'termsHash', 'wallet']);
  }
});

const STEP_RUNNING = 'An earlier step of this purchase is still being finished. This request signed and sent nothing. Try again shortly.';
const END = { status: 'agreement_rejected', protocol: { stage: 'bootstrap-failed', bootstrapEnd: { kind: 'failed-bootstrap', code: 'seller_rate_limited' } } };
/** One change each, after which a Start issued before it is refused. */
const CHANGES = {
  'a newer Start': (world) => world.start(),
  expiry: (world) => { world.clock.at += 11 * MINUTE; },
  'a closed purchase': (world) => world.write({ status: 'cancelled' }),
  'an ended begin': (world) => world.write(END),
  'a claimed delivery': (world) => { world.delivery = claimed; },
  'another owner of the wallet': (world) => world.relink('acct_other'),
  'another account of the purchase': (world) => { world.relink('acct_other'); world.relink(); world.write({ account_id: 'acct_other' }); },
  'another wallet': (world) => world.write({ terms: JSON.stringify({ ...world.row().terms, buyer: { ...world.row().terms.buyer, wallet: `0x${'44'.repeat(32)}` } }) }),
  'other terms': (world) => world.write({ terms_hash: 'ab'.repeat(32) }),
};

test('each stage route refuses a replaced, expired, closed, relinked or re-termed Start before and after its client call', async (t) => {
  for (const [name, change] of Object.entries(CHANGES)) {
    for (const stage of ROUTES.slice(1)) {
      const world = await stagedWorld(t), { id } = await world.openStage(stage), body = world.signed[stage]();
      await change(world);
      const current = world.record();
      world.forget();
      assert.deepEqual(refused(await world.stage(stage, body, id)), REFUSED, `${stage}: ${name} before`);
      world.quiet();
      assert.equal(world.record(), current, `${stage}: ${name} before`);
    }
    for (const [stage, action] of STEPS) {
      const world = await stagedWorld(t), record = await world.openStage(stage), gate = world.hold(`${action}:end`), late = own(world, stage);
      await gate.reached;
      const made = world.calls.length;
      // While a `begin`, `delegation`, `presentation` or `sign` request runs, a newer Start is refused and replaces nothing.
      const newer = await change(world), next = { begin: 'delegation', delegation: 'presentation', presentation: 'context', sign: 'sign' }[stage], stays = name === 'a newer Start' && next !== undefined;
      const current = world.record();
      assert.equal(current === record, stays || name !== 'a newer Start', `${action}: ${name}`);
      gate.release();
      if (stays) assert.deepEqual([...refused(newer), newer.body.message, (await late).status], [...REFUSED, STEP_RUNNING, 200]);
      else assert.deepEqual(refused(await late), REFUSED, `${action}: ${name} during`);
      // The request whose Start stays goes on: it makes the client's later calls of its step, and its Start gets the next one.
      assert.deepEqual([world.record(), world.actions().slice(made).filter((made) => made !== 'agreementBeginRequest')],
        stays ? [{ ...current, stage: next }, action === 'agreementBeginAccept' ? ['agreementIdentity'] : []] : [current, []], `${action}: ${name} during`);
    }
    for (const point of ['agreementBeginRequest:end', 'nonce']) {
      const world = await stagedWorld(t), gate = world.hold(point), late = world.start();
      await gate.reached;
      delete world.points[point];
      const newer = await change(world), current = name === 'a newer Start' ? world.record() : null;
      gate.release();
      const answer = await late;
      assert.deepEqual([...refused(answer), answer.body.start], [...REFUSED, undefined], `start at ${point}: ${name}`);
      assert.equal(world.record(), current, `start at ${point}: ${name}`);
      if (name === 'a newer Start') assert.equal(newer.status, 200, 'the begin message is saved, so the newer Start needs no client step');
      if (name === 'an ended begin') assert.equal((await world.start()).body.start.resume.kind, 'failed');
      if (name === 'a closed purchase') assert.deepEqual(refused(await world.start()), REFUSED);
    }
  }
  for (const stage of ROUTES.slice(1)) {
    const world = await stagedWorld(t), record = await world.openStage(stage);
    for (const other of ROUTES.slice(1)) if (other !== stage) assert.deepEqual(refused(await world.stage(other, SIGNATURE[other] ? { [SIGNATURE[other]]: 'x' } : {})), REFUSED, `${other} while ${stage} is open`);
    assert.deepEqual(refused(await world.stage(stage, world.signed[stage](), 'unknown')), REFUSED);
    world.quiet();
    assert.equal(world.record(), record);
  }

  // A client step that answers for another purchase moves nothing, and neither does a begin message that is not the saved one.
  const another = (result) => ({ ...result, operation: { ...result.operation, id: 'pur_other' } });
  for (const [stage, action] of STEPS) {
    const world = await stagedWorld(t), record = await world.openStage(stage);
    world.alters[action] = another;
    assert.deepEqual(refused(await own(world, stage)), REFUSED, `${action}: another purchase`);
    assert.deepEqual([world.record(), world.actions().at(-1)], [record, action], action);
  }
  for (const [name, alter] of [['another purchase', another], ['another message', (result) => ({ ...result, message: 'TEST other' })]]) {
    const world = await stagedWorld(t);
    world.alters.agreementBeginRequest = alter;
    assert.deepEqual([refused(await world.start()), world.record(), world.nonces], [REFUSED, null, []], name);
  }
  const alteredAnswers = [
    ['begin', 'agreementBeginAccept', (result) => ({ ...result, claim: `did:demos:agent:${'99'.repeat(32)}` })],
    ['begin', 'agreementIdentity', (result) => ({ ...result, delegation: { ...result.delegation, message: 'TEST other delegation' } })],
    ['delegation', 'agreementDelegation', (result) => ({ ...result, message: 'TEST other identity' })],
  ];
  for (const [stage, action, alter] of alteredAnswers) {
    const world = await stagedWorld(t), record = await world.openStage(stage);
    world.alters[action] = alter;
    assert.deepEqual(refused(await own(world, stage)), REFUSED, `${action}: altered answer`);
    assert.deepEqual([world.record(), world.actions().at(-1)], [record, action], `${action}: altered answer moves nothing`);
  }

  // The answer comes from the purchase as it stands after the last await.
  const world = await stagedWorld(t);
  await world.start();
  const gate = world.hold('nonce'), late = world.start();
  await gate.reached;
  world.saveThrough('signatures');
  world.delivery = { ...claimed, state: 'issued' };
  gate.release();
  assert.deepEqual((await late).body.start.resume.delivery, { id: claimed.id, state: 'issued' });
  world.delivery = claimed;
  assert.equal((await world.start()).body.start.resume.kind, 'create-recovery');

  const ended = await stagedWorld(t);
  ended.write(END);
  assert.equal((await ended.start()).body.start.resume.kind, 'failed', 'an end saved before the Start is answered, closed or not');
  const closed = await stagedWorld(t);
  closed.write({ status: 'expired' });
  assert.deepEqual(refused(await closed.start()), REFUSED);
  closed.quiet();
  const plain = await stagedWorld(t);
  plain.write({ terms: JSON.stringify({ ...plain.row().terms, protocol: { ...plain.row().terms.protocol, wireProfile: null } }) });
  assert.deepEqual(refused(await plain.start()), [409, 'intent_unsupported']);
  plain.quiet();
});

test('a Start of a purchase that is over is answered while an earlier step request still runs, and replaces its Start', async (t) => {
  for (const [stage, action, name, kind] of [['begin', 'agreementBeginAccept', 'an ended begin', 'failed'], ['delegation', 'agreementDelegation', 'an ended begin', 'failed'], ['sign', 'agreementSubmit', 'an ended begin', 'failed'], ['sign', 'agreementSubmit', 'a claimed delivery', 'create-recovery']]) {
    const world = await stagedWorld(t), record = await world.openStage(stage), gate = world.hold(`${action}:end`), late = own(world, stage);
    await gate.reached;
    CHANGES[name](world);
    const { status, body } = await world.start(), current = world.record();
    assert.deepEqual([status, body.start?.resume.kind, body.message], [200, kind, undefined], `${stage}: ${name}`);
    assert.notEqual(current.id, record.id);
    gate.release();
    assert.deepEqual([refused(await late), world.record()], [REFUSED, current], `${stage}: ${name}`);
  }
});

test('the Start answer and the Start factory carry the same fee ceiling string the two purchase factories received', async (t) => {
  const { h, user, services, made, purchase, start } = await runningServer(t, (read) => String(18_000_000_000n + BigInt(read)));
  await openClientService(h, user, services);
  const fees = new Map(made);
  assert.deepEqual([...fees.keys()].sort(), ['createProtocolPurchases', 'createPurchaseService']);
  const answer = await start();
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  for (const [name, fee] of made) assert.equal(fee, '18000000001', name);
  assert.equal(answer.body.paidWriteFeeCeilingOs, '18000000001');
  assert.equal(h.app.services.switchOn.starts.get(answer.body.start.intent.id).operationId, purchase.id, 'the router uses the composed Starts');
});

test('two unfinished requests cannot send twice', async (t) => {
  const joined = async (world) => {
    const gate = world.hold('agreementDelegation:end'), body = world.signed.delegation(), before = world.reads.timeline;
    const first = world.stage('delegation', body);
    await gate.reached;
    const second = world.stage('delegation', body);
    await until(() => world.reads.timeline === before + 2);
    await turns();
    return { gate, first, second, body };
  };
  const world = await stagedWorld(t);
  await world.openStage('delegation');
  const both = await joined(world);
  assert.deepEqual(refused(await atOnce(world.stage('delegation', { delegationSignature: 'other' }), 'another body')), REFUSED, 'another body');
  both.gate.release();
  const [first, second] = await Promise.all([both.first, both.second]);
  assert.deepEqual([first.status, second.status, second.text], [200, 200, first.text]);
  assert.deepEqual([world.actions(), world.sends, world.record().stage], [['agreementDelegation'], ['bootstrap'], 'presentation']);

  const refusing = await stagedWorld(t);
  await refusing.openStage('delegation');
  const hold = refusing.hold('agreementDelegation:entry'), take = refusing.points['agreementDelegation:entry'];
  refusing.points['agreementDelegation:entry'] = async () => { await take(); throw refusal('session_refused', 'TEST no'); };
  const pair = [own(refusing, 'delegation')];
  await hold.reached;
  pair.push(own(refusing, 'delegation'));
  await until(() => refusing.reads.timeline === 2);
  await turns();
  hold.release();
  const answers = await Promise.all(pair);
  assert.deepEqual([refused(answers[0]), answers[1].text], [[409, 'session_refused'], answers[0].text]);
  assert.deepEqual(refusing.actions(), ['agreementDelegation']);
  delete refusing.points['agreementDelegation:entry'];
  assert.equal((await own(refusing, 'delegation')).status, 200, 'the failed request holds nothing back');

  for (const [name, change] of Object.entries(CHANGES)) {
    const other = await stagedWorld(t);
    await other.openStage('delegation');
    const late = await joined(other);
    const record = other.record(), newer = await change(other), stays = name === 'a newer Start';
    if (stays) assert.deepEqual([...refused(newer), newer.body.message, other.record()], [...REFUSED, STEP_RUNNING, record], 'the newer Start replaces nothing while the older request runs');
    late.gate.release();
    const answers = await Promise.all([late.first, late.second]);
    if (stays) assert.deepEqual([answers.map(({ status }) => status), answers[1].text], [[200, 200], answers[0].text], 'both requests get the one answer');
    else assert.deepEqual(answers.map(refused), [REFUSED, REFUSED], name);
    assert.deepEqual([other.actions(), other.sends], [['agreementDelegation'], ['bootstrap']], name);
  }
  // A change after the first request's own last check still stops the one that joined it.
  const after = await stagedWorld(t);
  await after.openStage('delegation');
  const landed = await joined(after);
  after.points.read = () => { if (after.record().stage === 'presentation') { delete after.points.read; after.unlink(); } };
  landed.gate.release();
  assert.deepEqual((await Promise.all([landed.first, landed.second])).map(({ status }) => status), [200, 409]);

  // A purchase closed after the shared delegation landed still stops the request that joined it.
  const closedAfter = await stagedWorld(t);
  await closedAfter.openStage('delegation');
  const shared = await joined(closedAfter);
  closedAfter.points.read = () => { if (closedAfter.record().stage === 'presentation') { delete closedAfter.points.read; closedAfter.write({ status: 'cancelled' }); } };
  shared.gate.release();
  const [firstShared, secondShared] = await Promise.all([shared.first, shared.second]);
  assert.deepEqual([firstShared.status, refused(secondShared)], [200, REFUSED]);

  for (const stage of ['begin', 'presentation', 'context', 'sign']) {
    const action = STEPS.find(([name]) => name === stage)[1], other = await stagedWorld(t), record = await other.openStage(stage), gate = other.hold(`${action}:entry`), body = other.signed[stage](), running = other.stage(stage, body);
    await gate.reached;
    for (const again of [body, ...(SIGNATURE[stage] ? [{ [SIGNATURE[stage]]: 'other' }] : [])]) assert.deepEqual(refused(await atOnce(other.stage(stage, again), stage)), REFUSED, stage);
    if (stage === 'presentation') assert.deepEqual(refused(await atOnce(other.stage(stage), stage)), [202, 'context_attempt_pending']);
    assert.deepEqual([other.actions(), other.record()], [[action], record], stage);
    gate.release();
    assert.equal((await running).status, 200, stage);
    assert.equal(other.actions().filter((name) => name === action).length, 1, stage);
  }
  for (const [stage, action] of STEPS) {
    const other = await stagedWorld(t);
    await other.openStage(stage);
    other.fail(`${action}:entry`, new Error('TEST broken'));
    assert.equal((await own(other, stage)).status, 500, action);
    const retry = await other.stage(stage, action === 'agreementIdentity' ? {} : other.signed[stage]());
    assert.equal(retry.status, 200, `${action}: the slot is free again: ${retry.text}`);
  }
});
