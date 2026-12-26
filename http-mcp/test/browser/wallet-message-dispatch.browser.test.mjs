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

test('a message sent without a saved answer goes out once more only when asked for, only for the messages of a Start, and is signed once', async (t) => {
  for (const purpose of ['delegation', 'identity-presentation', 'agreement', 'approval', 'create-claim', 'completion']) {
    for (const cut of [false, true]) {
      const w = await messages(t, purpose), kinds = () => w.rows().map(({ kind }) => kind), again = ['delegation', 'identity-presentation', 'agreement'].includes(purpose);
      if (cut) {
        w.indexedDB.cutAt(([record]) => record?.kind === 'dispatch-started', 'after');
        void w.sign();
        for (let turn = 0; !w.indexedDB.dead && turn < 2_000; turn++) await settle();
        await w.reload();
      } else assert.equal((await w.sign({ submit: async () => { throw new Error('lost'); } })).error.code, 'outcome_unknown');
      const before = ['signed', 'dispatch-started', ...(cut ? [] : ['dispatch-unknown'])], bytes = Buffer.from(w.rows()[0].bytes).toString('hex');
      assert.deepEqual(kinds(), before, purpose);
      for (const given of [undefined, false, 1, 'true']) assert.equal((await w.resume({ again: given })).error.code, 'eb_resume_not_allowed', purpose);
      const answer = await w.resume({ again: true });
      assert.deepEqual([answer.success, answer.error?.code], again ? [true, undefined] : [false, 'eb_resume_not_allowed'], purpose);
      assert.deepEqual([w.sent, kinds()], again ? [[bytes], [...before, 'dispatch-started', 'dispatch-acknowledged']] : [[], before], purpose);
      // An answered message is never sent again, whatever is asked.
      if (again) assert.equal((await w.resume({ again: true })).error.code, 'eb_resume_not_allowed');
      assert.deepEqual([w.sent.length, w.signatures.length], [again ? 1 : 0, 1], purpose);
      t.mock.restoreAll();
    }
  }
});

const TWICE = ['signed', 'dispatch-started', 'dispatch-unknown', 'dispatch-started', 'dispatch-unknown'];

test('a message of a Start goes out at most twice, also after a reload, and the wallet then signs for another purchase', async (t) => {
  for (const purpose of ['delegation', 'identity-presentation', 'agreement']) {
    const w = await messages(t, purpose), given = [], submit = async (signature) => { given.push(signature); throw new Error('lost'); }, kinds = () => w.rows().map(({ kind }) => kind);
    assert.equal((await w.sign({ submit })).error.code, 'outcome_unknown');
    await w.reload();
    assert.equal((await w.resume({ again: true, submit })).error.code, 'outcome_unknown');
    assert.deepEqual([given.length, new Set(given).size, kinds()], [2, 1, TWICE], purpose);
    for (const reload of [false, true]) {
      if (reload) await w.reload();
      assert.equal((await w.resume({ again: true, submit })).error.code, 'eb_resume_not_allowed', purpose);
    }
    assert.deepEqual([given.length, kinds(), w.signatures.length], [2, TWICE, 1], purpose);
    assert.equal((await w.sign({ operationId: 'other' })).success, true, 'the wallet is free');
    t.mock.restoreAll();
  }
});

test('two tabs that both ask to send a kept message once more send it once between them', async (t) => {
  const w = await messages(t, 'delegation'), open = Promise.withResolvers(), given = [];
  await w.sign({ submit: async () => { throw new Error('lost'); } });
  const first = w.session.request({ method: 'resumeEffect', params: [{ lane: w.lane }], effect: { ...w.effect, again: true, submit: async () => { given.push('first'); await open.promise; throw new Error('lost'); } } });
  while (!given.length) await settle();
  await w.open();
  const second = w.resume({ again: true, submit: async () => { given.push('second'); return 'accepted'; } });
  for (let turn = 0; turn < 20; turn++) await settle();
  assert.deepEqual(given, ['first'], 'the second tab waits');
  open.resolve();
  assert.deepEqual([(await first).error.code, (await second).error?.code], ['outcome_unknown', 'eb_resume_not_allowed']);
  assert.deepEqual([given, w.rows().map(({ kind }) => kind)], [['first'], TWICE]);
});

test('another approval or purchase does not send a kept message,and no payment or Agreement CREATE lane is sent again', async (t) => {
  const w = await messages(t, 'delegation');
  await w.sign({ submit: async () => { throw new Error('lost'); } });
  const rows = w.rows();
  for (const change of [{ approvalRevision: 'other' }, { operationId: 'other' }, { purpose: 'agreement' }]) assert.equal((await w.resume({ again: true, ...change })).error.code, 'eb_resume_not_allowed');
  for (const lane of [['pay', 'purchase', 1], ['create', 'purchase']]) assert.equal((await w.resume({ again: true }, JSON.stringify(lane))).error.code, 'signed_relay_recovery_unavailable');
  assert.deepEqual([w.sent, w.signatures.length, w.rows()], [[], 1, rows]);
});
