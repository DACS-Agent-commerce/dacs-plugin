import test from 'node:test';
import assert from 'node:assert/strict';
import { startPlan } from '../src/portal/start-disposition.mjs';
import { createStage5 } from '../public/portal-intent/create-stage.mjs';
import { formatOpsHealth } from '../src/ops/health.mjs';
import { formatTimeline } from '../src/ops/purchase-timeline.mjs';
import { HOSTILE, KINDS, RAW } from './helpers/hostile-text.mjs';

test('a completed start names a plain seller code or the common refusal code', () => {
  for (const kind of ['failed-bootstrap', 'vet-non-pass']) {
    for (const code of ['session_refused', ...KINDS.map(key => HOSTILE[key])]) {
      assert.deepEqual(startPlan({ bootstrapEnd: { kind, code } }), {
        kind: 'failed', code: code === 'session_refused' ? code : 'seller_refused', freshPurchase: kind === 'failed-bootstrap',
      });
    }
  }
});

test('the recovery dialog and the caller receive the same frozen read-only answer', async () => {
  const calls = [], unexpected = () => { calls.push('effect'); assert.fail('unexpected request'); };
  const expected = { kind: 'recovery', answer: 'readback_only', code: 'descriptor_missing', scope: null, recheck: false };
  const stage = createStage5({ now: () => 10, session: new Proxy({}, { get: unexpected }), makeJournal: unexpected,
    descriptors: { read: async id => { calls.push({ read: id }); return null; } }, boundedJson: unexpected });
  const gate = { checkedClaimContext: unexpected, signCreateClaim: unexpected, expectAgreementCreate: unexpected,
    coverCreate: unexpected, openReadbackOnly: request => calls.push(request) };
  const start = { intent: { id: 'start', expiresAt: new Date(5000).toISOString() },
    resume: { kind: 'create-recovery', delivery: { id: 'delivery', state: 'claimed' } } };
  const input = { id: 'purchase', token: 'test', address: 'buyer', origin: 'https://example.invalid', gate, api: unexpected, start, recovery: true };
  await assert.rejects(stage({ ...input, recovery: false }), TypeError);
  await assert.rejects(stage({ ...input, start: { ...start, resume: null } }), { field: 'recovery' });
  assert.deepEqual(calls, []);
  const answer = await stage(input);
  // Recovery reads the saved request first. Without one it asks nothing else.
  assert.deepEqual(calls, [{ read: 'purchase' }, { wallet: 'buyer', expiresAt: 5000, answer: expected }]);
  assert.equal(calls[1].answer, answer);
  assert.ok(Object.isFrozen(answer));
  assert.deepEqual(answer, expected);
});

test('operator output keeps log notices and the cut label with a single-line purchase name', () => {
  const id = 'sample\n\u202e', step = { event: 'purchase_step', timestampMs: 1, purchaseId: id, step: 'read', phase: 'done' };
  const options = { truncated: true, cutPurchases: new Set([id]), olderOmitted: true, tooLongLines: 1, damagedPurchaseLines: 2 };
  const lines = formatTimeline('collector ' + JSON.stringify(step), options).split('\n');
  const notices = ['older purchase lines were not read', '1 line was too long and was left out', '2 damaged or incomplete purchase lines were left out'];
  assert.deepEqual(lines.slice(0, 3), notices);
  assert.match(lines[3], /^sample.* \(cut off: earlier lines omitted\)$/);
  assert.equal(lines.length, 6);
  for (const line of lines) assert.doesNotMatch(line, RAW);
  const health = formatOpsHealth({ healthy: true, at: id, logTruncated: true, logLinesTooLong: 1, logDamagedPurchaseLines: 2,
    purchases: [], stuck: [], legacyPublications: [], seller: { journals: null, unconfirmed: [] }, signatureAuthorityUnavailable: [], signatureFormMismatch: [] });
  assert.deepEqual(health.split('\n').slice(1, 4), notices.map(text => 'server log: ' + text));
});
