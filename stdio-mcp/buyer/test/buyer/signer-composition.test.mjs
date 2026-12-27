// The guard composed with the installed wallet SDK, its transport owner and the plugin's own network admission.
import assert from 'node:assert/strict';
import {after, before, test} from 'node:test';
import {PAID_WRITE_FEE_CEILING_OS} from '@kynesyslabs/dacs-client';
import {FIXTURE_ENDPOINT} from './fixture-node.mjs';
import {createWorld, everyPaid, makePurchase, NOW, paidStep, refuses, sendsOnce, serveRows, startRows, stopsAt} from './signer-world.mjs';

const rows = [];
const row = (title, run) => rows.push({title, run});
const PORTS = ['journal', 'lane', 'guards', 'admission', 'clock', 'monotonic', 'binding', 'currentLocal', 'readOperation', 'consumeApprovedSelection',
  'assertPayeeAllowed'];

row('the installed wallet signs one real message through the guard, and only after a fresh network check', async t => {
  const w = await createWorld(t);
  await w.journal.withLock(async owner => {
    const purchase = makePurchase();
    await w.prepare(owner, purchase);
    await w.step(owner, purchase, 1, async () => {
      const input = await w.input(purchase, 'delegation'), start = w.artifacts();
      w.onFence = () => { throw Object.assign(new Error('chain_identity_changed'), {code: 'chain_identity_changed'}); };
      await refuses(w, 'chain_identity_changed', () => w.sign(owner, input));
      w.reset();
      assert.match(await w.sign(owner, input), /^[0-9a-f]{128}$/);
      assert.equal(w.artifacts(), start + 1);
    });
  });
});

row('a guard with a missing or wrong part is refused with TypeError before anything is written or signed', async t => {
  const w = await createWorld(t), before = w.effects();
  for (const name of PORTS) for (const value of [undefined, null, {}]) {
    const part = {[name]: value};
    if (name === 'binding' && value) part.binding = {...w.binding, localDigest: undefined};
    await assert.rejects(createWorld(t, {wallet: false, ports: part}), TypeError, name);
  }
  // The network check is the nested one. A flat method is another shape.
  await assert.rejects(createWorld(t, {wallet: false, ports: {admission: {bind() {}, beforeSignature() {}}}}), TypeError);
  assert.deepEqual(w.effects(), before);
});

row('closing the installed wallet owner and opening a new one makes the old guard and the old pass refuse with zero key signatures or sends', async t => {
  const w = await createWorld(t);
  await w.journal.withLock(async owner => {
    const purchase = makePurchase();
    await w.prepare(owner, purchase);
    await w.step(owner, purchase, 1, async () => {
      const input = await w.input(purchase, 'delegation'), {message} = input.walletRequest;
      await w.guard.expect(owner, input);
      const pass = w.session.effectPass({fence: await w.owner.acquireConnectionFence(), deadline: w.now + 10_000, refreshAuthority: async () => {},
        finalStop: () => {}, synchronousChecks: [w.guard.finalCheck], feeCeilingOs: PAID_WRITE_FEE_CEILING_OS});
      const signInPass = () => w.session.runInEffectPass(pass, () => w.session.wallet.request({method: 'sign', params: [message]}));
      assert.equal((await signInPass()).success, true);
      w.owner.close();
      const start = w.effects(), replacement = await createWorld(t);
      assert.notDeepEqual(replacement.owner.currentLocal(), w.binding.local);
      await assert.rejects(signInPass, error => error.code === 'profile_not_admitted' && error.cause.code === 'transport_closed');
      await refuses(w, 'tp1_local_binding_changed', () => w.guard.approve(input.walletRequest));
      w.localReader = replacement.owner.currentLocal;
      await refuses(w, 'tp1_local_binding_changed', () => w.guard.approve(input.walletRequest));
      assert.deepEqual(w.effects(), start);
    });
  });
});

/** What one or more sends used of the key and the network since `start`: message signatures, transaction signatures and sends. */
const usedSince = (w, start) => {
  const now = w.effects();
  return ['artifactSignatures', 'transactionSignatures', 'dispatches'].map(name => now[name] - start[name]);
};

row('the wallet logs in to the node afresh to confirm and to send, and closing Approval 1 at the last check stops the next of the two', async t => {
  const open = await createWorld(t);
  await paidStep(open, 'anchor-create', async ({owner, input}) => {
    await sendsOnce(open, await open.runPaid(owner, input));
    const [confirm, send, ...others] = open.logins, start = open.effects();
    assert.deepEqual(others, []);
    assert.notEqual(confirm.stamp, send.stamp);
    // The node answers no login twice, so a copied one sends nothing.
    const {headers, body} = send, replayed = await fetch(FIXTURE_ENDPOINT, {method: 'POST', headers, body});
    assert.deepEqual(await replayed.json(), {result: 401, response: 'wallet_auth_replayed'});
    assert.deepEqual(open.effects(), start);
  });
  for (const phase of ['confirmTx', 'broadcastTx']) {
    const w = await createWorld(t);
    await paidStep(w, 'anchor-create', async ({owner, purchase, input}) => {
      const run = await w.runPaid(owner, input), {originalRequest, content} = run.shown;
      assert.deepEqual(w.trace.filter(name => ['record', 'permit', 'claim'].includes(name)), ['record', 'permit', 'claim']);
      assert.deepEqual(await w.guard.retained(input), {operationId: purchase.id, content, originalRequest, writeState: 'claimed'});
      await stopsAt(w, run, phase, 'approval_binding_closed', () => w.guard.closeBinding(owner, input));
    });
  }
});

