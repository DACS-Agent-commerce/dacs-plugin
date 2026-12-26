// A Start resumes from the related steps of one saved seller session.
import { stagedWorld } from './helpers/staged-start-world.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';

const { startPlan, stepsSaved } = await import('../src/portal/start-disposition.mjs');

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
