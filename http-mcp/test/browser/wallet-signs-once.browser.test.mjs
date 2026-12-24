// A testnet-tp1 payment or Agreement CREATE uses its lane up with a first record, saved before the relay is asked for
// the signature step and before the key is used. Whatever fails afterwards, the operation is never signed again.
// Through the real session, boundary, durable records and runtime.
import test from 'node:test';
import assert from 'node:assert/strict';
import { transactionWallet } from '../helpers/tp1-transaction-wallet.mjs';
import { digest, memoryAnchorJournal } from '../helpers/dacs-storage-anchor-wallet-fixture.mjs';
import { createFakeLocks } from '../helpers/wallet-fence-doubles.mjs';
import { createDurableRecordStore, deriveDispatchHistory } from '../../public/portal/embedded-wallet/effect-records.mjs';
import { canonicalValue } from '../../public/portal/embedded-wallet/canonical-value.mjs';
import { neverLeftWallet } from '../../public/portal/payment-notes.mjs';

const KINDS = ['pay', 'create'];
const FULL = new Error('the disk is full');
const kindsOf = (w) => w.rows().map(({ kind }) => kind);
const saving = (kind) => (rows) => rows[0]?.kind === kind;
const reached = (w) => w.events.filter((event) => event !== 'network');

const NOT_SAVED = 'The wallet could not save this step. Nothing was signed or sent. End this purchase to use the wallet again.';
const USED_UP = {
  pay: 'This payment was not sent and will not be sent again. This purchase can\'t go on. The wallet stays held.',
  create: 'This Agreement was not sent and will not be sent again, and nothing was paid. This purchase can\'t go on. The wallet stays held.',
};

function checkUsedUp(w, kind, answer, code) {
  assert.deepEqual([answer.success, answer.error, answer.data], [false, { code, message: USED_UP[kind] }, { lane: w.lane, state: 'withheld' }]);
}

