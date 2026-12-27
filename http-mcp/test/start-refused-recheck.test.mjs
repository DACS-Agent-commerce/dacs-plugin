// Refusals after a signature keep the saved-purchase re-check instruction when
// the server returns one, and keep the end-and-prepare instruction otherwise.
import test from 'node:test';
import assert from 'node:assert/strict';
import { runStart } from '../public/portal-intent/start-flow.mjs';
import { makeStagedFixture, makeStagedWorld } from './helpers/start-staged-tp1-world.mjs';

async function refuseAt(message, errorCode = 'invalid_state') {
  const fx = await makeStagedFixture({ resumeKind: 'begin', needsProof: true });
  const w = makeStagedWorld(fx, {
    onStage: async (stage) => (stage === 'begin'
      ? { status: 409, json: { error: errorCode, message } }
      : fx.answers[stage]),
  });
  const error = await runStart(w.runArgs()).then(() => null, (e) => e);
  assert.deepEqual([error?.code, error?.status, w.posts.at(-1).stage], [errorCode, 409, 'begin']);
  return error.message;
}

test('refusal directing to open the saved purchase and use Re-check DACS steps omits end-and-prepare wording', async () => {
  for (const [label, message, expectedReason] of [
    ['curly quotes', 'Your Agreement is saved. Open the saved purchase and use “Re-check DACS steps”.', ': Your Agreement is saved'],
    ['straight quotes with continue', 'Open the saved purchase and use "Re-check DACS steps" to continue.', ''],
  ]) {
    const text = await refuseAt(message);
    assert.equal(
      text,
      `The server refused this step (invalid_state)${expectedReason}. Your wallet already made a signature in this start, and it does not sign or send it again in this start. Nothing was paid. Open the saved purchase and use “Re-check DACS steps”.`,
      label,
    );
    assert.ok(!text.includes('End this purchase and prepare a new one.'), label);
  }
});

test('seller_suspended from start-intent directs to Re-check DACS steps while other error codes keep end-and-prepare wording', async () => {
  const realMessage = 'The seller steps of this purchase are paused. Load this page again, use “Re-check DACS steps” there, and then start again. This request signed and sent nothing.';
  const suspended = await refuseAt(realMessage, 'seller_suspended');
  assert.equal(
    suspended,
    'The server refused this step (seller_suspended): The seller steps of this purchase are paused. Your wallet already made a signature in this start, and it does not sign or send it again in this start. Nothing was paid. Open the saved purchase and use “Re-check DACS steps”.',
  );
  assert.ok(!suspended.includes('End this purchase and prepare a new one.'));

  const otherCode = await refuseAt(realMessage, 'invalid_state');
  assert.equal(
    otherCode,
    'The server refused this step (invalid_state): The seller steps of this purchase are paused. Your wallet already made a signature in this start, and it does not sign or send it again in this start. Nothing was paid. End this purchase and prepare a new one.',
  );
});

test('the sign step that needs a check first directs to Re-check DACS steps', async () => {
  const text = await refuseAt('This purchase needs a check before it can go on. Open the saved purchase and use “Re-check DACS steps” or “No, end this purchase” if available. Do not sign again.', 'intent_refused');
  assert.equal(
    text,
    'The server refused this step (intent_refused): This purchase needs a check before it can go on. Your wallet already made a signature in this start, and it does not sign or send it again in this start. Nothing was paid. Open the saved purchase and use “Re-check DACS steps”.',
  );
});

test('other refusals after a signature keep end-and-prepare wording unchanged', async () => {
  const text = await refuseAt('The seller rejected this draft.');
  assert.equal(
    text,
    'The server refused this step (invalid_state): The seller rejected this draft. Your wallet already made a signature in this start, and it does not sign or send it again in this start. Nothing was paid. End this purchase and prepare a new one.',
  );
  const filtered = await refuseAt('nothing was sent');
  assert.equal(
    filtered,
    'The server refused this step (invalid_state). Your wallet already made a signature in this start, and it does not sign or send it again in this start. Nothing was paid. End this purchase and prepare a new one.',
  );
});
