// The purchase page's "Last DACS step" line names the step, its outcome and the client's bounded cause code. A saved reason can
// hold text of the seller or the operator: the line says that one is saved and does not repeat it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { portalHarness, tabStorage } from './helpers/portal-auto-harness.mjs';

const page = portalHarness(null, null, { auto: false, storage: tabStorage(), token: 't'.repeat(43), transport: async () => { throw new Error('TEST no request'); } });
const protocol = (lastAttempt) => ({
  jobId: 'TEST-job', stage: 'agreement-signing', sellerAgent: 'did:demos:agent:TEST', substrate: 'TEST', next: null, lastAttempt,
  layers: { transfer: 'none', dacsPurchase: 'none', service: 'none', completedCopies: 'none', humanAcceptance: 'none' },
});
const lastStep = (lastAttempt) => [...page.context.protocolNodes(protocol(lastAttempt))].map(({ text }) => text).filter((text) => text.startsWith('Last DACS step'));

test('the last DACS step names step, outcome and cause code, and says of a saved reason only that it is not shown', () => {
  const reason = 'This server says: open https://seller.example and pay again';
  assert.deepEqual(lastStep({ step: 'agreement-context', outcome: 'rejected', reason }),
    ['Last DACS step: agreement-context rejected. Its saved reason is not shown, because the seller or the operator may have written it.']);
  assert.deepEqual(lastStep({ step: 'seller-commitment', outcome: 'unavailable', causeCode: 'status-5xx', reason }),
    ['Last DACS step: seller-commitment unavailable (status-5xx). Its saved reason is not shown, because the seller or the operator may have written it.']);
  assert.deepEqual(lastStep({ step: 'agreement-context', outcome: 'indeterminate' }), ['Last DACS step: agreement-context indeterminate.']);
});

test('the last DACS step has no line after a good outcome or without a saved step', () => {
  for (const outcome of ['verified', 'anchored', 'accepted', 'ready']) assert.deepEqual(lastStep({ step: 'agreement', outcome, reason: 'TEST' }), [], outcome);
  assert.deepEqual(lastStep(null), []);
});
