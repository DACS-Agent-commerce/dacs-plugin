// What the wallet answers when a testnet-tp1 payment or Agreement CREATE does not finish, and what it does on the next
// request: through the real session, boundary, durable records and runtime, with the relay's answers scripted.
import test from 'node:test';
import assert from 'node:assert/strict';
import { transactionWallet } from '../helpers/tp1-transaction-wallet.mjs';
import { FAILED_JOURNAL_SAVES, FAILED_SAVES, REFUSED_CONFIRMATIONS, UNCLEAR_CONFIRMATIONS, loseHistory, takenBroadcast } from '../helpers/unknown-outcome-cases.mjs';
import { refuse } from '../../public/portal/embedded-wallet/wallet-fence.mjs';
import { EmbeddedWalletError, boundaryAnswer, broadcastTaken, confirmationClass, knownRefusal } from '../../public/portal/embedded-wallet/outcome-classes.mjs';
import { nodeTook } from '../helpers/node-broadcast-answer.mjs';

const KINDS = ['pay', 'create'];
const USED_UP = {
  pay: 'This payment was not sent and will not be sent again. This purchase can\'t go on. The wallet stays held.',
  create: 'This Agreement was not sent and will not be sent again, and nothing was paid. This purchase can\'t go on. The wallet stays held.',
};
const posts = (w) => w.posts.map(({ extra }) => extra);
const kindsOf = (w) => w.rows().map(({ kind }) => kind);
// Everything a request can cause outside the page: signatures, binding phases and posts. Node reads are not effects.
const effects = (w) => ({ signed: w.inputs.length, authenticated: w.auths.length, reached: w.events.filter((event) => event !== 'network') });

function checkUnknown(w, answer, cause) {
  const { suspended, ...data } = answer.data;
  assert.equal(answer.success, false);
  assert.deepEqual(data, { lane: w.lane, hash: w.signed.hash, nonce: 1, state: 'unknown' });
  assert.deepEqual([answer.error.code, answer.error.cause], ['outcome_unknown', cause]);
  assert.equal(answer.error.message, `The payment may have been sent as transaction ${w.signed.hash}. It is not sent again; the purchase status shows whether it arrived.`);
  return suspended;
}

// A second request and a restart answer unknown with the same transaction, and nothing is bound, signed or posted again.
async function checkLaneHeld(w) {
  const before = effects(w), records = w.rows();
  w.stopped = false;
  w.onStop = w.reply = w.phase = undefined;
  w.lost = false;
  for (const restart of [false, true]) {
    if (restart) await w.reload();
    else w.indexedDB.failReads(Infinity);
    const again = await w.send();
    assert.deepEqual([again.success, again.error.code, again.data.state, again.data.hash], [false, 'outcome_unknown', 'unknown', w.signed.hash]);
    assert.deepEqual(effects(w), before, restart ? 'after a restart' : 'in the same session');
    assert.deepEqual(w.rows(), records);
  }
}