for (const kind of KINDS) {
  test(`${kind}: the first record holds the operation, the pin, the approval and the approved bytes' hash, and no signature`, async (t) => {
    const w = await transactionWallet(t, kind);
    let atSignature;
    w.phase = (phase) => { if (phase === 'signature') atSignature = { rows: w.rows(), signatures: w.inputs.length }; };
    assert.equal((await w.send()).success, true);
    const [first, signed] = w.rows();
    assert.deepEqual(atSignature, { rows: [first], signatures: 0 });
    assert.deepEqual(Object.keys(first).sort(), ['approvalRevision', 'approvedHash', 'kind', 'lane', 'operationId', 'passId', 'pinVersion', 'seq']);
    assert.deepEqual([first.kind, first.seq, first.operationId, first.lane, first.pinVersion], ['signing-started', 1, 'purchase', w.lane, w.binding.pinVersion]);
    // A payment is approved as it was handed over, a CREATE in its canonical form.
    assert.equal(first.approvedHash, digest(kind === 'pay' ? JSON.stringify(w.request) : canonicalValue(w.request.transaction)));
    assert.deepEqual([signed.kind, signed.seq, signed.passId, signed.approvalRevision], ['signed', 2, first.passId, first.approvalRevision]);
  });

  test(`${kind}: a first record that cannot be saved asks for no signature step, signs nothing and leaves the lane unused`, async (t) => {
    const w = await transactionWallet(t, kind);
    w.indexedDB.abortAt(saving('signing-started'), FULL);
    const answer = await w.send();
    assert.deepEqual([answer.success, answer.error, answer.data], [false, { code: 'eb_persist_failed', message: NOT_SAVED }, { lane: w.lane, state: 'held' }]);
    // The relay saw the bind only: no lease was asked for, so none is released either.
    assert.deepEqual([reached(w), w.inputs, w.rows()], [['bind'], [], []]);
  });

  test(`${kind}: a first record that was saved although its answer was lost uses the operation up`, async (t) => {
    const w = await transactionWallet(t, kind);
    w.indexedDB.loseAnswerAt(saving('signing-started'), FULL);
    checkUsedUp(w, kind, await w.send(), 'eb_persist_failed');
    assert.deepEqual([reached(w), w.inputs, kindsOf(w)], [['bind'], [], ['signing-started']]);
    w.indexedDB.abortRule = null;
    checkUsedUp(w, kind, await w.send(), 'eb_lane_not_empty');
    assert.deepEqual([reached(w), w.inputs, kindsOf(w)], [['bind'], [], ['signing-started']]);
  });

  test(`${kind}: a lane that cannot be read back after a failed first save answers unknown`, async (t) => {
    const w = await transactionWallet(t, kind);
    w.indexedDB.abortAt((rows) => saving('signing-started')(rows) && (w.indexedDB.failReads(), true), FULL);
    const answer = await w.send();
    assert.deepEqual([answer.success, answer.error.code, answer.error.cause, answer.data],
      [false, 'outcome_unknown', 'eb_persist_failed', { lane: w.lane, state: 'unknown' }]);
    assert.deepEqual([reached(w), w.inputs], [['bind'], []]);
  });

  test(`${kind}: a signed record that cannot be saved sends nothing, and no retry, second tab, restart or new approval signs again`, async (t) => {
    const w = await transactionWallet(t, kind);
    w.indexedDB.abortAt(saving('signed'), FULL);
    checkUsedUp(w, kind, await w.send(), 'eb_persist_failed');
    assert.deepEqual([w.inputs.length, w.posts, kindsOf(w)], [1, [], ['signing-started']]);
    w.indexedDB.abortRule = null;
    const before = reached(w), records = w.rows();
    const again = {
      'the same request': () => w.send(),
      'a second tab': async () => w.send(w.effect, await w.tab()),
      'a restart': async () => { await w.reload(); return w.send(); },
      // Another debit is another approval of the same operation.
      'a new approval': () => { w.fee.rpcFee += 1; return w.send(); },
    };
    for (const [name, run] of Object.entries(again)) {
      checkUsedUp(w, kind, await run(), 'eb_lane_not_empty');
      assert.deepEqual([w.inputs.length, w.posts, reached(w), w.rows()], [1, [], before, records], name);
    }
    const history = (await w.session.request({ method: 'readEffectHistory', params: [{ lane: w.lane }] })).data;
    assert.deepEqual([history.hash, history.identity.operationId, history.records], [null, 'purchase', [{ seq: 1, kind: 'signing-started', passId: records[0].passId }]]);
  });

  test(`${kind}: a page that stops right after the first record leaves an operation that is never signed`, async (t) => {
    const w = await transactionWallet(t, kind), stopped = Promise.withResolvers();
    w.indexedDB.cutAt((rows) => saving('signing-started')(rows) && (stopped.resolve(), true), 'after');
    await Promise.race([stopped.promise, w.send()]);
    // A new process holds none of the old one's journal locks.
    w.journal = memoryAnchorJournal(w.journal.snapshot());
    await w.reload();
    checkUsedUp(w, kind, await w.send(), 'eb_lane_not_empty');
    assert.deepEqual([w.inputs, w.posts, kindsOf(w)], [[], [], ['signing-started']]);
  });

  test(`${kind}: a refused bind or a check before the first record leaves the operation unused`, async (t) => {
    const w = await transactionWallet(t, kind);
    w.phase = (phase) => (phase === 'bind' ? Response.json({ error: 'relay_access_denied' }, { status: 403 }) : undefined);
    const refused = await w.send();
    assert.deepEqual([refused.error.code, refused.data.state, w.rows()], ['relay_access_denied', 'held', []]);
    w.phase = undefined;
    assert.equal((await w.send()).success, true);
    assert.equal(w.inputs.length, 1);
  });

  test(`${kind}: two tabs at the same moment save one first record and sign at most once`, async (t) => {
    for (const shared of [true, false]) {
      const w = await transactionWallet(t, kind);
      // Without a shared lock manager or journal only the record store's compare-and-set stands between the tabs.
      if (!shared) Object.assign(w, { locks: createFakeLocks(), journal: memoryAnchorJournal() });
      const other = await w.tab();
      const answers = await Promise.all([w.send(), w.send(w.effect, other)]);
      assert.equal(kindsOf(w).filter((name) => name === 'signing-started').length, 1);
      assert.ok(w.inputs.length <= 1, `${w.inputs.length} signatures`);
      assert.ok(answers.filter(({ success }) => success).length <= 1);
      assert.ok(w.posts.filter(({ extra }) => extra === 'broadcastTx').length <= 1);
      w.restore();
    }
  });

  test(`${kind}: a lane that starts with its signed record is read back as before and never signed again`, async (t) => {
    const w = await transactionWallet(t, kind), hash = 'b'.repeat(64);
    const identity = { operationId: 'purchase', approvalRevision: 'terms', pinVersion: w.binding.pinVersion };
    await createDurableRecordStore(w).append(w.lane, 0, { ...identity, lane: w.lane, passId: 'pass', kind: 'signed',
      workflow: 'confirm-broadcast', bytes: new TextEncoder().encode(JSON.stringify({ hash, content: { nonce: 1 } })) });
    const records = w.rows();
    const { data } = await w.session.request({ method: 'readEffectHistory', params: [{ lane: w.lane }] });
    assert.deepEqual(data, { lane: w.lane, identity, hash, records: [{ seq: 1, kind: 'signed', passId: 'pass' }] });
    // resumeEffect takes no wallet fence, so another pass's open `signed` row may still be live.
    const resumed = await w.resume();
    assert.deepEqual([resumed.error.code, resumed.data], ['signed_relay_recovery_unavailable', { lane: w.lane, hash, state: 'unknown' }]);
    const answer = await w.send();
    assert.deepEqual([answer.error.code, answer.data.hash, answer.data.state], ['eb_lane_not_empty', hash, 'withheld']);
    assert.deepEqual([w.inputs, w.posts, w.rows()], [[], [], records]);
  });

  test(`${kind}: neither text offers another try or a second payment`, () => {
    for (const text of [NOT_SAVED, USED_UP[kind]]) assert.doesNotMatch(text, /try again|retry|pay again|another payment|once more/i);
    if (kind === 'create') assert.match(USED_UP.create, /Agreement.*nothing was paid/);
  });
}

