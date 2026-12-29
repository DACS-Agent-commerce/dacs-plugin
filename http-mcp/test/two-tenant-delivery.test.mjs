// Two buyers side by side past the preparation of a purchase: the Start routes, the CREATE routes, their evidence routes and the
// mounted native relay, on the enabled app with the purchase hold lifted for this process.
//
// Each purchase is made by the real prepare. No seller answers here, so what a seller's answer would lead to is seeded through the
// app's own stores: a purchase whose Agreement is planned, its CREATE request handed to the delivery store, and its Start. A
// buyer's own request then runs through the real routes from there. Nothing is signed for the chain and nothing is sent.
import './helpers/lift-purchase-hold.mjs';
import { signingProtocol } from './helpers/saved-agreement.mjs';
import test from 'node:test';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const { DEVNET_AGREEMENT_KIND, DEVNET_AGREEMENT_PROFILE } = await import('@kynesyslabs/dacs-client');
const { TP1_APPROVED_IDENTITY_RECORD } = await import('@kynesyslabs/dacs/wire');
const { act, post, routeInventory, said, twoTenants, withoutEffect } = await import('./helpers/two-tenants.mjs');
const { LISTING, SELLER, admittedSessionWorld } = await import('./helpers/admitted-session.mjs');
const { TEST_FEE_LIMIT } = await import('./helpers/fee-limits.mjs');
const { START_ROUTES } = await import('./helpers/start-routes.mjs');
const { makeStagedFixture, UUID_V4 } = await import('./helpers/start-staged-tp1-world.mjs');
const { signInPage } = await import('./helpers/wallet-link.mjs');
const { RELAY_ACCESS_HEADER } = await import('../src/wallet/relay-access.mjs');
const { RPC_PATH, BINDING_PATH } = await import('./helpers/relay-world.mjs');
const { walletLane } = await import('../src/portal/agreement-create-lane.mjs');

const UNKNOWN = 'pur_AAAAAAAAAAAAAAAA', UNKNOWN_START = 'x'.repeat(22), UNKNOWN_JOURNAL = 'j'.repeat(43), HASH = 'ab'.repeat(32);
const { chainIdentity } = TP1_APPROVED_IDENTITY_RECORD, NETWORK = 'demos-testnet';

/** The enabled app with two buyers, each with one prepared purchase in `mine` and `yours`. */
async function buyers(t, settings) {
  const world = await admittedSessionWorld(t, { settings: { intentApproval: 'on', rateLimitPerMinute: 100_000, ...settings } }), { h, node } = world;
  const counters = () => ({ seller: world.counters.sellerRequests, signer: world.counters.walletRequests, relay: node.reads.length + node.writes.length });
  const { a, b } = await twoTenants(h), [mine, yours] = [await prepared(a), await prepared(b)];
  return { world, h, node, counters, a, b, mine, yours };
}
async function prepared(buyer) {
  const { ok, value } = await buyer.call('prepare_purchase', { listingId: LISTING.listingId, version: LISTING.listingVersion, seller: SELLER.claim, protocol: 'dacs-sr2-wallet-agreement', idempotencyKey: 'same-key' });
  assert.ok(ok, JSON.stringify(value));
  return { id: value.operationId, token: new URLSearchParams(new URL(value.approvalUrl).hash.slice(1)).get('t') };
}
const PREFIX = 'POST /portal/api/purchase/:id/';
const actions = (h) => routeInventory(h.app.app).filter((line) => line.startsWith(PREFIX)).map((line) => line.slice(PREFIX.length));
const startOf = (h, buyer, { id }) => h.app.services.switchOn.starts.issue(h.app.services.ops.get(buyer.accountId, id), buyer.address);

