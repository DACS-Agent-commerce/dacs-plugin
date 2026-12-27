// The server's check right before the Agreement signature once the seller session of the purchase has ended, over the real routes with
// the installed purchase client, and what the page says after a signature whose step was refused only because of its time.
import './helpers/lift-purchase-hold.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeStagedFixture, makeStagedWorld } from './helpers/start-staged-tp1-world.mjs';
import { runStart } from '../public/portal-intent/start-flow.mjs';

const { installedStart } = await import('./helpers/installed-start-world.mjs');
const { openTab } = await import('./helpers/start-tab.mjs');

test('an ended seller session is no yes, so the wallet is not asked to sign the Agreement', async t => {
  const w = await installedStart(t), tab = openTab(w), answers = [];
  tab.before['wallet-check'] = async () => {
    const { state } = w.purchase.read(), intent = w.record().id;
    answers.push(await w.post('wallet-check', { intent }));
    const ended = { ...state, protocol: { ...state.protocol, bootstrapEnd: { kind: 'failed-bootstrap', code: 'context_challenge_failed' } } };
    assert.equal(w.db.prepare('UPDATE operations SET state = ? WHERE id = ?').run(JSON.stringify(ended), w.purchase.id).changes, 1);
    answers.push(await w.post('wallet-check', { intent }));
  };
  const error = await tab.start().then(() => null, failure => failure);
  assert.deepEqual(answers.map(({ http, ready, error: code }) => [http, ready, code]), [[200, true, undefined], [409, undefined, 'intent_refused']]);
  assert.deepEqual([error?.code, tab.agreements(), w.submits.length, w.saved()], ['intent_refused', 0, 0, []]);
});

for (const [name, code, message, reason] of [
  ['a Start that ran out', 'intent_refused', 'this purchase start expired. Start again to go on from the saved steps.', 'this purchase start expired'],
  ['a step that waited too long', 'purchase_busy', 'Another step of this purchase is still running. This request changed nothing. Check the purchase again in a moment.', 'Another step of this purchase is still running'],
]) {
  test(`after a signature ${name} points to the saved purchase and ends nothing`, async () => {
    const fx = await makeStagedFixture({ resumeKind: 'begin', needsProof: true });
    const w = makeStagedWorld(fx, { onStage: async stage => (stage === 'sign' ? { status: 409, json: { error: code, message } } : fx.answers[stage]) });
    const error = await runStart(w.runArgs()).then(() => null, failure => failure);
    assert.equal(error?.message, `The server refused this step (${code}): ${reason}. Your wallet already made a signature in this start, and it does not sign or send it again in this start. Nothing was paid. Open the saved purchase to see where it stands.`);
  });
}

test('after a signature another refusal of the Start keeps its own way out', async () => {
  const fx = await makeStagedFixture({ resumeKind: 'begin', needsProof: true });
  const w = makeStagedWorld(fx, { onStage: async stage => (stage === 'sign' ? { status: 409, json: { error: 'intent_refused', message: 'the purchase terms changed. Start again to go on from the saved steps.' } } : fx.answers[stage]) });
  const error = await runStart(w.runArgs()).then(() => null, failure => failure);
  assert.match(error?.message ?? '', /: the purchase terms changed\. .*Nothing was paid\. End this purchase and prepare a new one\.$/);
});