test('the record store accepts one first record, then the signed record of the same pass, and nothing before it', async (t) => {
  const w = await transactionWallet(t, 'pay'), store = createDurableRecordStore(w), lane = '["pay","other",1]';
  const row = (kind, passId = 'pass', fields = {}) => ({ operationId: 'other', approvalRevision: 'terms', pinVersion: 'pin', lane, passId, kind, ...fields });
  const started = row('signing-started', 'pass', { approvedHash: 'a'.repeat(64) });
  const signed = (passId) => row('signed', passId, { workflow: 'confirm-broadcast', bytes: new Uint8Array([1]) });
  const refused = (revision, record, code) => assert.rejects(store.append(lane, revision, record), { code });
  for (const approvedHash of [undefined, '', 'A'.repeat(64), 'a'.repeat(63), 7]) await refused(0, { ...started, approvedHash }, 'eb_record_invalid');
  await refused(0, { ...started, bytes: new Uint8Array([1]), workflow: 'confirm-broadcast' }, 'eb_record_invalid');
  await refused(0, { ...started, signature: 'x' }, 'eb_record_invalid');
  await refused(0, { ...signed('pass'), approvedHash: 'a'.repeat(64) }, 'eb_record_invalid');
  await store.append(lane, 0, started);
  await refused(1, started, 'eb_record_out_of_sequence');
  await refused(1, signed('another pass'), 'eb_record_out_of_sequence');
  for (const kind of ['signed-held', 'confirm-started']) await refused(1, row(kind, 'pass', { stage: 'confirm' }), 'eb_record_out_of_sequence');
  await refused(1, row('observed'), 'eb_record_out_of_sequence');
  assert.deepEqual([(await store.head(lane)).signed, neverLeftWallet(['signing-started'])], [undefined, true]);
  assert.deepEqual(deriveDispatchHistory(await store.history(lane)), { signed: false, neverDispatched: true, confirmation: 'none', mayBroadcast: false });
  await store.append(lane, 1, signed('pass'));
  assert.equal((await store.head(lane)).signed.seq, 2);
  assert.equal(deriveDispatchHistory(await store.history(lane)).signed, true);
  await refused(2, signed('pass'), 'eb_record_out_of_sequence');
});

test('the payment notes keep a payment whose confirm request started, also after a first record', () => {
  assert.equal(neverLeftWallet([]), false);
  assert.equal(neverLeftWallet(['signing-started', 'signed', 'confirm-started', 'confirm-withheld']), true);
  assert.equal(neverLeftWallet(['signing-started', 'signed', 'confirm-started']), false);
  assert.equal(neverLeftWallet(['signing-started', 'signed', 'confirm-started', 'confirm-acknowledged']), false);
});
