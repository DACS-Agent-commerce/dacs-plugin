// What the served purchase page does with the answer of one Start: an Agreement CREATE is logged by its outcome and its view drawn
// once, a recovery answer leaves the page as it is, and a purchase view is logged and drawn as a DACS step.
import { unsignedAgreement } from './helpers/unsigned-agreement.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { portalHarness } from './helpers/portal-auto-harness.mjs';

const SIGN = 'Sign the DACS Agreement', NOT_REFRESHED = 'Purchase status could not be refreshed.';
const PENDING = unsignedAgreement();
const FRESH = { status: 'agreement_pending', evidence: { protocol: { stage: 'agreement-anchored' } }, delivery: { state: 'claimed' }, ended: { text: 'TEST fresh view' } };

/** Clicks the Agreement button of the served page, whose Start answers `answer(enrich)`; `runs` counts the Starts. */
async function clicked(answer) {
  let enrich;
  const w = { runs: 0 }, h = portalHarness(PENDING, async (_path, _body, given) => { enrich = given; return { ok: true, data: {} }; }, { page: 'hooked', pageSdk: true });
  h.context.spy = { covers: () => true, async run() { w.runs += 1; return answer(enrich); } };
  vm.runInContext('startIntent=spy', h.context);
  await h.context.fetch('/portal/api/purchase/TEST/any', { body: '{}' }); // hands over the harness's own view builder
  h.requests.length = 0;
  await h.start();
  const flow = h.document.getElementById('flow'), log = () => h.document.getElementById('log').text;
  Object.assign(w, { h, flow, log, before: [...flow.children], text: flow.text });
  const button = flow.querySelectorAll('button').find(({ text }) => text === SIGN);
  await button.fire('click');
  assert.deepEqual([w.runs, h.requests.map(({ path }) => path), h.wallet.length], [1, ['/portal/api/purchase/TEST/view'], 0], 'one Start, no further request');
  return w;
}
const sameNodes = (w) => assert.ok(w.flow.children.length === w.before.length && w.before.every((node, index) => w.flow.children[index] === node), 'the page keeps its nodes');
const times = (text, part) => text.split(part).length - 1;

test('an Agreement CREATE is logged once by its outcome and public code, and its view is drawn once', async () => {
  for (const [outcome, code, line] of [['submitted', null, 'Agreement CREATE submitted.'], ['readback_only', 'claim_already_made', 'Agreement CREATE readback_only (claim_already_made).'],
    ['unknown', 'outcome_unknown', 'Agreement CREATE unknown (outcome_unknown).'], ['refused', 'user_rejected', 'Agreement CREATE refused (user_rejected).']]) {
    const w = await clicked((enrich) => Object.freeze({ kind: 'create', outcome, code, view: enrich(FRESH) }));
    assert.equal(times(w.log(), 'Agreement CREATE'), 1, w.log());
    assert.ok(w.log().includes(line), w.log());
    assert.doesNotMatch(w.log(), /DACS step|could not be refreshed/, 'no other line');
    assert.equal(times(w.flow.text, 'TEST fresh view'), 1);
    assert.ok(w.before.every((node) => !w.flow.children.includes(node)), 'the fresh view replaced the page');
  }
});

test('an Agreement CREATE whose view could not be read keeps the page and says so', async () => {
  const w = await clicked(() => Object.freeze({ kind: 'create', outcome: 'submitted', code: null, view: null }));
  assert.deepEqual([times(w.log(), 'Agreement CREATE submitted.'), times(w.log(), NOT_REFRESHED), times(w.log(), 'DACS step')], [1, 1, 0]);
  sameNodes(w);
});

test('a recovery answer logs and draws nothing', async () => {
  const w = await clicked(() => Object.freeze({ kind: 'recovery', answer: 'readback_only', code: 'not_read', scope: null, recheck: false }));
  assert.equal(w.log(), '');
  sameNodes(w);
  assert.equal(w.flow.text, w.text);
});

test('a purchase view is logged as a DACS step and drawn', async () => {
  const w = await clicked((enrich) => enrich(FRESH));
  assert.equal(times(w.log(), 'DACS step: agreement-anchored.'), 1, w.log());
  assert.doesNotMatch(w.log(), /Agreement CREATE/);
  assert.equal(times(w.flow.text, 'TEST fresh view'), 1);
});

test('a refused Start is logged by its message and keeps the page', async () => {
  const w = await clicked(() => { throw new Error('TEST nothing was signed'); });
  assert.equal(times(w.log(), 'TEST nothing was signed'), 1);
  assert.doesNotMatch(w.log(), /Agreement CREATE|DACS step/);
  sameNodes(w);
});
