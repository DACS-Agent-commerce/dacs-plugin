// A Start resumes from the related steps of one saved seller session.
import { stagedWorld } from './helpers/staged-start-world.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';

const { agreementProgress, startPlan, stepsSaved } = await import('../src/portal/start-disposition.mjs');

test('a saved delegation message counts as progress on restart', () => {
  assert.equal(stepsSaved({ delegationMessage: 'saved' }), true);
});

function refreshProof(begin) {
  begin.proofPayload.scopeHash = sha256Hex(canonicalize(begin.scope));
  begin.buyerProofMessage = `dacs-session-begin:v1:${canonicalize(begin.proofPayload)}`;
}

const cases = [
  ['begin', 'the original request id', p => { p.sessionBegin.requestId = p.sessionBegin.proofPayload.requestId = 'other'; refreshProof(p.sessionBegin); }],
  ['begin', 'only public begin scope members', p => { p.sessionBegin.scope.other = 'extra'; refreshProof(p.sessionBegin); }],
  ['begin', 'only the Listing pin members', p => {
    p.sessionBegin.scope.listingPin.other = p.sessionBegin.proofPayload.listingPin.other = 'extra';
    refreshProof(p.sessionBegin);
  }],
  ['begin', 'the saved scope', p => { p.sessionBegin.scope.expiresAt += 1; }],
  ['begin', 'the saved proof payload', p => { delete p.sessionBegin.proofPayload.seller; }],
  ['begin', 'the canonical proof message', p => { p.sessionBegin.buyerProofMessage += ' '; }],
  ['body', 'the signed begin body', p => { p.sessionBegin.body.buyerProof.payload.jobId = 'other'; }],
  ['draft', 'a delegation draft for the message', p => { delete p.sessionDelegation; }],
  ['signed', 'a nonempty delegation signature', p => { p.sessionDelegation.signature = ''; }],
  ['capability', 'a signed presentation for the saved capability', p => { delete p.buyerBundle; }],
  ['bundle', 'the presentation signature', p => { p.buyerBundle.presentation.signatures = []; }],
  ['bundle', 'the presentation nonce', p => { p.buyerBundle.sessionNonce = 'other'; }],
  ['challenge', 'a signed presentation before a context request', p => { p.contextChallenge = { requestId: 'started' }; }],
  ['planned', 'an array of Agreement parties', p => { p.planned.draft.parties = {}; }],
  ['signatures', 'the signing bytes even after signing', p => { delete p.planned.agreementMessage; }],
  ['signatures', 'the Agreement signature', p => { p.signatures = {}; }],
];

for (const [step, requirement, change] of cases) {
  test(`Start requires ${requirement}`, async t => {
    const world = await stagedWorld(t);
    world.saveThrough(step);
    const protocol = world.protocol();
    assert.doesNotThrow(() => startPlan(protocol));
    change(protocol);
    assert.throws(() => startPlan(protocol), { code: 'bootstrap_disposition_invalid' });
  });
}

test('only the original unsigned proposal can pass the Start wallet check and submit', async t => {
  const w = await stagedWorld(t);
  await w.openStage('sign');
  const current = w.protocol(), { planned, revision } = current;
  const check = () => w.starts.check(w.id, w.token, w.intent);
  assert.doesNotThrow(check);
  const calls = w.calls.length;
  for (const patch of [
    { revision: revision + 1 }, { revision: undefined }, { stage: 'identity' },
    { planned: undefined }, { planned: { ...planned, plan: undefined } },
    { planned: { ...planned, plan: { ...planned.plan, agreementHash: '   ' } } },
    { planned: { ...planned, agreementMessage: 'other' } },
    { planned: { ...planned, draft: { ...planned.draft, jobId: 'other' } } },
    { contextAcceptance: { ...current.contextAcceptance, requestId: '  ' } },
    { signatures: { agreement: '   ' } }, { signatures: null }, { claim: {} },
    { walletAnchorClaimed: true }, { walletAnchorClaimed: 0 }, { walletAnchor: null },
    { agreementTransportIdentity: {} }, { proposalResult: {} },
    { delegatedCommandHandoffs: { ' ': { route: '/dacs/v1/agreements/proposals', stage: 'pending' } } },
  ]) {
    w.write({ protocol: patch });
    assert.throws(check, Object.keys(patch).join());
    assert.equal((await w.stage('sign', w.signed.sign())).status, 409);
    w.write({ protocol: Object.fromEntries(Object.keys(patch).map(k => [k, current[k]])) });
  }
  w.delivery = { id: 'TEST-delivery', state: 'issued' };
  assert.throws(check);
  assert.equal((await w.stage('sign', w.signed.sign())).status, 409);
  assert.equal(w.calls.length, calls);
  assert.equal(w.protocol().signatures, undefined);
});

test('both Start entries hold a proposal with later evidence, including a lost signature', async t => {
  const w = await stagedWorld(t);
  await w.openStage('context');
  w.saveThrough('signatures');
  w.write({ protocol: { walletAnchorClaimed: true, signatures: undefined } });
  for (const answer of [await w.stage('context'), await w.start()]) {
    assert.equal(answer.status, 409);
    assert.match(answer.body.message, /check the saved purchase/i);
    assert.equal(answer.body.agreement, undefined);
  }
  assert.equal(w.calls.some(c => c.action === 'agreementSubmit'), false);
});

