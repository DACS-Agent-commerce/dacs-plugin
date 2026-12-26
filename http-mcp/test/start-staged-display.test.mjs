import test from 'node:test';
import assert from 'node:assert/strict';
import { runStart } from '../public/portal-intent/start-flow.mjs';
import { sellerTextLine } from '../public/portal/seller-text.mjs';
import { portalHarness } from './helpers/portal-auto-harness.mjs';
import { makeStagedFixture, makeStagedWorld } from './helpers/start-staged-tp1-world.mjs';

const tail = '\r\n\u202e\u0007\u2028\u2029<b>data</b>';
function observe(values) {
  return (value) => {
    values.push(value);
    return sellerTextLine(value);
  };
}

test('the purchase page formats the reason, next step and bootstrap code separately from the log line', async () => {
  const values = [];
  const page = portalHarness({ status: 'agreement_pending', evidence: { protocol: {
    stage: 'identity', next: 'Next' + tail,
    delivery: { evidencePublication: 'held-evidence-rejected', evidenceHold: { reason: 'Reason' + tail } },
  } } }, null, { page: 'hooked', pageSdk: true });
  page.context.sellerTextLine = observe(values);
  try {
    await page.start();
    const button = page.context.action('Review', async () => {
      throw Object.assign(new Error('Message' + tail), { bootstrapCode: 'Code' + tail });
    });
    const flow = page.document.getElementById('flow');
    const log = page.document.getElementById('log');
    flow.append(button);
    await button.fire('click');
    for (const [source, node] of [['Reason', flow], ['Next', flow], ['Message', log], ['Code', log]]) {
      assert.ok(values.includes(source + tail), source);
      assert.ok(node.text.includes(source + ' <b>data</b>'), source);
      assert.equal(node.querySelector('b'), null);
    }
    assert.ok(values.includes('Bootstrap code: Code <b>data</b>'));
  } finally { page.destroy(); }
});

test('the staged flow passes the checked deliverable and both refusal causes through its display function', async () => {
  const fx = await makeStagedFixture({ resumeKind: 'accepted' });
  for (const cut of ['start', 'sign']) {
    const values = [];
    const w = makeStagedWorld(fx, { onStage: (stage) => stage === cut
      ? { status: 409, json: { error: 'intent_refused', message: 'Refused' + tail, cause: 'validator_lost' } }
      : fx.answers[stage] });
    await assert.rejects(runStart({ ...w.runArgs(), sellerTextLine: observe(values) }), {
      code: 'intent_refused', cause: 'validator_lost', message: /Refused <b>data<\/b>/,
    });
    assert.ok(values.includes('validator_lost'), cut);
    assert.ok(values.includes('Refused' + tail), cut);
    if (cut === 'sign') {
      const hash = fx.intent.agreement.deliverable.hash;
      assert.ok(values.includes(hash));
      assert.ok(w.logs.some(({ text }) => text.includes(hash)));
    }
  }
});
