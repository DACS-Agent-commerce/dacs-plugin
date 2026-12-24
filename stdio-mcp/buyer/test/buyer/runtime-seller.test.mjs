// Purchases through the real server and the real factory against a scripted seller, up to the recorded order. The purchase switch is open in this
// file. A row that also needs the held one runs once more in a second process of this file.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const isHeld = process.env.DACS_TEST_SELLER_SWITCH === 'held';
Object.assign(process.env, { NODE_ENV: 'test', DACS_TEST_ACTIVATION_FIXTURE: 'testnet-tp1',
  DACS_TEST_CLIENT_STATE_FILE: fileURLToPath(new URL('./dacs/purchase-admission-state.mjs', import.meta.resolve('@kynesyslabs/dacs-client'))) });
if (!isHeld) await import('../helpers/activation-hook.mjs');
// This one comes before the world, whose own double of the whole connector then stays out.
const network = await import('../helpers/seller-connector-hook.mjs');
await import('../helpers/client-hold-hook.mjs');
const { entry } = await import('../helpers/keystore-entry-hook.mjs');
const { construction } = await import('../helpers/construction-observer-hook.mjs');
const { createFactoryWorld, settle } = await import('../helpers/factory-world.mjs');
const { countRequests, effectsOf, filesUnder } = await import('../helpers/world-effects.mjs');
const { runInSecondProcess } = await import('../helpers/second-process.mjs');
const { expectResult } = await import('../helpers/tool-client.mjs');
const { DACS_SELLER_SESSION_PATHS } = await import('@kynesyslabs/dacs/wire');
const { STDIO_PURCHASE_ACTIVATION } = await import('../../src/activation.mjs');

assert.equal(STDIO_PURCHASE_ACTIVATION, isHeld ? 'held' : 'testnet-tp1');

/** A world with the client's own seller connector, and `seen()`: what happened in it since its start or since the last `mark()`. */
async function sellerWorld(t, options = {}) {
  const asked = countRequests(), w = await createFactoryWorld(t, { connector: 'real', ...asked, ...options });
  let before;
  const now = () => effectsOf(w, { entry, asked, network }), mark = () => { before = now(); construction.clear(); };
  mark();
  return { ...w, asked, mark, seen: () => Object.fromEntries(Object.entries(now()).map(([name, count]) => [name, count - before[name]])) };
}
/** The key under which the adapter saves the first purchase of a Listing. */
const firstKeyOf = ({ listingId, version, seller }) => `stdio-first:${createHash('sha256').update(JSON.stringify([listingId, version, seller])).digest('hex')}`;
const NOTHING = { openings: 0, pages: 0, messageSignatures: 0, transactionSignatures: 0, nodeRequests: 0, directoryRequests: 0, sellerRequests: 0, broadcasts: 0 };

test('with stdio held and the SDK admitted, session signing and retained-byte egress are refused and dacs_buy refuses before any approval', async t => {
  const code = 'funded_purchase_unavailable';
  if (isHeld) {
    const w = await sellerWorld(t), call = await w.serverTools(), files = filesUnder(w.dir);
    expectResult(await call('dacs_buy', w.request), { code }, true);
    assert.deepEqual([w.seen(), construction.gets.length, filesUnder(w.dir)], [NOTHING, 0, files]);

    const { adapter, readers } = await w.factory.get();
    w.mark();
    const refused = await settle(adapter.buy(w.request));
    assert.equal(refused.code, code, refused.message);
    assert.deepEqual([w.seen(), readers.operationByKey(firstKeyOf(w.request)), w.budgetLedger().keyedAll()], [NOTHING, null, []]);
    return;
  }
  // With the open switch the server asks its factory once, checks the same Listing and shows it to the person, who declines here.
  const answers = ['deny', 'approve', 'deny'], w = await sellerWorld(t, { answer: ({ number }) => answers[number - 1] }), call = await w.serverTools();
  const { structuredContent: shown } = await call('dacs_buy', w.request);
  assert.deepEqual([shown.outcome.code, construction.gets.length, w.seen().pages], ['approval_declined', 1, 1], JSON.stringify(shown));
  await call.close();
  w.mark();
  // The factory's own adapter opens the wallet once for the same purchase after a yes, and its first request leaves. The order itself is declined.
  const { adapter, readers } = await w.factory.get(), { value: ended } = await settle(adapter.buy({ ...w.request, newPurchase: true }));
  await Promise.allSettled(w.visits);
  const { openings, pages, transactionSignatures } = w.seen();
  assert.deepEqual([ended?.outcome.code, openings, pages, transactionSignatures], ['approval_declined', 1, 2, 0]);
  assert.equal(readers.operationByKey(firstKeyOf(w.request)).id, shown.purchaseId, 'a first purchase is saved under this key');
  assert.deepEqual([network.requests[0].path, network.requests[0].sent], [DACS_SELLER_SESSION_PATHS.begin, true]);
  await runInSecondProcess(t, import.meta.url, { DACS_TEST_SELLER_SWITCH: 'held' });
});
