import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createAnchoredTemplate, LISTING_ID, openFromTemplate } from '../helpers/pay-world.mjs';
import { connectTools } from '../helpers/tool-client.mjs';

const { OperationError, SellerRefusedError } = await import('@kynesyslabs/dacs-client');
const { endingTexts, outcomeOf } = await import('../../src/outcomes.mjs');
const { projectSellerOutput, SELLER_DATA_LABEL } = await import('../../src/seller-output.mjs');
const { createBuyerServer } = await import('../../src/server.mjs');

const inventory = JSON.parse(readFileSync(new URL('./fixtures/refusal-codes.json', import.meta.url), 'utf8'));
const payOnly = inventory.results.find(({ route }) => route.startsWith('Pay outcome')).codes;
const localOnly = inventory.results.find(({ route }) => route.startsWith('Local purchase outcome')).codes;
const NEWLY_LISTED = [...new Set([...payOnly, 'paid_approval_stale', ...localOnly])];
const HOSTILE = 'seller-provided-text https://seller.invalid/pay';
const PID = 'pur_' + 'b'.repeat(16);

test('seller refusals carrying newly listed payment words never become local reasons as cause, code, message or label', async t => {
  const earlier = { possibleDispatch: false, retainedWork: false };
  const afterEarlier = { possibleDispatch: true, retainedWork: true };
  for (const word of NEWLY_LISTED) {
    // A seller answer with a numeric status and no answerClass becomes buyer_operation_refused.
    const statusOnly = outcomeOf({ status: 409, code: word }, { earlierAttempts: earlier });
    assert.equal(statusOnly.code, 'buyer_operation_refused', `status-only ${word}`);
    // A definite seller refusal carries buyer_operation_refused as code and drops cause/causeCode.
    const definite = Object.assign(new SellerRefusedError(word, HOSTILE, 409), { cause: word, causeCode: word });
    const outDef = outcomeOf(definite, { earlierAttempts: afterEarlier });
    assert.equal(outDef.code, 'buyer_operation_refused', `definite code ${word}`);
    assert.equal(Object.hasOwn(outDef, 'cause'), false, `definite cause ${word}`);
    const outObj = outcomeOf({ answerClass: 'definite', code: word, cause: word, causeCode: word }, { earlierAttempts: earlier });
    assert.equal(outObj.code, 'buyer_operation_refused', `obj code ${word}`);
    assert.equal(Object.hasOwn(outObj, 'cause'), false, `obj cause ${word}`);
    // Outcome code projection wraps newly listed payment words when transportInvoked is true or missing.
    for (const extra of [{}, { transportInvoked: true }]) {
      const projected = projectSellerOutput('dacs_buy', { purchaseId: PID, outcome: { class: 'unknown', code: word, retry: 'none', ...extra } });
      assert.equal(projected.outcome.code.label, SELLER_DATA_LABEL, `projected ${word} ${JSON.stringify(extra)}`);
    }
    // Outcome code projection keeps newly listed payment words raw when transportInvoked is false or null.
    for (const transportInvoked of [false, null]) {
      const projected = projectSellerOutput('dacs_buy', { purchaseId: PID, outcome: { class: 'unknown', code: word, retry: 'none', transportInvoked } });
      assert.equal(projected.outcome.code, word, `local ${word} ${String(transportInvoked)}`);
    }
  }
  // Local OperationError with a listed payment word keeps its code when transportInvoked is null.
  const localOut = outcomeOf(new OperationError('wallet_unavailable', 'local'), { earlierAttempts: afterEarlier });
  assert.equal(localOut.code, 'wallet_unavailable');
  assert.equal(localOut.transportInvoked, null);
  assert.equal(projectSellerOutput('dacs_buy', { purchaseId: PID, outcome: localOut }).outcome.code, 'wallet_unavailable');

  // Through the pay driver after buyer approval: a seller refusal at service.approve records buyer_operation_refused as cause.
  const tpl = await createAnchoredTemplate(t);
  for (const word of NEWLY_LISTED) {
    const { world, anchored } = await openFromTemplate(t, tpl);
    world.on('service.approve', () => { throw new SellerRefusedError(word, HOSTILE, 409); });
    const server = createBuyerServer({
      buyer: { ...world.buyer, buy: async () => { const settled = await world.pay(anchored); assert.equal(settled.code, null, word); return settled.value; } },
      directoryClient: { search: assert.fail },
      getListing: assert.fail,
      projectListing: assert.fail,
    });
    const call = await connectTools(t, server);
    const res = await call('dacs_buy', world.requestOf(LISTING_ID));
    assert.equal(res.isError, false, word);
    const view = res.structuredContent;
    assert.equal(view.outcome.code, 'order_recorded_never_paid', word);
    assert.equal(view.outcome.cause, 'buyer_operation_refused', word);
    assert.equal(view.message, endingTexts(anchored.id)[1], word);
    assert.deepEqual((await world.saved(anchored.id)).held, ['anchor', 'payment'], word);
    assert.doesNotMatch(res.content[0].text, /seller\.invalid|seller-provided-text/, word);
    assert.notEqual(view.labels.status, HOSTILE, word);
  }
});
