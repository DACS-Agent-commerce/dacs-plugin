// The guard composed with the installed wallet SDK, its transport owner and the plugin's own network admission.
import assert from 'node:assert/strict';
import {after, before, test} from 'node:test';
import {PAID_WRITE_FEE_CEILING_OS} from '@kynesyslabs/dacs-client';
import {createWorld, makePurchase, refuses, serveRows, startRows} from './signer-world.mjs';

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

if (process.argv[2] === 'rows') serveRows(rows);
else {
  let child;
  before(async () => { child = await startRows(import.meta.url, 'testnet-tp1'); });
  after(() => child?.stop());
  rows.forEach(({title}, index) => test(title, () => child.run(index)));
}
