// A testnet-tp1 message signature that is handed to the page's own submission: how long that may stay open, and what a
// retained signature needs before it is handed over again.
import test from 'node:test';
import assert from 'node:assert/strict';
import { messages } from '../helpers/tp1-messages.mjs';
import { settle, within } from '../helpers/wallet-fence-doubles.mjs';

test('a message submission that never answers ends unknown after ten seconds and frees the wallet', async (t) => {
  for (const late of ['resolve', 'reject']) {
    const w = await messages(t), submission = Promise.withResolvers();
    let submits = 0, answer;
    const signing = w.sign({ submit: () => { submits++; return submission.promise; } }).then((value) => { answer = value; });
    while (!submits) await settle();
    w.clock.advance(9_999);
    await settle();
    assert.equal(answer, undefined);
    w.clock.advance(1);
    await within(signing, 'the submission is still open after ten seconds');
    assert.deepEqual([answer.success, answer.error?.code, answer.data], [false, 'outcome_unknown', { lane: w.lane }]);
    const records = w.rows();
    assert.deepEqual(records.map(({ kind }) => kind), ['signed', 'dispatch-started', 'dispatch-unknown']);

    // The page's submission is still open, and another tab can already sign and submit.
    const first = w.session;
    await w.open();
    assert.equal((await w.sign({ operationId: 'other' })).success, true);
    w.session = first;

    submission[late](late === 'reject' ? new Error('too late') : 'accepted');
    for (let turn = 0; turn < 5; turn++) await settle();
    assert.deepEqual(w.rows(), records);
    assert.equal(answer.success, false);
    assert.equal((await w.sign()).error.code, 'eb_lane_not_empty');
    assert.equal((await w.resume()).error.code, 'eb_resume_not_allowed');
    assert.deepEqual([w.signatures.length, submits, w.sent.length], [2, 1, 1], 'one signature and one submission for each of the two messages');
    t.mock.restoreAll();
  }
});

test('a retained approval signature is submitted once, and only under a current approval read again after the reload', async (t) => {
  const w = await messages(t);
  w.stop = (count) => Response.json({ stopped: count === 5 });
  assert.equal((await w.sign()).error.code, 'writes_stopped');
  await w.reload();
  w.stop = undefined;
  const held = w.rows();
  assert.equal(held.at(-1).kind, 'dispatch-withheld');

  // The page's approval: a flag that one reading of the purchase can only clear, never set again.
  let status = 'awaiting_approval', views = 0;
  const approve = () => {
    let current = true;
    const approval = () => current || 'approval_consumed';
    return { approval, approvalRefresh: async () => { views++; current &&= status === 'awaiting_approval'; return approval(); } };
  };
  // Refused before a pass: neither the purchase nor the authority is read for one.
  const spent = () => [w.sent.length, w.signatures.length, views, w.locks.requests];
  const before = spent();
  assert.equal((await w.resume({ ...approve(), approvalRefresh: undefined })).error.code, 'invalid_params');
  assert.equal((await w.resume({ ...approve(), purpose: 'agreement' })).error?.code, 'eb_resume_not_allowed');
  assert.deepEqual(spent(), before);

  // Another tab used the approval. This page's own flag still says yes until the purchase is read again.
  status = 'approved';
  const stale = approve(), authorityReads = () => w.requests.filter((url) => String(url) === w.profile.authorityUrl).length, reads = authorityReads();
  assert.equal(stale.approval(), true);
  assert.equal((await w.resume(stale)).error?.code, 'approval_consumed');
  assert.equal(stale.approval(), 'approval_consumed');
  assert.deepEqual([w.sent.length, w.signatures.length, views], [0, 1, 1]);
  assert.ok(authorityReads() > reads, 'the authority is read as well');
  assert.deepEqual(w.rows(), held);

  status = 'awaiting_approval';
  assert.equal((await w.resume(approve())).success, true);
  assert.deepEqual(w.sent, [Buffer.from(held[0].bytes).toString('hex')]);
  assert.equal(w.signatures.length, 1);
  assert.equal((await w.resume(approve())).error.code, 'eb_resume_not_allowed');
  assert.equal(w.sent.length, 1);
});