/** Saves a planned Agreement on the purchase and hands its CREATE request to the delivery store, bound to a live Start; resolves both ids. */
async function issued(h, buyer, purchase) {
  const { switchOn, ops } = h.app.services, saved = ops.get(buyer.accountId, purchase.id), { jobId } = saved.terms.protocol;
  h.app.db.prepare('UPDATE operations SET state = ? WHERE id = ?').run(JSON.stringify({ ...saved.state, protocol: { ...saved.state.protocol, ...signingProtocol({ jobId, signature: 'TEST-signed' }) } }), purchase.id);
  switchOn.reserveEffectIds({ operationId: purchase.id, accountId: buyer.accountId, wallet: buyer.address, effect: 'agreementIdentity' });
  const request = { kind: DEVNET_AGREEMENT_KIND, profile: DEVNET_AGREEMENT_PROFILE, artifactKind: 'Agreement', network: NETWORK, owner: `did:demos:agent:${buyer.address.slice(2)}`, jobId, logicalAddress: 'agreement',
    contentHash: 'content', envelopeHash: 'envelope', transaction: { content: { chainIdentity, nonce: 1 } } };
  const answer = await switchOn.delivery.walletFactoryFor(purchase.id)().request({ method: 'sendTransaction', params: [request] }, TEST_FEE_LIMIT);
  assert.equal(answer.error.code, 'outcome_unknown', 'the request waits for the buyer\'s page');
  const start = startOf(h, buyer, purchase);
  return { start: start.id, lane: walletLane({ network: NETWORK, chainIdentity, address: buyer.address }) };
}
/** Asks the CREATE challenge of the buyer's own purchase and signs it. */
async function signedClaim(h, buyer, purchase, { start }) {
  const { status, body } = await act(h, purchase.id, 'agreement-create/challenge', { token: purchase.token, start });
  assert.equal(status, 200, JSON.stringify(body));
  return { challengeId: body.challengeId, message: body.message, feeCeilingOs: body.delivery.feeCeilingOs, signature: buyer.wallet.signHex(body.message) };
}