test('a context reply cannot open signing for a different request or a different revision', async t => {
  for (const change of ['request', 'revision']) {
    const w = await stagedWorld(t);
    await w.openStage('context');
    w.saveThrough('resolved');
    w.alters.agreementPlan = () => {
      w.saveThrough('planned');
      const operation = w.row(), { planned, revision } = operation.state.protocol;
      if (change === 'revision') w.write({ protocol: { revision: revision + 1 } });
      return { operation, request: { agreementMessage: planned.agreementMessage, anchorMessage: planned.anchorMessage,
        agreementHash: change === 'request' ? ' ' : planned.plan.agreementHash } };
    };
    assert.equal((await w.stage('context')).status, 409, change);
    assert.equal(w.record().stage, 'context');
  }
});

// A delegated exchange reads state both before and after sending the proposal.
async function signedSession(t) {
  const w = await stagedWorld(t);
  w.saveThrough('signatures');
  const p = w.protocol(), { plan } = p.planned, { agreementHash, planHash } = plan;
  const { buyer, seller } = Object.fromEntries(plan.requiredSigners.map(s => [s.role, s.party]));
  const hash = data => sha256Hex(canonicalize(data)), value = Buffer.alloc(64, 1).toString('base64url');
  const contribution = { contributionVersion: '1', planHash, role: 'buyer', party: buyer, signature: { party: buyer, algorithm: 'ed25519', value } };
  const material = { proposalVersion: '1', plan, buyerContribution: { ...contribution, contributionHash: hash(contribution) } };
  const proposalHash = hash(material), jobId = plan.draft.jobId;
  const transportIdentity = { jobId, agreementHash, planHash, buyer, seller, proposalHash };
  Object.assign(p, { agreementTransportIdentity: transportIdentity, signatures: { agreement: value }, sellerRequests: {}, delegatedCommandHandoffs: {} });
  function command(requestId, route, payload, handoff = true) {
    const scope = { ...p.sessionBegin.scope, route, agreementHash: p.agreementBinding?.agreementHash ?? null };
    const command = { capability: p.sessionCommandCapability.token, requestId, scope, delegation: p.sessionDelegation, body: { route, jobId, payload } };
    const bodyHash = hash(command), bytes = Buffer.from(canonicalize({ ...command, bodyHash })), bodyB64 = bytes.toString('base64url');
    p.sellerRequests['session:' + requestId] = { path: '/dacs/v1/sessions/commands', stage: p.stage, bodyB64, bodyHash: sha256Hex(bytes),
      attemptId: 'TEST-attempt', attempts: 1, clearAttempts: 0, lastClass: 'unknown', sentAt: Date.now() };
    if (handoff) p.delegatedCommandHandoffs[requestId] = { route, jobId, buyer, seller, stage: 'answered', bodyB64, bodyHash, capabilityRef: sha256Hex(command.capability) };
  }
  const state = (id, handoff) => command(id, '/dacs/v1/agreements/state', { transportIdentity }, handoff);
  const propose = (id, handoff) => command(id, '/dacs/v1/agreements/proposals', { proposal: { ...material, proposalHash }, transportIdentity }, handoff);
  return { p, state, propose, command };
}

test('answered state reads and the early commitment keep the signed Start', async t => {
  const { p, state, propose, command } = await signedSession(t);
  state('before');
  propose('proposal');
  state('after');
  assert.equal(startPlan(p).kind, 'signed');
  assert.equal(startPlan(p, { delivery: { id: 'TEST', state: 'claimed' } }).kind, 'create-recovery');
  p.agreementBinding = { agreementHash: p.planned.plan.agreementHash };
  command('early', '/dacs/v1/commitments/signature', { jobId: p.planned.draft.jobId, agreement: p.planned.draft, signedProjectionText: 'TEST' });
  assert.equal(startPlan(p).kind, 'signed');
  p.delegatedCommandHandoffs.before.bodyB64 = 'wrong';
  assert.throws(() => startPlan(p), /check the saved purchase/i);
});

for (const name of ['state', 'propose']) test('a saved ' + name + ' command survives a stop before the handoff write', async t => {
  const session = await signedSession(t), { p } = session;
  session[name]('first', false);
  assert.equal(startPlan(p).kind, 'signed');
  const first = p.sellerRequests['session:first'];
  first.lastClass = 'result';
  assert.throws(() => startPlan(p), /check the saved purchase/i);
  first.lastClass = 'unknown';
  const other = { ...p, signatures: { agreement: Buffer.alloc(64, 2).toString('base64url') } };
  assert.throws(() => startPlan(other), /check the saved purchase/i);
  session[name]('next', true);
  assert.equal(startPlan(p).kind, 'signed');
  const missing = { ...p };
  delete missing.signatures;
  delete missing.agreementTransportIdentity;
  assert.throws(() => startPlan(missing), /check the saved purchase/i);
  p.sellerRequests['session:first'].bodyHash = 'wrong';
  assert.throws(() => startPlan(p), /check the saved purchase/i);
});

test('a null unissued wallet anchor does not imply a seller answer or reopen signing', async t => {
  const w = await stagedWorld(t);
  w.saveThrough('signatures');
  const p = { ...w.protocol(), walletAnchor: null };
  assert.equal(agreementProgress(p, { status: 'agreement_pending' }).agreementWaitingForSeller, true);
  delete p.signatures;
  assert.throws(() => startPlan(p), /check the saved purchase/i);
});