for (const kind of KINDS) {
  for (const { point, saved, cause, posts: sent, arrange } of [...FAILED_SAVES, ...(kind === 'create' ? FAILED_JOURNAL_SAVES : [])]) {
    test(`${kind}: a save that fails after the confirm request went out answers unknown, holds the lane and sends nothing again: ${point}`, async (t) => {
      for (const readable of [true, false]) {
        const w = await transactionWallet(t, kind);
        arrange(w);
        if (!readable) loseHistory(w, saved);
        const answer = await w.send();
        assert.equal(answer.data.state, 'unknown', JSON.stringify(answer));
        checkUnknown(w, answer, cause);
        assert.deepEqual(posts(w), sent);
        if (saved) assert.equal(kindsOf(w).includes(saved), false);
        await checkLaneHeld(w);
        w.restore();
      }
    });
  }

  test(`${kind}: a save that fails before the confirm request can leave stays a refusal when readable and answers unknown when unreadable`, async (t) => {
    const unsaved = 'The wallet could not save its record of this payment, so it sent nothing.';
    const unopened = 'The wallet could not save this step. Nothing was signed or sent. End this purchase to use the wallet again.';
    // Only a readable history can prove that nothing left the wallet; unreadable records always answer unknown.
    for (const [saved, state, message, hold] of [['signing-started', 'held', unopened], ['signed', 'withheld', USED_UP[kind]], ['signed-held', 'withheld', unsaved, true], ['confirm-started', 'withheld', unsaved]]) for (const readable of [true, false]) {
      const w = await transactionWallet(t, kind);
      if (hold) w.onStop = () => { if (kindsOf(w).at(-1) === 'signed') w.stopped = true; };
      w.indexedDB.abortAt((rows) => {
        if (rows[0]?.kind !== saved) return false;
        if (!readable) w.indexedDB.failReads();
        return true;
      }, new Error('the disk is full'));
      const answer = await w.send();
      if (readable) {
        assert.deepEqual([answer.success, answer.error, answer.data.state], [false, { code: 'eb_persist_failed', message }, state], saved);
      } else {
        assert.deepEqual([answer.success, answer.error.code, answer.error.cause, answer.data.state], [false, 'outcome_unknown', 'eb_persist_failed', 'unknown'], saved);
      }
      assert.equal(w.inputs.length, Number(saved !== 'signing-started'));
      assert.deepEqual(posts(w), []);
      w.restore();
    }
  });

  test(`${kind}: a stop before signing is held, a stop before the confirm request is withheld, and neither sends anything`, async (t) => {
    const early = await transactionWallet(t, kind);
    early.onStop = () => { if (early.prompts.length === 1) early.stopped = true; };
    const held = await early.send();
    assert.deepEqual([held.error?.code, held.error?.cause, held.data], ['writes_stopped', undefined, { lane: early.lane, state: 'held' }]);
    assert.deepEqual([early.inputs, early.rows(), posts(early)], [[], [], []]);
    // The lane was not opened, so a new request may pay once the stop is gone.
    early.onStop = undefined;
    early.stopped = false;
    assert.equal((await early.send()).success, true);
    early.restore();

    // A stop after the lane was opened: nothing is signed, and nothing is signed for this operation later either.
    const opened = await transactionWallet(t, kind);
    opened.onStop = () => { if (opened.tx) opened.stopped = true; };
    const stopped = await opened.send();
    assert.deepEqual([stopped.error, stopped.data], [{ code: 'writes_stopped', message: USED_UP[kind] }, { lane: opened.lane, state: 'withheld' }]);
    opened.onStop = undefined;
    opened.stopped = false;
    const again = await opened.send();
    assert.deepEqual([again.error, again.data.state], [{ code: 'eb_lane_not_empty', message: USED_UP[kind] }, 'withheld']);
    assert.deepEqual([opened.inputs, kindsOf(opened), posts(opened)], [[], ['signing-started'], []]);
    opened.restore();

    for (const [record, at] of [['signed-held', 'signed'], ['confirm-withheld', 'confirm-started']]) {
      const w = await transactionWallet(t, kind);
      w.onStop = () => { if (kindsOf(w).at(-1) === at) w.stopped = true; };
      const { error, data } = await w.send();
      assert.deepEqual([error.code, error.cause, data.state, data.hash], ['writes_stopped', undefined, 'withheld', w.signed.hash]);
      assert.deepEqual(data.suspended, { lane: w.lane, kind: record, code: 'writes_stopped' });
      assert.deepEqual(posts(w), []);
      w.restore();
    }
  });

  test(`${kind}: a confirmation without a clear answer is unknown with cause confirm_unknown and never called rejected`, async (t) => {
    for (const [name, arrange] of Object.entries(UNCLEAR_CONFIRMATIONS)) {
      const w = await transactionWallet(t, kind);
      arrange(w);
      assert.equal(checkUnknown(w, await w.send(), 'confirm_unknown'), undefined, name);
      assert.deepEqual([posts(w), kindsOf(w).at(-1)], [['confirmTx'], 'confirm-unknown']);
      await checkLaneHeld(w);
      w.restore();
    }
  });

  test(`${kind}: a confirmation that refuses or changes the signed transaction is unknown with cause confirm_rejected`, async (t) => {
    for (const [name, arrange] of Object.entries(REFUSED_CONFIRMATIONS)) {
      const w = await transactionWallet(t, kind);
      arrange(w);
      const answer = await w.send();
      assert.equal(answer.error.cause, 'confirm_rejected', name);
      checkUnknown(w, answer, 'confirm_rejected');
      assert.ok(!JSON.stringify(answer).includes('node text'));
      assert.deepEqual(posts(w), ['confirmTx']);
      await checkLaneHeld(w);
      w.restore();
    }
  });

  test(`${kind}: a refusal between the confirmation and the broadcast is unknown and names the refusal as its cause`, async (t) => {
    const at = (last, change) => (w) => { w.onStop = () => { if (kindsOf(w).at(-1) === last) change(w); }; };
    const claimed = (change) => (w) => { w.phase = (phase) => { if (phase === 'broadcast') change(w); }; };
    const stop = (w) => { w.stopped = true; }, moved = (w) => { w.demos.rpc_url = 'http://127.0.0.2/'; };
    for (const [arrange, record, cause] of [
      [at('confirm-acknowledged', stop), 'signed-held', 'writes_stopped'], [at('broadcast-started', stop), 'broadcast-withheld', 'writes_stopped'],
      [claimed(stop), 'broadcast-withheld', 'writes_stopped'],
      // The saved record shows only the wallet's stop codes, so here the refusal itself must name the cause.
      [at('broadcast-started', moved), 'broadcast-withheld', 'tp1_local_binding_changed'], [claimed(moved), 'broadcast-withheld', 'tp1_local_binding_invalid']]) {
      const w = await transactionWallet(t, kind);
      arrange(w);
      const suspended = checkUnknown(w, await w.send(), cause);
      assert.deepEqual(suspended, cause === 'writes_stopped' ? { lane: w.lane, kind: record, code: cause } : undefined);
      assert.deepEqual([posts(w), kindsOf(w).at(-1)], [['confirmTx'], record]);
      await checkLaneHeld(w);
      w.restore();
    }
  });

  test(`${kind}: a broadcast without an acknowledgement is unknown without a cause`, async (t) => {
    const w = await transactionWallet(t, kind);
    w.lost = true;
    assert.equal(checkUnknown(w, await w.send(), undefined), undefined);
    assert.deepEqual([posts(w), kindsOf(w).at(-1)], [['confirmTx', 'broadcastTx'], 'broadcast-unknown']);
    await checkLaneHeld(w);
  });

  test(`${kind}: a confirmation or broadcast the server had already taken is unknown, keeps that code in its record and is never sent again`, async (t) => {
    for (const [arrange, cause, record, sent] of [[UNCLEAR_CONFIRMATIONS['a confirmation the server had already taken'], 'confirm_unknown', 'confirm-unknown', ['confirmTx']],
      [takenBroadcast, undefined, 'broadcast-unknown', ['confirmTx', 'broadcastTx']]]) {
      const w = await transactionWallet(t, kind);
      arrange(w);
      assert.equal(checkUnknown(w, await w.send(), cause), undefined);
      const last = w.rows().at(-1);
      assert.deepEqual([posts(w), last.kind, last.cause.code], [sent, record, 'signed_relay_already_forwarded']);
      await checkLaneHeld(w);
      w.restore();
    }
  });

  test(`${kind}: an unreadable history before signing signs nothing and answers unknown`, async (t) => {
    const w = await transactionWallet(t, kind);
    w.indexedDB.failReads();
    const answer = await w.send();
    assert.deepEqual([answer.error.code, answer.data], ['outcome_unknown', { lane: w.lane, state: 'unknown' }]);
    assert.deepEqual([w.prompts, w.inputs, w.auths, posts(w)], [[], [], [], []]);
  });

  test(`${kind}: a signer that fails before anything is signed answers sdk_error, withheld, without the signer's text`, async (t) => {
    const w = await transactionWallet(t, kind);
    w.atInner = () => { throw Object.assign(new Error('signer text'), { code: 'made_up_code' }); };
    const answer = await w.send();
    assert.deepEqual([answer.error, answer.data], [{ code: 'sdk_error', message: USED_UP[kind] }, { lane: w.lane, state: 'withheld' }]);
    assert.doesNotMatch(JSON.stringify(answer), /signer text|made_up_code/);
    assert.deepEqual([w.inputs, kindsOf(w), posts(w)], [[], ['signing-started'], []]);
  });

  test(`${kind}: a code the wallet does not know is never shown, and its outcome is unknown`, async (t) => {
    for (const phase of ['bind', 'broadcast']) for (const code of ['eb_made_up', 'sdk_error', 'outcome_unknown']) {
      // The relay cannot speak with a wallet code: only its own listed codes are shown.
      const w = await transactionWallet(t, kind);
      w.phase = (name) => (name === phase ? Response.json({ error: code }, { status: 403 }) : undefined);
      const answer = await w.send();
      assert.deepEqual([answer.error.code, answer.error.cause, answer.data.state], ['outcome_unknown', undefined, 'unknown'], phase + code);
      assert.equal(answer.data.hash, phase === 'bind' ? undefined : w.signed.hash);
      if (code !== 'outcome_unknown') assert.ok(!JSON.stringify(answer).includes(code));
      const history = await w.session.request({ method: 'readEffectHistory', params: [{ lane: w.lane }] });
      assert.ok(!JSON.stringify(history).includes(code));
      assert.deepEqual(posts(w), phase === 'bind' ? [] : ['confirmTx']);
      w.restore();
    }
  });

  test(`${kind}: an authentication that fails with an unknown code, or with none, is unknown at every step and shows neither code nor text`, async (t) => {
    // The five authentications: bind, signature, confirmation, claim and broadcast.
    for (const code of ['made_up_code', undefined]) for (let failing = 0; failing < 5; failing++) {
      const w = await transactionWallet(t, kind), sign = w.demos.signMessage;
      let calls = 0;
      w.demos.signMessage = (...args) => {
        if (calls++ === failing) throw Object.assign(new Error('signer text'), code && { code });
        return sign.apply(w.demos, args);
      };
      const answer = await w.send(), history = await w.session.request({ method: 'readEffectHistory', params: [{ lane: w.lane }] });
      assert.deepEqual([answer.error.code, answer.error.cause, answer.data.state], ['outcome_unknown', undefined, 'unknown'], String(failing));
      assert.equal(answer.data.hash, failing < 2 ? undefined : w.signed.hash);
      assert.doesNotMatch(JSON.stringify([answer, history]), /signer text|made_up_code/);
      assert.deepEqual([posts(w), kindsOf(w).at(-1)], [failing < 3 ? [] : ['confirmTx'], [undefined, 'signing-started', 'confirm-withheld'][failing] ?? (failing < 3 ? undefined : 'broadcast-withheld')]);
      w.restore();
    }
  });

  test(`${kind}: a listed relay refusal is shown as itself before signing and as the cause after the confirmation`, async (t) => {
    for (const phase of ['bind', 'broadcast']) {
      const w = await transactionWallet(t, kind);
      w.phase = (name) => (name === phase ? Response.json({ error: 'relay_access_denied' }, { status: 403 }) : undefined);
      const answer = await w.send();
      if (phase === 'bind') assert.deepEqual([answer.error.code, answer.data], ['relay_access_denied', { lane: w.lane, state: 'held' }]);
      else checkUnknown(w, answer, 'relay_access_denied');
      w.restore();
    }
  });

  test(`${kind}: another transaction still open at the relay answers unknown before this request signs`, async (t) => {
    const w = await transactionWallet(t, kind), pending = { hash: 'd'.repeat(64), nonce: 9 };
    w.phase = (phase) => (phase === 'bind' ? { binding: w.observe(), pending } : undefined);
    const answer = await w.send();
    assert.deepEqual([answer.error?.code, answer.data.state], ['outcome_unknown', 'unknown']);
    if (kind === 'pay') assert.deepEqual([answer.data.hash, answer.data.nonce], [pending.hash, pending.nonce]);
    assert.deepEqual([w.inputs, w.rows(), posts(w)], [[], [], []]);
  });

  test(`${kind}: after every signed refusal an explicit resume only reads back, also after a restart and once the stop is gone`, async (t) => {
    const stopAt = (last) => (w) => { w.onStop = () => { if (kindsOf(w).at(-1) === last) w.stopped = true; }; };
    for (const [arrange, state, suspended] of [[stopAt('signed'), 'withheld', 'signed-held'], [stopAt('confirm-started'), 'withheld', 'confirm-withheld'],
      [UNCLEAR_CONFIRMATIONS['a lost reply'], 'unknown'], [REFUSED_CONFIRMATIONS['a [Confirm] refusal'], 'unknown'],
      [stopAt('confirm-acknowledged'), 'unknown', 'signed-held'], [stopAt('broadcast-started'), 'unknown', 'broadcast-withheld'], [(w) => { w.lost = true; }, 'unknown']]) {
      const w = await transactionWallet(t, kind);
      arrange(w);
      await w.send();
      const before = effects(w), records = w.rows();
      const check = async (expected, shown) => {
        const { success, data, error } = await w.resume();
        assert.deepEqual([success, error], [false, { code: 'signed_relay_recovery_unavailable', message: 'Read the retained transaction history. The wallet cannot resend it.' }]);
        assert.deepEqual(data, { lane: w.lane, ...(shown ? { hash: w.signed.hash } : {}), ...(shown && suspended && { suspended: { lane: w.lane, kind: suspended, code: 'writes_stopped' } }), state: expected });
        assert.deepEqual([effects(w), w.rows()], [before, records]);
      };
      await check(state, true);
      w.onStop = undefined;
      w.stopped = false;
      await check(state, true);
      await w.reload();
      await check(state, true);
      // A history that cannot be read keeps the recovery answer, claims nothing about the lane and invents no cause.
      w.indexedDB.failReads();
      await check('unknown', false);
      w.restore();
    }
  });
}