row('node logins in one tick, with a clock that runs backwards or at the same time send nothing once the approval has expired or closed', async t => {
  const expiresAt = NOW + 5_000;
  for (const timing of ['one tick', 'backwards', 'at the same time']) for (const [end, code] of Object.entries({open: undefined, expired: 'approval_expired', closed: 'approval_binding_closed'})) {
    const w = await createWorld(t);
    await paidStep(w, 'anchor-create', async ({owner, input}) => {
      const {permit} = await w.runPaid(owner, input), start = w.effects(), send = () => w.send(input.originalRequest, permit, input.material.feeCeilingOs);
      w.onPhase = async phase => {
        if (phase === 'confirmTx' && timing === 'backwards') w.now -= 1_000;
        if (phase !== 'broadcastTx') return;
        if (end === 'expired') w.now = expiresAt;
        if (end === 'closed') await w.guard.closeBinding(owner, input);
      };
      const answers = await Promise.all(timing === 'at the same time' ? [send(), send()] : [send()]), sent = end === 'open' ? 1 : 0;
      assert.equal(w.refusal?.code, code);
      assert.equal(answers.filter(({success}) => success).length, sent);
      assert.deepEqual(usedSince(w, start), [0, 1, sent], `${timing}, ${end}`);
      assert.equal(new Set(w.logins.map(({stamp}) => stamp)).size, w.logins.length);
    }, {purchase: makePurchase({expiresAt})});
  }
});

row('the installed wallet signs a CREATE of exactly eighteen DEM in all, and refuses nineteen although its fee alone is within the limit', async t => {
  const run = async (networkFee, work) => {
    const w = await createWorld(t);
    await paidStep(w, 'anchor-create', async ({owner, input}) => {
      w.node({networkFee});
      await work(w, owner, input);
    }, {purchase: makePurchase({padding: 5_000})});
  };
  await run(15, async (w, owner, input) => {
    const made = await w.runPaid(owner, input), {storageFeeDem, totalDem} = made.shown.content.content.debit;
    assert.deepEqual([storageFeeDem, totalDem], ['2', '18']);
    await sendsOnce(w, made);
  });
  await run(16, async (w, owner, input) => {
    const {shown, permit} = await w.runPaid(owner, input), start = w.effects();
    assert.equal(shown.content.content.debit.totalDem, '19');
    const answer = await w.send(shown.originalRequest, permit, shown.material.feeCeilingOs);
    assert.deepEqual([answer.success, answer.error.code], [false, 'write-fee-cap']);
    assert.deepEqual(usedSince(w, start), [0, 0, 0]);
  });
  await run(18, async (w, owner, input) => {
    await refuses(w, 'approval_material_invalid', async () => w.record(owner, w.decide(await w.preview(input))));
  });
});

row('An identical paid request cannot get a second permit', async t => {
  await everyPaid(t, async ({w, owner, kind, input}) => {
    const first = await w.preview(input), second = await w.preview(input), seen = [];
    assert.notEqual(first.prepared, second.prepared);
    assert.deepEqual(w.decide(first), second.shown);
    // This caller asks for a permit after any answer of the guard, so only a refusal can stop it.
    const attempt = async (view, pause) => {
      await w.record(owner, view.shown);
      await pause?.();
      return w.permit(view);
    };
    let resume;
    const recorded = new Promise(reached => { resume = {reached}; });
    const held = new Promise(release => { resume.release = release; }), permitted = attempt(first, () => { resume.reached(); return held; });
    await recorded;
    const {revision} = w.journal.liveView();
    w.onUpdate = result => { seen.push(result); };
    await refuses(w, 'approval_write_spent', () => attempt(second));
    assert.deepEqual(seen, [{revision, unchanged: true}]);
    const {content, originalRequest} = await w.guard.retained(input);
    assert.deepEqual({content, originalRequest}, {content: first.shown.content, originalRequest: input.originalRequest});
    // The wallet gives no permit for content the buyer was not shown either.
    const other = structuredClone(second.shown);
    other.content.content.debit.networkFeeDem = '0';
    await refuses(w, 'paid_approval_mismatch', () => w.permit({...second, shown: other}));
    resume.release();
    const permit = await permitted;
    await w.claim(owner, first.shown);
    await sendsOnce(w, {shown: first.shown, permit});
    assert.equal(w.permits, 1);
    assert.deepEqual(w.trace.filter(name => ['record', 'permit', 'claim', 'sign'].includes(name)), kind === 'anchor-create' ? ['record', 'permit', 'claim', 'sign', 'sign'] : ['record', 'permit', 'claim', 'sign']);
  });
});

if (process.argv[2] === 'rows') serveRows(rows);
else {
  let child;
  before(async () => { child = await startRows(import.meta.url, 'testnet-tp1'); });
  after(() => child?.stop());
  rows.forEach(({title}, index) => test(title, () => child.run(index)));
}
