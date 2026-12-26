// What a server does with saved purchases after a restart on the same files, through the real server and the real factory. Both purchase switches are
// open in this file.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

Object.assign(process.env, { NODE_ENV: 'test', DACS_TEST_ACTIVATION_FIXTURE: 'testnet-tp1',
  DACS_TEST_CLIENT_STATE_FILE: fileURLToPath(new URL('./dacs/purchase-admission-state.mjs', import.meta.resolve('@kynesyslabs/dacs-client'))) });
await import('../helpers/activation-hook.mjs');
// This one comes before the world, whose own double of the whole connector then stays out.
const network = await import('../helpers/seller-connector-hook.mjs');
await import('../helpers/client-hold-hook.mjs');
const { entry } = await import('../helpers/keystore-entry-hook.mjs');
const { construction } = await import('../helpers/construction-observer-hook.mjs');
const { accepted, createFactoryWorld, RPC_URL, settle } = await import('../helpers/factory-world.mjs');
const { countRequests, effectsOf, filesUnder, isPaymentFeeRead } = await import('../helpers/world-effects.mjs');
const { expectResult } = await import('../helpers/tool-client.mjs');

/** The address of the same chain over plain HTTP. */
const PLAIN = { chainRpcUrl: RPC_URL.replace('https:', 'http:') };
const NOTHING = { openings: 0, pages: 0, messageSignatures: 0, transactionSignatures: 0, nodeRequests: 0, directoryRequests: 0, sellerRequests: 0, broadcasts: 0 };

const EMPTY = createHash('sha256').digest('hex');
/** Every saved file of a world with the hash of its bytes. SQLite's index of a log and an empty log are left out: a reader makes both, and they hold no row. */
const savedFiles = w => Object.fromEntries(Object.entries(filesUnder(w.dir)).filter(([name, hash]) => !name.endsWith('.sqlite-shm') && !(name.endsWith('.sqlite-wal') && hash === EMPTY)));

/** A world with the client's own seller connector. `effects()` counts what happened in it so far. */
async function countedWorld(t, { chain = () => undefined, ...options } = {}) {
  const asked = countRequests(), w = await createFactoryWorld(t, { connector: 'real', ...options, directory: asked.directory, chain(message, ...rest) { asked.chain(message); return chain(message, ...rest); } });
  return { ...w, effects: () => effectsOf(w, { entry, asked, network }) };
}

test('a status read over plain HTTP never starts a payment and a new purchase refuses before any page', async t => {
  await t.test('the status of a finished Start', async t => {
    let world = null;
    const w = world = await countedWorld(t, { chain(message) { if (isPaymentFeeRead(message, world)) throw new TypeError('fetch failed'); } }), { adapter } = await w.factory.get(), { value: bought, error } = await settle(adapter.buy(w.request));
    await Promise.allSettled(w.visits);
    assert.deepEqual([bought?.status, w.links.length, w.node.broadcasts], ['awaiting_approval', 2, 1], error?.stack ?? JSON.stringify(bought));
    await w.factory.close();
    // The files are the purchase store, both journals and the daily limit. The factory's parts would count as calls, and so would each `get()`.
    const files = savedFiles(w), effects = w.effects(), debits = w.reserved();
    construction.clear();
    const overHttp = await w.serverTools(PLAIN), { structuredContent: shown } = await overHttp('dacs_purchase_status', { purchaseId: bought.purchaseId });
    assert.deepEqual([shown.purchaseId, shown.status, shown.verified], [bought.purchaseId, 'awaiting_approval', false], JSON.stringify(shown));
    assert.deepEqual([w.effects(), construction.gets, construction.calls, savedFiles(w)], [effects, [], [], files]);
    await overHttp.close();
    assert.deepEqual([w.effects(), savedFiles(w), w.reserved()], [effects, files, debits]);

    // Over HTTPS a call that asks the factory reads the node and compares the saved amounts.
    const overHttps = await w.serverTools(), { structuredContent: again } = await overHttps('dacs_buy', w.request);
    assert.deepEqual([again.purchaseId, construction.gets.length, construction.named('run').length, w.effects().nodeRequests > effects.nodeRequests], [bought.purchaseId, 1, 1, true]);
  });

  await t.test('a new purchase', async t => {
    const OTHER = 'f'.repeat(64), identityReads = [], readBeforePage = [];
    let isOther = false;
    const w = await countedWorld(t, { answer() { readBeforePage.push(identityReads.length > 0); return 'deny'; }, chain(message, data) {
      if (message !== 'getBlockByNumber' || ![0, 1].includes(Number(data.blockNumber))) return undefined;
      identityReads.push(data.blockNumber);
      return isOther && Number(data.blockNumber) === 0 ? Response.json(accepted({ id: 1, number: 0, status: 'confirmed', hash: OTHER })) : undefined;
    } });
    /** One server from its start to its end, and what a purchase through it did. */
    async function buyThrough(settings, more, check) {
      const before = w.effects(), call = await w.serverTools(settings);
      identityReads.length = 0;
      construction.clear();
      const answer = await call('dacs_buy', { ...w.request, ...more }), after = w.effects();
      check(answer, Object.fromEntries(Object.entries(after).map(([name, count]) => [name, count - before[name]])));
      await call.close();
    }
    const files = savedFiles(w);
    await buyThrough(PLAIN, {}, ({ isError, structuredContent: { code } }, done) => {
      assert.deepEqual([isError, code, done], [true, 'purchase_https_required', NOTHING]);
      assert.deepEqual([construction.gets, savedFiles(w)], [[], files]);
    });
    // The same purchase over HTTPS opens its first page, which the person declines, after the node's identity was read.
    await buyThrough({}, {}, ({ structuredContent: shown }, done) => assert.deepEqual([shown.outcome?.code, done.pages, readBeforePage], ['approval_declined', 1, [true]], JSON.stringify(shown)));

    isOther = true;
    const saved = savedFiles(w);
    await buyThrough({}, { new_purchase: true }, (answer, done) => {
      expectResult(answer, { code: 'testnet_admission_refused' }, true);
      const [{ error }] = construction.gets;
      assert.deepEqual([construction.gets.length, error.code, error.message, error.cause?.code], [1, 'testnet_admission_refused', 'testnet_admission_refused', 'identity_mismatch']);
      assert.deepEqual({ ...done, nodeRequests: 0 }, NOTHING);
      assert.deepEqual([identityReads.length > 0, w.reserved(), savedFiles(w)], [true, [], saved]);
    });
    isOther = false;
    await buyThrough({}, { new_purchase: true }, ({ structuredContent: shown }, done) => assert.deepEqual([shown.outcome?.code, done.pages, readBeforePage], ['approval_declined', 1, [true, true]], JSON.stringify(shown)));
  });
});