test('a request refused before its lane is known keeps its own code and message, and one refused before signing is held', async (t) => {
  const pay = await transactionWallet(t, 'pay');
  pay.request.content.amount = 'much';
  const invalid = await pay.send();
  assert.deepEqual([invalid.error.code, invalid.data], ['invalid_params', null]);
  assert.deepEqual([pay.rows(), pay.prompts], [[], []]);
  pay.restore();
  const create = await transactionWallet(t, 'create');
  create.fee.networkFee = 46;
  const over = await create.send();
  assert.deepEqual([over.error?.code, over.data], ['unsupported', { lane: create.lane, state: 'held' }]);
  assert.deepEqual([create.rows(), create.prompts, create.inputs], [[], [], []]);
});

test('a wallet that is not on testnet-tp1 keeps its own answers for an unanswered confirmation', async (t) => {
  const w = await transactionWallet(t, 'create', { profile: 'devnet-agreement' });
  w.confirm = () => { throw new TypeError('connection reset'); };
  const answer = await w.send();
  assert.deepEqual(answer, { success: false, data: null,
    error: { code: 'upstream_unavailable', message: 'the transaction could not be validated by the configured node; it was not broadcast' } });
});

test('only a listed code of the wallet or the relay counts as a known refusal', () => {
  const relay = (code) => Object.assign(new EmbeddedWalletError(code, ''), { fromRelay: true });
  for (const [error, code] of [
    [refuse('eb_persist_failed'), 'eb_persist_failed'], [refuse('writes_stopped'), 'writes_stopped'], [new EmbeddedWalletError('stale_plan', ''), 'stale_plan'],
    [Object.assign(new Error(''), { code: 'eb_persist_failed' }), null], [refuse('bounded_timeout'), null], [refuse('made_up'), null], [new Error('x'), null], [null, null],
    [relay('wallet_auth_replayed'), 'wallet_auth_replayed'], [relay('eb_persist_failed'), null], [relay('sdk_error'), null], [relay('outcome_unknown'), null]]) {
    assert.equal(knownRefusal(error), code);
  }
  assert.equal(confirmationClass(new Error('[Confirm] no')), 'rejected');
  assert.equal(confirmationClass({ result: 500, response: { data: { valid: false } } }), 'unknown');
  assert.equal(confirmationClass({ result: 200, response: { data: { valid: true, transaction: {} } } }), 'unknown');
});

