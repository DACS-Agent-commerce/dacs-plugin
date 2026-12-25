// What the purchase factory checks before it builds anything, and what it hands to the purchase adapter: the real factory with purchases held in
// this package and admitted in the client. A row that also needs the open switch runs once more in a second process of this file.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const isActivated = process.env.DACS_TEST_COMPOSITION_SWITCH === 'open';
Object.assign(process.env, { NODE_ENV: 'test', DACS_TEST_ACTIVATION_FIXTURE: 'testnet-tp1', DACS_TEST_FACTORY_SWITCH: isActivated ? 'open' : 'held',
  DACS_TEST_CLIENT_STATE_FILE: fileURLToPath(new URL('./dacs/purchase-admission-state.mjs', import.meta.resolve('@kynesyslabs/dacs-client'))) });
if (isActivated) await import('../helpers/activation-hook.mjs');
await import('../helpers/client-hold-hook.mjs');
const { entry } = await import('../helpers/keystore-entry-hook.mjs');
const { construction } = await import('../helpers/construction-observer-hook.mjs');
const { createFactoryWorld, DEM, settle } = await import('../helpers/factory-world.mjs');
const { countRequests, effectsOf, filesUnder } = await import('../helpers/world-effects.mjs');
const { runInSecondProcess } = await import('../helpers/second-process.mjs');
const { expectResult } = await import('../helpers/tool-client.mjs');
const { STDIO_PURCHASE_ACTIVATION } = await import('../../src/activation.mjs');
const { listingPortFor } = await import('../../src/runtime.mjs');
const { OUTWARD_REFUSALS } = await import('../../src/seller-output.mjs');

assert.equal(STDIO_PURCHASE_ACTIVATION, isActivated ? 'testnet-tp1' : 'held');

const BUILDING = ['readKeystoreAddress', 'openPurchaseStore', 'buildPurchaseService', 'createAnchorPermitPort', 'createBuyerAdapter', 'createReconciliation', 'createWalletFor',
  'openStdioEnrollmentSource'];
/** A world without a daily limit in its settings, and `seen()`: what happened in it since its start, with the calls of the parts of a purchase. */
async function worldWithoutLimit(t, { settings = { DEMOS_DAILY_CAP_DEM: '' }, ...options } = {}) {
  const asked = countRequests(), w = await createFactoryWorld(t, { settings, ...asked, ...options });
  const fees = { calls: 0, ask() { fees.calls++; throw new Error('no fee is asked for here'); } }, before = effectsOf(w, { entry, asked }), files = filesUnder(w.dir);
  construction.clear();
  const seen = () => {
    const now = effectsOf(w, { entry, asked });
    return { ...Object.fromEntries(Object.entries(now).map(([name, count]) => [name, count - before[name]])), feeQuestions: fees.calls,
      gets: construction.gets.length, built: BUILDING.filter(name => construction.named(name).length > 0) };
  };
  return { ...w, fees, files, seen };
}
const NOTHING = { openings: 0, pages: 0, messageSignatures: 0, transactionSignatures: 0, nodeRequests: 0, directoryRequests: 0, sellerRequests: 0, broadcasts: 0,
  feeQuestions: 0, gets: 0, built: [] };

/** Ask a factory with these settings for a purchase twice. Both times it refuses with the limit's code, and nothing happens before that. */
async function expectNoLimit(w, changes) {
  const { factory } = w.openFactory({ changes, seams: { stepFeeCeilings: w.fees.ask } });
  for (let attempt = 0; attempt < 2; attempt++) {
    const { code, error } = await settle(factory.get());
    assert.deepEqual([code, error?.message], ['purchase_limit_invalid', 'purchase_limit_invalid']);
    assert.equal(factory.built(), false);
  }
  await factory.close();
  assert.deepEqual(w.seen(), NOTHING);
  assert.deepEqual(filesUnder(w.dir), w.files);
  // Beside the state folder there is the keystore, and the lock file of the wallet that wrote it.
  assert.deepEqual(Object.keys(w.files).filter(path => !['state/', 'keys/holders/'].some(folder => path.startsWith(folder))), ['keys/buyer.keystore']);
}

test('a missing daily limit stops construction before any key, approval or seller step', async t => {
  if (isActivated) {
    await t.test('dacs_buy says which setting is missing', async t => {
      const w = await worldWithoutLimit(t), call = await w.serverTools();
      const code = 'purchase_limit_invalid';
      expectResult(await call('dacs_buy', w.request), { code, message: OUTWARD_REFUSALS[code] }, true);
      assert.deepEqual(w.seen(), NOTHING);
      assert.deepEqual(filesUnder(w.dir), w.files);
    });
    await t.test('with the setting the same call builds the purchase parts and asks the person', async t => {
      const w = await worldWithoutLimit(t, { settings: { DEMOS_DAILY_CAP_DEM: '4000' }, answer: () => 'deny' }), call = await w.serverTools();
      const { structuredContent: shown } = await call('dacs_buy', w.request);
      assert.equal(shown.outcome?.code, 'approval_declined', JSON.stringify(shown));
      const { gets, pages, openings, built } = w.seen();
      assert.deepEqual([gets, pages, openings, built], [1, 1, 0, BUILDING]);
      assert.equal(construction.named('readKeystoreAddress').length, 1);
    });
    return;
  }
  const w = await worldWithoutLimit(t);
  assert.equal(Object.hasOwn(w.purchaseConfig, 'dailyCapOs'), false);
  await expectNoLimit(w, {});
  // The limit is asked for before the fee function, which is missed next.
  const { factory: next } = w.openFactory({ changes: { dailyCapOs: 1_000n * DEM }, seams: { stepFeeCeilings: undefined } }), { code, error } = await settle(next.get());
  assert.deepEqual([code, error.details], ['purchase_composition_invalid', { field: 'stepFeeCeilings' }]);
  assert.deepEqual(w.seen(), NOTHING);
  await runInSecondProcess(t, import.meta.url, { DACS_TEST_COMPOSITION_SWITCH: 'open' });
});

