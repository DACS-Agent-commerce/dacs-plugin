// What a refused Start says about a signature that the wallet kept from an earlier Start: the sentence of a send belongs to the step that sent it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { runStart } from '../public/portal-intent/start-flow.mjs';
import { makeStagedFixture, makeStagedWorld } from './helpers/start-staged-tp1-world.mjs';

const END = 'Nothing was paid. End this purchase and prepare a new one.';
const MADE = `Your wallet already made a signature in this start, and it does not sign or send it again in this start. ${END}`;
const SENT = {
  again: `Your wallet sent the signature it already had, and it does not sign or send it again in this start. ${END}`,
  last: `Your wallet sent the signature it already had once more, and no further start in this browser signs or sends it. ${END}`,
};
const EARLIER = `Earlier in this start your wallet sent a signature it already had, and it does not sign or send it again in this start. ${END}`;

/**
 * Runs a Start whose step `method` sends a kept signature with the mark `kept`, and whose stage `refusing` the server refuses. The step
 * `unsigned` submits without a signature.
 */
async function refusal(resumeKind, method, kept, refusing, unsigned = null) {
  const fx = await makeStagedFixture({ resumeKind, needsProof: true });
  const w = makeStagedWorld(fx, { onStage: async (stage) => (stage === refusing ? { status: 409, json: { error: 'invalid_state', message: 'nothing was sent' } } : fx.answers[stage]) });
  const gate = { ...w.gate, [method]: (subject, options) => w.gate[method](subject, { ...options, submit: (signature) => options.submit(signature, kept) }),
    ...(unsigned && { [unsigned]: (_subject, options) => options.submit(undefined) }) };
  const error = await runStart({ ...w.runArgs(), gate }).then(() => null, (e) => e);
  assert.deepEqual([error?.code, error?.status, w.posts.at(-1).stage], ['invalid_state', 409, refusing]);
  return error.message.replace('The server refused this step (invalid_state). ', '');
}

for (const kept of ['again', 'last']) {
  test(`a step whose kept signature (${kept}) the server refuses says how that signature went out`, async () => {
    assert.equal(await refusal('begin', 'beginProof', kept, 'begin'), SENT[kept]);
    assert.equal(await refusal('reuse-delegation', 'signIdentity', kept, 'presentation'), SENT[kept]);
  });

  test(`a later step that sends no signature names the kept one (${kept}) as sent earlier in this start`, async () => {
    assert.equal(await refusal('reuse-delegation', 'signIdentity', kept, 'context'), EARLIER);
  });

  test(`a later step that submits without a signature still names the kept one (${kept}) as sent earlier in this start`, async () => {
    assert.equal(await refusal('begin', 'beginProof', kept, 'delegation', 'signDelegation'), EARLIER);
  });

  test(`once the wallet signs a later step anew, a refusal names that signature and no longer the kept one (${kept})`, async () => {
    for (const refusing of ['delegation', 'presentation', 'context', 'sign']) assert.equal(await refusal('begin', 'beginProof', kept, refusing), MADE, refusing);
    assert.equal(await refusal('reuse-delegation', 'signIdentity', kept, 'sign'), MADE);
  });
}
