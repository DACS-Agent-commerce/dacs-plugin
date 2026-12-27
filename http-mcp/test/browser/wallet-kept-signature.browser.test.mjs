// A signature the wallet kept from an earlier Start, in a real browser: the gate, the wallet session, its IndexedDB records and
// its Web Locks, over a page load and in a second tab. The page's own request is a function here; no server is asked.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chromeSkipReason } from '../helpers/embedded-wallet-fixtures.mjs';
import { authority, testBrowser, transport } from '../helpers/portal-tp1.mjs';
import { makeStagedFixture } from '../helpers/start-staged-tp1-world.mjs';
import { now } from '../helpers/tp1-create-content.mjs';

const ORIGIN = 'http://127.0.0.1:8080', PUBLIC = new URL('../../public/', import.meta.url);

/** In the page: opens the buyer's wallet behind a new gate, with a new key or with `phrase`. */
export async function openWallet({ base, profile, phrase, at }) {
  const [{ createSdkWalletSession }, { Demos, validateMnemonic }, { createIntentGate }, { createSignatureJournal }] = await Promise.all(
    ['portal/embedded-wallet/sdk-provider.mjs', 'portal/embedded-wallet/demos-runtime.mjs', 'portal-intent/gate.mjs', 'portal-intent/signature-journal.mjs'].map((path) => import(base + path)));
  const page = globalThis.kept = { signed: 0, sent: [], release: null };
  class Counted extends Demos {
    async signMessage(...args) { page.signed += 1; return super.signMessage(...args); }
  }
  page.gate = createIntentGate({ checkSignature: async () => true, approve: async () => true, now: () => at, claimSignature: createSignatureJournal() });
  page.session = createSdkWalletSession({ DemosCtor: Counted, validateMnemonic, approve: page.gate.approve, transactionTransport: profile });
  const { address } = phrase ? await page.session.importMnemonic(phrase) : await page.session.create();
  page.gate.attach(page.session);
  return { address, phrase: page.session.exportMnemonicForUser() };
}

/** In the page: step 1 of a Start with the record `record`. The request is lost at once, held until `release` and then lost, or taken. */
export async function begin({ view, start, record, request }) {
  const { gate, sent } = globalThis.kept, fence = gate.beginStart(view.terms.buyer.wallet);
  try {
    return await gate.beginProof(view, { fence, start: { ...start, intent: { ...start.intent, id: record } }, submit: async (signature) => {
      sent.push(signature);
      if (request === 'held') await new Promise((resolve) => { globalThis.kept.release = resolve; });
      if (request !== 'taken') throw new TypeError('TEST lost');
      return 'taken';
    } });
  } catch (error) { return { field: error.field, unknown: error.outcomeUnknown === true, notKept: error.signatureNotKept === true }; } finally { gate.finish(fence); }
}

/** In the page: how often its key signed, what it sent, and the kinds of the lane's records. */
export async function seen(lane) {
  const { signed, sent, session } = globalThis.kept, { data } = await session.request({ method: 'readEffectHistory', params: [{ lane }] });
  return { signed, sent, kinds: data.records.map(({ kind }) => kind) };
}

test('a kept signature goes out once more after a page load and from a second tab, and is made once', { skip: chromeSkipReason(), timeout: 60_000 }, async (t) => {
  const context = await (await testBrowser(t)).newContext();
  await context.route('**/*', (route) => {
    const { origin, pathname } = new URL(route.request().url());
    if (origin !== ORIGIN) return route.abort();
    if (pathname === '/') return route.fulfill({ body: '<!doctype html><title>Kept signature</title>', contentType: 'text/html' });
    if (pathname === '/portal/api/stop-state') return route.fulfill({ json: { stopped: false } });
    if (pathname === '/portal/api/tp1/authority') return route.fulfill({ json: authority() });
    if (pathname.startsWith('/portal/assets/embedded-wallet/')) {
      return route.fulfill({ path: new URL(pathname.replace('/portal/assets/', 'portal/'), PUBLIC).pathname, contentType: 'text/javascript' });
    }
    return pathname.startsWith('/public/') ? route.fulfill({ path: new URL(pathname.slice('/public/'.length), PUBLIC).pathname, contentType: 'text/javascript' }) : route.abort();
  });
  const wallet = { base: `${ORIGIN}/public/`, profile: transport(ORIGIN), at: now };
  const load = async (page, phrase) => { await page.goto(`${ORIGIN}/`); return page.evaluate(openWallet, { ...wallet, phrase }); };

  for (const way of ['page load', 'second tab']) {
    const first = await context.newPage(), { address, phrase } = await load(first);
    const fx = await makeStagedFixture({ buyerAddress: address }), { view, start: { intent, listing } } = fx.input;
    const start = { intent, listing, delegation: null, wallet: {}, resume: { kind: 'begin', message: fx.proofMessage, scope: fx.scope, needsProof: true } };
    const lane = JSON.stringify(['msg', view.id, 'delegation', createHash('sha256').update(fx.proofMessage).digest('hex')]);
    const run = (page, record, request) => page.evaluate(begin, { view, start, record: record.padEnd(22, '0'), request });
    const LOST = { field: 'wallet', unknown: true, notKept: false }, SENT = ['signed', 'dispatch-started', 'dispatch-unknown'];
    let next, signature;
    if (way === 'page load') {
      assert.deepEqual(await run(first, 'one', 'lost'), LOST);
      const before = await first.evaluate(seen, lane);
      assert.deepEqual([before.signed, before.sent.length, before.kinds], [1, 1, SENT]);
      [signature] = before.sent;
      next = first;
      await load(next, phrase);
      assert.equal(await run(next, 'two', 'taken'), 'taken');
    } else {
      const older = run(first, 'one', 'held');
      await first.waitForFunction(() => globalThis.kept.release !== null);
      [signature] = await first.evaluate(() => globalThis.kept.sent);
      next = await context.newPage();
      await load(next, phrase);
      const newer = run(next, 'two', 'taken');
      // The wallet's Web Lock keeps the second tab waiting while the first tab's request is open.
      await next.waitForFunction(async () => (await navigator.locks.query()).pending.length === 1);
      assert.deepEqual(await next.evaluate(() => globalThis.kept.sent), []);
      await first.evaluate(() => globalThis.kept.release());
      assert.deepEqual(await older, LOST);
      assert.equal(await newer, 'taken');
      assert.equal(await first.evaluate(() => globalThis.kept.signed), 1);
    }
    const done = [...SENT, 'dispatch-started', 'dispatch-acknowledged'];
    assert.deepEqual(await next.evaluate(seen, lane), { signed: 0, sent: [signature], kinds: done }, way);
    // Once it was answered, no later Start sends it, also after another page load.
    await load(next, phrase);
    assert.deepEqual(await run(next, 'three', 'taken'), { field: 'step', unknown: false, notKept: true });
    assert.deepEqual(await next.evaluate(seen, lane), { signed: 0, sent: [], kinds: done }, way);
    await Promise.all(context.pages().map((page) => page.close()));
  }
});