test('a malformed daily limit stops construction before any key, approval or seller step', async t => {
  for (const [name, dailyCapOs] of [['null', null], ['a text', '4000'], ['a number', 4000], ['not a number', NaN], ['a negative amount', -1n]]) {
    await t.test(name, async t => expectNoLimit(await worldWithoutLimit(t), { dailyCapOs }));
  }
});

test("the purchase adapter gets the service's own key reader, not a wrapper or a scan", async t => {
  const w = await worldWithoutLimit(t, { settings: {} }), only = name => { const calls = construction.named(name); assert.equal(calls.length, 1, name); return calls[0]; };
  const payee = `0x${'c'.repeat(64)}`, READERS = ['history', 'operation', 'operationByKey', 'token'];
  assert.equal(w.factory.built(), false);
  const built = await w.factory.get();
  assert.equal(w.factory.built(), true);
  // The builder has returned and one reconciliation has run over the empty journal before the one adapter is made and handed out.
  const service = only('buildPurchaseService'), run = only('run'), adapter = only('createBuyerAdapter'), { value: savedStore } = only('openPurchaseStore'), [given] = service.args, [options] = adapter.args;
  for (const name of ['openPurchaseStore', 'createAnchorPermitPort']) assert.ok(service.after.includes(name), name);
  assert.ok(run.after.includes('buildPurchaseService'));
  assert.ok(adapter.after.includes('run') && run.error === undefined);
  assert.deepEqual([built.adapter === adapter.value, built.readers === service.value.readers], [true, true]);

  assert.deepEqual([Object.keys(options.readers).sort(), Object.keys(service.readers).sort()], [READERS, READERS]);
  for (const name of READERS) assert.ok(typeof options.readers[name] === 'function' && options.readers[name] === service.value.readers[name] && options.readers[name] === service.readers[name], name);
  assert.deepEqual([options.anchorPermit === only('createAnchorPermitPort').value, options.savedPurchases === savedStore.savedPurchases, options.service === service.value.service], [true, true, true]);
  assert.equal(options.assertPayeeAllowed(payee), undefined);

  // The builder gets the fixed text service, the checker of this factory's own Listing port and the protocol parts, and no seller endpoint.
  const { dacsProtocol } = given, { walletAgreement } = dacsProtocol;
  assert.deepEqual([given.service, Object.isFrozen(given.service), given.verifier === (await listingPortFor(w.config).ready()).verifier, given.verifier === options.verifier], [{ kind: 'fixed-text' }, true, true, true]);
  assert.deepEqual([Object.keys(walletAgreement).sort(), dacsProtocol.nativeAgreementPayment === walletAgreement.sourceCapability], [['bridgeFor', 'journal', 'network', 'readAgreementDelivery', 'rpcUrl', 'sourceCapability'], true]);
  for (const name of ['nativePaymentEvidence', 'nativeSellerCommitment']) assert.ok(dacsProtocol[name], name);
  assert.equal('sellerEndpoint' in dacsProtocol, false);
  assert.equal(given.buyerMandateCapOs, String(1_000n * DEM));

  const isIdle = db => {
    const { openings, pages, messageSignatures, transactionSignatures, sellerRequests, broadcasts, feeQuestions } = w.seen();
    assert.deepEqual([openings, pages, messageSignatures, transactionSignatures, sellerRequests, broadcasts, feeQuestions], Array(7).fill(0));
    assert.deepEqual([db.prepare('SELECT count(*) AS saved FROM operations').get().saved, w.reserved()], [0, []]);
  };
  isIdle(given.db);
  await w.factory.close();

  // An empty list allows nobody, and a limit above the most that a buyer may spend in a day is cut to that.
  construction.clear();
  const { factory: next } = w.openFactory({ changes: { recipientAllowlist: [], dailyCapOs: 4_001n * DEM }, seams: { stepFeeCeilings: w.fees.ask } });
  await next.get();
  const [{ assertPayeeAllowed }] = only('createBuyerAdapter').args, [{ buyerMandateCapOs, db }] = only('buildPurchaseService').args;
  assert.throws(() => assertPayeeAllowed(payee), { code: 'purchase_payee_not_allowed' });
  assert.equal(buyerMandateCapOs, '4000000000000');
  isIdle(db);
  await next.close();
});