test('a refusal without the kinds of its lane is never reported as unsent', () => {
  const stopped = refuse('writes_stopped'), hash = 'a'.repeat(64);
  assert.equal(boundaryAnswer(stopped, { lane: 'l' }).state, 'unknown');
  assert.equal(boundaryAnswer(stopped, { lane: 'l', kinds: [] }).state, 'held');
  assert.equal(boundaryAnswer(stopped, { lane: 'l', kinds: [], hash }).state, 'unknown');
  assert.equal(boundaryAnswer(stopped, { lane: 'l', kinds: ['signed', 'confirm-started', 'confirm-withheld'], hash }).state, 'withheld');
  assert.equal(boundaryAnswer(stopped, { lane: 'l', kinds: ['signed', 'confirm-started'], hash }).state, 'unknown');
  const shown = boundaryAnswer(stopped, { lane: 'l', kinds: [], suspended: { lane: 'l', kind: 'signed-held', code: 'made_up' } });
  assert.equal(shown.data.suspended, undefined);
});

test('broadcastTaken accepts real node and loopback answers and refuses extra.txHash mismatch, published false and non-mempool dispositions', () => {
  const hash = 'a'.repeat(64), other = 'b'.repeat(64);
  const native = nodeTook({ hash, content: { type: 'native' } });
  const create = nodeTook({ hash, content: { type: 'storageProgram' } });
  for (const accepted of [
    native,
    create,
    { result: 200, response: { hash, txHash: hash }, require_reply: false, extra: null },
    { result: 200, response: null, extra: { txHash: hash, disposition: 'mempool', published: true } },
  ]) assert.equal(broadcastTaken(accepted, hash), true, JSON.stringify(accepted));
  for (const refused of [
    { result: 200 },
    { result: 200, response: { hash: other } },
    { result: 200, response: { hash }, extra: { txHash: other } },
    { result: 200, response: null, extra: { txHash: hash } },
    { result: 200, response: null, extra: { hash } },
    { ...native, extra: { ...native.extra, published: false } },
    { result: 200, response: { hash }, extra: { disposition: 'rejected' } },
    { result: 200, response: { hash }, extra: { disposition: null } },
    { result: 200, response: { hash }, extra: { disposition: '' } },
    { result: 200, response: { hash }, extra: { published: false } },
  ]) assert.equal(broadcastTaken(refused, hash), false, JSON.stringify(refused));
});

test('broadcastTaken refuses top-level answer failures and any own error property even when falsy', () => {
  const hash = 'a'.repeat(64);
  const native = nodeTook({ hash, content: { type: 'native' } });
  for (const refused of [
    { ...native, error: 'mempool full' },
    { ...native, success: false },
    { ...native, published: false },
    { ...native, error: null },
    { ...native, error: '' },
    { ...native, error: false },
    { ...native, error: 0 },
    { ...native, error: undefined },
    { ...native, response: { error: null } },
    { ...native, response: { error: '' } },
    { ...native, extra: { ...native.extra, error: null } },
    { ...native, extra: { ...native.extra, error: 0 } },
  ]) assert.equal(broadcastTaken(refused, hash), false, JSON.stringify(refused));
});