test('no purchase action takes the other buyer\'s token or wallet', async (t) => {
  const { h, node, counters, a, b, mine, yours } = await buyers(t);

  await t.test('every mounted action answers a foreign purchase as an unknown one', async () => {
    const mounted = actions(h);
    assert.ok(mounted.length >= 27, `${mounted.length} actions`);
    for (const action of mounted) {
      const asked = (id, given) => withoutEffect(h, counters, action, async () => said(await act(h, id, action, { address: b.address, ...given })));
      const foreign = await asked(mine.id, { token: yours.token });
      assert.deepEqual([foreign.status, foreign.body.error], [404, 'not_found'], action);
      assert.deepEqual(await asked(UNKNOWN, { token: yours.token }), foreign, `${action}: an unknown purchase`);
      const bare = await asked(mine.id, {});
      if (action.startsWith('agreement-create/')) {
        assert.deepEqual([bare.status, bare.body.error], [400, 'invalid_request'], `${action}: no token`);
        assert.deepEqual(await asked(UNKNOWN, {}), bare, `${action}: unknown purchase with no token`);
      } else if (action.startsWith('intent/')) {
        assert.deepEqual([bare.status, bare.body.error], [409, 'intent_refused'], `${action}: no token`);
        assert.deepEqual(await asked(UNKNOWN, {}), bare, `${action}: unknown purchase with no token`);
      } else assert.deepEqual(bare, foreign, `${action}: no token`);
    }
  });

  await t.test('the buyer\'s own token does not carry another wallet', async () => {
    const rows = () => h.app.db.prepare('SELECT * FROM purchase_session_recovery ORDER BY rowid').all().map((row) => ({ ...row }));
    // Each purchase was saved with its own recovery row, and no request here changes one.
    const saved = rows();
    assert.deepEqual(saved.map(({ operation_id: id, account_id: accountId, wallet, state, revision }) => [id, accountId, wallet, state, revision]),
      [[mine.id, a.accountId, a.address, 'active', 1], [yours.id, b.accountId, b.address, 'active', 1]]);
    const send = async (action, address) => said(await act(h, mine.id, action, { token: mine.token, address }));
    for (const [action, code] of [['intent/start', 'wrong_wallet'], ['agreement/identity', 'wrong_wallet'], ['challenge', 'wrong_wallet']]) {
      // Refused before anything is saved and before the node is read.
      const asked = (address) => withoutEffect(h, counters, action, () => send(action, address)), foreign = await asked(b.address);
      assert.deepEqual([foreign.status, foreign.body.error], [409, code], action);
      assert.deepEqual(await asked(`0x${'ee'.repeat(32)}`), foreign, `${action}: a wallet of nobody`);
    }
    // The five later Start routes reject an extra wallet field and refuse any call once the purchase's wallet left its account.
    const laterStart = START_ROUTES.filter((route) => route !== 'intent/start'), ownStart = startOf(h, a, mine);
    for (const action of laterStart) {
      const extraWallet = await withoutEffect(h, counters, `${action} extra wallet`, async () => said(await post(h, `/portal/api/purchase/${mine.id}/${action}`, { token: mine.token, intent: ownStart.id, address: b.address }, { origin: h.config.publicOrigin })));
      assert.deepEqual([extraWallet.status, extraWallet.body.error], [409, 'intent_refused'], `${action}: another wallet field`);
    }
    const moveWallet = h.app.db.prepare('UPDATE wallets SET account_id = ? WHERE address = ?');
    moveWallet.run(b.accountId, a.address);
    try {
      for (const action of START_ROUTES) {
        const moved = await withoutEffect(h, counters, `${action} moved wallet`, async () => said(await act(h, mine.id, action, { token: mine.token, address: a.address, start: ownStart.id })));
        assert.deepEqual([moved.status, moved.body.error], [404, 'not_found'], `${action}: wallet moved to another account`);
        assert.deepEqual(await withoutEffect(h, counters, `${action} unknown`, async () => said(await act(h, UNKNOWN, action, { token: mine.token, address: a.address, start: ownStart.id }))), moved, `${action}: moved wallet matches unknown`);
      }
    } finally { moveWallet.run(a.accountId, a.address); }
    assert.deepEqual(rows(), saved);
    // The purchase's own wallet passes that check and the recovery gate behind it, and nothing is sent.
    const sends = node.writes.length, own = await send('agreement/identity', a.address);
    // This session's client has no signing step to offer yet, which it says only behind both.
    assert.deepEqual([own.status, own.body.error], [409, 'invalid_state']);
    assert.deepEqual(rows(), saved);
    assert.equal(node.writes.length, sends);
  });

  await t.test('no later Start route takes the other buyer\'s Start', async () => {
    const [first, second] = [startOf(h, a, mine), startOf(h, b, yours)], later = START_ROUTES.filter((route) => route !== 'intent/start');
    assert.equal(later.length, 5);
    for (const action of later) {
      const asked = (purchase, start) => withoutEffect(h, counters, action, async () => said(await act(h, purchase.id, action, { token: purchase.token, start })));
      const unknown = await asked(yours, UNKNOWN_START);
      assert.deepEqual([unknown.status, unknown.body.error], [409, 'intent_refused'], action);
      assert.match(unknown.body.message, /^this purchase start is unknown or was replaced\./, action);
      assert.deepEqual(await asked(yours, first.id), unknown, `${action}: the other buyer's Start on the own purchase`);
      assert.deepEqual(await asked(mine, second.id), unknown, `${action}: the own Start on the other purchase`);
      // Together with a request of its owner the answers stay the same.
      const [own, foreign] = await Promise.all([act(h, mine.id, action, { token: mine.token, start: first.id }), act(h, yours.id, action, { token: yours.token, start: first.id })]);
      assert.deepEqual(said(foreign), unknown, `${action}: beside the owner's request`);
      // The owner's Start is known: its purchase is at another step.
      assert.deepEqual([own.status, own.body.error], [409, 'intent_refused'], action);
      assert.match(own.body.message, /^this step is not open for this purchase start\./, action);
    }
  });

  await t.test('while writes are stopped none of the six Start routes saves a Start record or reserves a recovery row', async (t) => {
    const fx = await makeStagedFixture({ resumeKind: 'begin', needsProof: true, buyerAddress: a.address });
    const tp1Terms = structuredClone(fx.input.view.terms);
    tp1Terms.buyer = { accountId: a.accountId, wallet: a.address };
    tp1Terms.protocol.profile = 'dacs-chatgpt-plugin/sr2-wallet-agreement/v1';
    const buyerDid = `did:demos:agent:${a.address.slice(2)}`;
    const scope = { ...fx.scope, buyer: buyerDid, jobId: tp1Terms.protocol.jobId };
    const challengeScope = { buyer: buyerDid, seller: tp1Terms.seller.claim, jobId: tp1Terms.protocol.jobId, listingPin: scope.listingPin, generatedAt: fx.generatedAt };
    const proofPayload = { requestId: UUID_V4, buyer: buyerDid, seller: scope.seller, jobId: scope.jobId, listingPin: scope.listingPin,
      expiresAt: scope.expiresAt, scopeHash: sha256Hex(canonicalize(scope)) };
    const claimDid = `did:demos:agent:${fx.delegation.payload.sessionPublicKey}`;
    const created = h.app.services.ops.createIdempotent({
      accountId: a.accountId, kind: 'purchase', idempotencyKey: 'start-stopped-tp1', request: { key: 'start-stopped-tp1' }, status: 'agreement_pending',
      terms: tp1Terms, termsHash: sha256Hex(canonicalize(tp1Terms)), jobId: tp1Terms.protocol.jobId,
      state: { protocol: { stage: 'identity', listing: fx.input.start.listing } },
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
    const p = { id: created.operation.id, token: created.handoffToken };
    const recRows = () => h.app.db.prepare('SELECT operation_id FROM purchase_session_recovery WHERE operation_id = ?').all(p.id);
    const killPath = join(h.dataDir, 'KILL');
    t.after(() => rmSync(killPath, { force: true }));
    const saveProto = (patch) => {
      const cur = h.app.services.ops.get(a.accountId, p.id);
      h.app.db.prepare('UPDATE operations SET state = ? WHERE id = ?').run(JSON.stringify({ ...cur.state, protocol: { ...cur.state.protocol, ...patch } }), p.id);
    };
    const issueForStage = async (patch) => {
      rmSync(killPath, { force: true });
      saveProto(patch);
      const opened = await post(h, `/portal/api/purchase/${p.id}/intent/start`, { token: p.token, address: a.address, buyerClick: true }, { origin: h.config.publicOrigin });
      assert.equal(opened.status, 200, JSON.stringify(opened.body));
      h.app.db.prepare('DELETE FROM purchase_session_recovery WHERE operation_id = ?').run(p.id);
      writeFileSync(killPath, '');
      return opened.body.start.intent.id;
    };

    const beginSaved = { sessionBegin: { requestId: UUID_V4, scope, challengeScope, proofPayload, buyerProofMessage: `dacs-session-begin:v1:${canonicalize(proofPayload)}` } };
    const beginClaimed = { sessionBegin: { ...beginSaved.sessionBegin, claim: claimDid, body: { requestId: UUID_V4, scope, challengeScope, buyerProof: { payload: proofPayload, signature: 'sig' } } } };
    const draftSaved = { ...beginClaimed, sessionDelegation: { payload: { ...fx.delegation.payload, buyer: buyerDid, seller: tp1Terms.seller.claim, jobId: tp1Terms.protocol.jobId, listingPin: scope.listingPin } }, delegationMessage: fx.delegation.message };
    const presSaved = { ...draftSaved, sessionDelegation: { ...draftSaved.sessionDelegation, signature: 'del-sig' }, challenge: fx.challenge, challengeScope, identity: { bundle: fx.bundle, message: fx.identityMessage }, buyerBundle: { ...fx.bundle, presentation: { kind: 'per-claim', signatures: [{ ref: buyerDid, signature: 'pres-sig' }] } } };
    const ctxSaved = { ...presSaved, contextChallenge: { answer: { sessionNonce: fx.challenge.sessionNonce, expiresAt: fx.challenge.expiresAt } } };
    const signSaved = { ...ctxSaved, contextAcceptance: { requestId: 'ctx-1', resolved: { disposition: 'present' } }, ...signingProtocol({ draft: fx.draft }) };

    await t.test('intent/start (fresh and resumed)', async () => {
      // A first Start of this run, which ends at the unverified Listing; saved steps go on only for a purchase that started in this run.
      const first = await act(h, p.id, 'intent/start', { token: p.token, address: a.address });
      assert.deepEqual([first.status, h.app.services.switchOn.starts.current(p.id)], [409, null], JSON.stringify(first.body));
      h.app.db.prepare('DELETE FROM purchase_session_recovery WHERE operation_id = ?').run(p.id);
      writeFileSync(killPath, '');
      const fresh = await act(h, p.id, 'intent/start', { token: p.token, address: a.address });
      assert.deepEqual([fresh.status, fresh.body.error], [409, 'writes_stopped'], 'intent/start fresh under KILL');
      assert.deepEqual(recRows(), [], 'intent/start fresh under KILL writes no recovery row');
      saveProto(beginSaved);
      const resumed = await act(h, p.id, 'intent/start', { token: p.token, address: a.address });
      assert.deepEqual([resumed.status, resumed.body.error], [409, 'writes_stopped'], 'intent/start resumed under KILL');
      assert.equal(h.app.services.switchOn.starts.current(p.id), null, 'intent/start resumed under KILL issues no Start record');
    });

    await t.test('intent/begin', async () => {
      const beginStart = await issueForStage(beginClaimed);
      const beginRes = await post(h, `/portal/api/purchase/${p.id}/intent/begin`, { token: p.token, intent: beginStart }, { origin: h.config.publicOrigin });
      assert.deepEqual(recRows(), [], 'intent/begin under KILL writes no recovery row');
      assert.deepEqual([beginRes.status, beginRes.body.error], [409, 'writes_stopped'], 'intent/begin under KILL');
    });

    await t.test('intent/delegation', async () => {
      const delStart = await issueForStage(draftSaved);
      const delRes = await act(h, p.id, 'intent/delegation', { token: p.token, start: delStart });
      assert.deepEqual(recRows(), [], 'intent/delegation under KILL writes no recovery row');
      assert.deepEqual([delRes.status, delRes.body.error], [409, 'writes_stopped'], 'intent/delegation under KILL');
    });

    await t.test('intent/presentation', async () => {
      const presStart = await issueForStage(presSaved);
      const presRes = await post(h, `/portal/api/purchase/${p.id}/intent/presentation`, { token: p.token, intent: presStart }, { origin: h.config.publicOrigin });
      assert.deepEqual(recRows(), [], 'intent/presentation under KILL writes no recovery row');
      assert.deepEqual([presRes.status, presRes.body.error], [409, 'writes_stopped'], 'intent/presentation under KILL');
    });

    await t.test('intent/context', async () => {
      const ctxStart = await issueForStage(ctxSaved);
      const ctxRes = await act(h, p.id, 'intent/context', { token: p.token, start: ctxStart });
      assert.deepEqual(recRows(), [], 'intent/context under KILL writes no recovery row');
      assert.deepEqual([ctxRes.status, ctxRes.body.error], [409, 'writes_stopped'], 'intent/context under KILL');
    });

    await t.test('intent/sign', async () => {
      const signStart = await issueForStage(signSaved);
      const signRes = await act(h, p.id, 'intent/sign', { token: p.token, start: signStart });
      assert.deepEqual(recRows(), [], 'intent/sign under KILL writes no recovery row');
      assert.deepEqual([signRes.status, signRes.body.error], [409, 'writes_stopped'], 'intent/sign under KILL');
    });
  });
});

test('a CREATE request, its challenge and its journal belong to one buyer', async (t) => {
  const { world, h, node, counters, a, b, mine, yours } = await buyers(t), { delivery } = h.app.services.switchOn;
  const [own, other] = [await issued(h, a, mine), await issued(h, b, yours)];
  const events = () => h.app.db.prepare('SELECT count(*) AS n FROM agreement_create_events').get().n;
  const refused = async (id, action, given, code, status) => {
    const answer = await withoutEffect(h, counters, action, async () => said(await act(h, id, action, given)));
    assert.deepEqual([answer.status, answer.body.error], [status, code], action);
    assert.ok(!JSON.stringify(answer.body).includes(own.start), action);
    return answer;
  };

  await t.test('the challenge needs the own Start', async () => {
    const unknown = await refused(yours.id, 'agreement-create/challenge', { token: yours.token, start: UNKNOWN_START }, 'start_not_live', 409);
    assert.deepEqual(await refused(yours.id, 'agreement-create/challenge', { token: yours.token, start: own.start }, 'start_not_live', 409), unknown);
    assert.deepEqual(await refused(mine.id, 'agreement-create/challenge', { token: mine.token, start: other.start }, 'start_not_live', 409), unknown);
  });

  let claimed, foreignClaim, theirs;
  await t.test('the claim needs the own challenge and the own wallet\'s signature', async () => {
    const claim = await signedClaim(h, a, mine, own), { feeCeilingOs } = claim;
    foreignClaim = await signedClaim(h, b, yours, other);
    const unconsumed = () => h.app.db.prepare('SELECT consumed_at FROM challenges WHERE id = ?').get(claim.challengeId).consumed_at;
    // A's challenge on B's purchase, signed by either wallet, is an unknown challenge.
    const unknown = await refused(yours.id, 'agreement-create/claim', { token: yours.token, challengeId: 'chl_unknown', signature: b.wallet.signHex(claim.message), feeCeilingOs }, 'unknown_challenge', 400);
    for (const signer of [a, b]) assert.deepEqual(await refused(yours.id, 'agreement-create/claim', { token: yours.token, challengeId: claim.challengeId, signature: signer.wallet.signHex(claim.message), feeCeilingOs }, 'unknown_challenge', 400), unknown);
    assert.deepEqual(await refused(mine.id, 'agreement-create/claim', { token: mine.token, challengeId: foreignClaim.challengeId, signature: foreignClaim.signature, feeCeilingOs }, 'unknown_challenge', 400), unknown);
    await refused(mine.id, 'agreement-create/claim', { token: mine.token, challengeId: claim.challengeId, signature: b.wallet.signHex(claim.message), feeCeilingOs }, 'bad_signature', 400);
    await refused(mine.id, 'agreement-create/claim', { token: yours.token, challengeId: claim.challengeId, signature: claim.signature, feeCeilingOs }, 'not_found', 404);
    assert.equal(unconsumed(), null, 'no refusal used the challenge up');

    // The owner's claim from two browsers at once: one of them gets the request and its capabilities, once.
    const answers = (await Promise.all([{}, { ...b.bearer(), cookie: b.jar.header(h.origin + '/portal/api') }].map((headers) => act(h, mine.id, 'agreement-create/claim', { token: mine.token, ...claim, headers })))).map(said);
    assert.deepEqual(answers.map(({ status }) => status), [200, 200], JSON.stringify(answers));
    const given = answers.filter(({ body }) => body.journalCapability);
    assert.equal(given.length, 1);
    [{ body: claimed }] = given;
    assert.ok(claimed.relayAccess.capability);
    const [{ body: rest }] = answers.filter(({ body }) => !body.journalCapability);
    assert.deepEqual(rest, { delivery: { id: claimed.delivery.id, state: 'claimed' } });
    assert.notEqual(unconsumed(), null);
    theirs = (await act(h, yours.id, 'agreement-create/claim', { token: yours.token, ...foreignClaim })).body;
    assert.ok(theirs.journalCapability);
  });

  // What each evidence route and the recovery pass take for the own purchase, and every way to exchange one part with the other buyer.
  const given = { 'agreement-create/journal': { lane: own.lane }, 'agreement-create/result': { hash: HASH }, 'agreement-create/retire': {}, 'agreement-create/pass': { start: own.start, hash: HASH } };
  const foreignParts = async () => {
    for (const [action, fields] of Object.entries(given)) {
      const asked = (id, more) => refused(id, action, { ...fields, ...more }, 'not_found', 404);
      const unknown = await asked(mine.id, { token: mine.token, journal: UNKNOWN_JOURNAL });
      for (const [id, token, journal] of [[mine.id, mine.token, theirs.journalCapability], [mine.id, yours.token, theirs.journalCapability], [mine.id, yours.token, claimed.journalCapability], [yours.id, yours.token, claimed.journalCapability],
        [UNKNOWN, yours.token, claimed.journalCapability], [claimed.delivery.id, mine.token, claimed.journalCapability], [mine.id, claimed.delivery.id, claimed.journalCapability], [mine.id, mine.token, claimed.delivery.id]]) {
        assert.deepEqual(await asked(id, { token, journal }), unknown, action);
      }
    }
  };
  const readOwn = async () => said(await act(h, mine.id, 'agreement-create/journal', { token: mine.token, journal: claimed.journalCapability, lane: own.lane }));

  await t.test('the journal, the result, the retirement and the pass need both the own token and the own journal capability', async () => {
    const before = events();
    await foreignParts();
    assert.equal(events(), before);
    // A lane of the other wallet is not in this journal.
    await refused(mine.id, 'agreement-create/journal', { token: mine.token, journal: claimed.journalCapability, lane: other.lane }, 'not_found', 404);
    assert.deepEqual(await readOwn(), { status: 200, body: { record: null } });
    const pass = await act(h, mine.id, 'agreement-create/pass', { token: mine.token, journal: claimed.journalCapability, start: startOf(h, a, mine).id, hash: HASH });
    assert.notEqual(pass.status, 404, JSON.stringify(pass.body));
    for (const action of ['agreement-create/result', 'agreement-create/retire']) assert.notEqual((await act(h, mine.id, action, { token: mine.token, journal: claimed.journalCapability, ...given[action] })).status, 404, action);
  });

  await t.test('a CREATE whose wallet left its account is unknown to everyone', async () => {
    const wallet = h.app.db.prepare('UPDATE wallets SET account_id = ? WHERE address = ?');
    wallet.run(b.accountId, a.address);
    const asked = [['agreement-create/challenge', { start: own.start }], ['agreement-create/claim', { challengeId: foreignClaim.challengeId, signature: foreignClaim.signature, feeCeilingOs: foreignClaim.feeCeilingOs }], ...Object.entries(given)];
    for (const [action, fields] of asked) for (const { token } of [mine, yours]) await refused(mine.id, action, { ...fields, token, journal: claimed.journalCapability }, 'not_found', 404);
    wallet.run(a.accountId, a.address);
    assert.deepEqual(await readOwn(), { status: 200, body: { record: null } }, 'and its own again with the wallet');
  });

  await t.test('after a restart the kept purchases, Starts and journals are still one buyer\'s each', async () => {
    await world.restart();
    for (const action of actions(h)) {
      const asked = (id) => withoutEffect(h, counters, action, async () => said(await act(h, id, action, { token: yours.token, address: b.address, start: other.start, journal: theirs.journalCapability })));
      const foreign = await asked(mine.id);
      assert.deepEqual([foreign.status, foreign.body.error], [404, 'not_found'], action);
      assert.deepEqual(await asked(UNKNOWN), foreign, action);
    }
    await foreignParts();
    assert.deepEqual(await readOwn(), { status: 200, body: { record: null } }, 'the own journal is still readable');
    // The old Start is gone for everyone, and what could act is held for the owner.
    for (const [purchase, start] of [[mine, own.start], [mine, other.start], [mine, UNKNOWN_START]]) await refused(purchase.id, 'agreement-create/challenge', { token: purchase.token, start }, 'start_not_live', 409);
    for (const action of ['agreement/identity', 'agreement/plan', 'agreement/sign', 'protocol/recheck', 'completion/request', 'handoff']) {
      const answer = await withoutEffect(h, counters, action, () => act(h, mine.id, action, { token: mine.token, address: a.address }));
      assert.deepEqual([answer.status, answer.body.error], [409, 'recovery_held'], action);
    }
    assert.deepEqual(h.app.services.switchOn.delivery.effectAuthority(mine.id), { ok: false, reason: 'recovery_held' });
  });

  await t.test('two new buyers after the restart are kept apart in the same way', async () => {
    const pair = await twoTenants(h), [first, second] = [await prepared(pair.a), await prepared(pair.b)];
    assert.equal(new Set([a, b, pair.a, pair.b].map(({ accountId }) => accountId)).size, 4);
    for (const action of actions(h)) {
      const asked = (id) => withoutEffect(h, counters, action, async () => said(await act(h, id, action, { token: second.token, address: pair.b.address })));
      const foreign = await asked(first.id);
      assert.deepEqual([foreign.status, foreign.body.error], [404, 'not_found'], action);
      assert.deepEqual(await asked(UNKNOWN), foreign, action);
    }
    const [fresh, others] = [await issued(h, pair.a, first), await issued(h, pair.b, second)];
    const claim = await signedClaim(h, pair.a, first, fresh);
    await signedClaim(h, pair.b, second, others);
    const stolen = await act(h, second.id, 'agreement-create/claim', { token: second.token, ...claim });
    assert.deepEqual([stolen.status, stolen.body.error], [400, 'unknown_challenge']);
    assert.ok((await act(h, first.id, 'agreement-create/claim', { token: first.token, ...claim })).body.journalCapability);
  });
  assert.deepEqual(node.writes, [], 'no write reached the node');
  assert.equal(typeof delivery.effectAuthority, 'function');
});

// The native relay is mounted for an HTTPS origin only; requests reach the app as from its TLS proxy.
const PUBLIC = 'https://127.0.0.1:9443', HTTPS = { publicOrigin: PUBLIC, mcpUrl: `${PUBLIC}/mcp`, builtinIssuer: `${PUBLIC}/oauth`, trustProxy: true };

test('the mounted native relay takes a claimed capability only with its own buyer\'s sign-in', async (t) => {
  const { world, h, node, counters, a, b, mine, yours } = await buyers(t, HTTPS);
  const claimed = async (buyer, purchase) => {
    const { body } = await act(h, purchase.id, 'agreement-create/claim', { token: purchase.token, ...await signedClaim(h, buyer, purchase, await issued(h, buyer, purchase)) });
    assert.ok(body.relayAccess?.capability, JSON.stringify(body));
    return body.relayAccess.capability;
  };
  const [capability, other] = [await claimed(a, mine), await claimed(b, yours)];
  const nonce = (address) => ({ method: 'nodeCall', params: [{ message: 'getAddressNonce', data: { address } }] });
  const relay = (path, body, headers, access = capability) => post(h, path, body, { origin: PUBLIC, [RELAY_ACCESS_HEADER]: access, ...headers });
  const browser = (buyer) => ({ cookie: buyer.jar.header(`${PUBLIC}/portal/api`) });
  const calls = [[RPC_PATH, nonce(a.address)], [BINDING_PATH, { phase: 'readback', address: a.address, hash: HASH }]];
  const refused = async (path, body, headers, access) => {
    const answer = await withoutEffect(h, counters, path, () => relay(path, body, headers, access));
    assert.deepEqual([answer.status, answer.body.error], [403, 'relay_access_denied'], path);
  };
  const answered = async (headers) => {
    const reads = node.reads.length, answer = await relay(...calls[0], headers);
    assert.deepEqual([answer.status, answer.body.response], [200, 0], JSON.stringify(answer.body));
    assert.equal(node.reads.slice(reads).at(-1), 'getAddressNonce');
  };

  await t.test('no other sign-in, and its own in both forms', async () => {
    for (const headers of [{}, b.bearer(), browser(b), { ...a.bearer(), ...browser(b) }, { ...b.bearer(), ...browser(a) }, { authorization: 'Bearer unknown' }]) {
      for (const [path, body] of calls) await refused(path, body, headers);
    }
    // The other buyer's own capability names the other wallet only.
    for (const [path, body] of calls) await refused(path, body, b.bearer(), other);
    assert.equal((await relay(RPC_PATH, nonce(b.address), b.bearer(), other)).status, 200);
    for (const headers of [a.bearer(), browser(a)]) await answered(headers);
    // The cookies signInPage gives a page are the same sign-in.
    const given = [];
    assert.equal(await signInPage({ addCookies: async (cookies) => { given.push(...cookies); } }, h, a.wallet), a.accountId);
    assert.deepEqual(given.map((cookie) => ({ ...cookie, value: Boolean(cookie.value) })), ['_session', '_session.sig'].map((name) => ({ name, value: true, url: PUBLIC, httpOnly: true, secure: true, sameSite: 'Lax' })));
    await answered({ cookie: given.map(({ name, value }) => `${name}=${value}`).join('; ') });
  });

  await t.test('a sign-in that ends while the node answers gets no answer', async () => {
    const reached = Promise.withResolvers(), release = Promise.withResolvers(), real = node.fetch, rows = h.app.db.prepare("SELECT * FROM oidc_models WHERE model = 'Session'").all();
    node.fetch = async (input, init) => {
      if (JSON.parse(init.body).params?.[0]?.message === 'getAddressNonce') { reached.resolve(); await release.promise; }
      return real(input, init);
    };
    const waits = relay(...calls[0], browser(a));
    await Promise.race([reached.promise, waits.then((answer) => assert.fail(JSON.stringify(answer.body)))]);
    h.app.db.prepare("DELETE FROM oidc_models WHERE model = 'Session'").run();
    release.resolve();
    const answer = await waits;
    node.fetch = real;
    assert.deepEqual([answer.status, answer.body.error], [403, 'relay_access_denied']);
    await refused(...calls[0], browser(a));
    for (const row of rows) h.app.db.prepare(`INSERT INTO oidc_models (${Object.keys(row).join(', ')}) VALUES (${Object.keys(row).map(() => '?').join(', ')})`).run(...Object.values(row));
    await answered(browser(a));
  });

  await t.test('after a restart the kept capability opens no live read for anyone, and new buyers have their own', async () => {
    await world.restart();
    for (const headers of [a.bearer(), browser(a), b.bearer(), browser(b)]) await refused(...calls[0], headers);
    const pair = await twoTenants(h), [first, second] = [await prepared(pair.a), await prepared(pair.b)], fresh = await claimed(pair.a, first);
    await claimed(pair.b, second);
    await refused(RPC_PATH, nonce(pair.a.address), pair.b.bearer(), fresh);
    assert.equal((await relay(RPC_PATH, nonce(pair.a.address), pair.a.bearer(), fresh)).status, 200);
  });
  assert.deepEqual(node.writes, [], 'no write reached the node');
});
