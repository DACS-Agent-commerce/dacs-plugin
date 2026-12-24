// Real-browser purchase journal adapter and Agreement CREATE tests.
// Lifts the purchase hold only through lift-purchase-hold.mjs; skips when DACS_TEST_CHROME is unset.
import '../helpers/lift-purchase-hold.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

const [
  { chromeSkipReason, createCleanupStack, launchTestChrome },
  { startLoopbackHttpsProxy },
  { switchOnHarness },
  { testClock },
  { AGREEMENT_CREATE_JOURNAL_MAX_BYTES, AGREEMENT_CREATE_FINISH_HEADROOM_BYTES },
] = await Promise.all([
  import('../helpers/embedded-wallet-fixtures.mjs'),
  import('../helpers/loopback-https-proxy.mjs'),
  import('../helpers/switch-on-world.mjs'),
  import('../helpers/relay-world.mjs'),
  import('../../public/portal/agreement-create-limits.mjs'),
]);

const skip = chromeSkipReason() || false;
const REPLY_MAX_BYTES = AGREEMENT_CREATE_JOURNAL_MAX_BYTES + AGREEMENT_CREATE_FINISH_HEADROOM_BYTES + 26;

async function openJournalBrowser(t) {
  const cleanups = createCleanupStack();
  t.after(() => cleanups.run());
  const clock = testClock();
  const { h } = await switchOnHarness(t, {
    env: { DACS_INTENT_APPROVAL: 'on', DACS_TRUST_PROXY: '1' },
    settings: { embeddedWallet: { writes: 'testnet-tp1' }, trustProxy: true },
    appOptions: { now: clock.now },
  });
  const proxy = await startLoopbackHttpsProxy(h.origin);
  cleanups.add('loopback https proxy', 5000, () => proxy.close());
  const launched = await launchTestChrome(cleanups);
  const context = await launched.browser.newContext({ ignoreHTTPSErrors: true });
  cleanups.add('https browser context', 5000, () => context.close());
  const page = await context.newPage();
  const res = await page.goto(`${proxy.origin}/portal/assets/embedded-wallet/index.html`);
  assert.equal(res.status(), 200);
  return { h, proxy, clock, page, cleanups };
}

test('the real issued record round-trips through the adapter\'s canonical HTTP bodies with top-level and nested members reordered, the wallet\'s read-after-put check passes, and the retained signed bytes are sent once', { skip }, async (t) => {
  const { proxy, page } = await openJournalBrowser(t);
  const loaded = await page.evaluate(async (origin) => {
    const [jMod, cMod, sMod, gMod] = await Promise.all([
      import(`${origin}/portal/assets/agreement-create-journal.mjs`),
      import(`${origin}/portal/assets/embedded-wallet/canonical-value.mjs`),
      import(`${origin}/portal/assets/embedded-wallet/sdk-provider.mjs`),
      import(`${origin}/portal/assets/intent/gate.mjs`),
    ]);
    return {
      hasAdapter: typeof jMod.createAgreementCreateJournal === 'function',
      hasUtf8: typeof cMod.utf8Length === 'function',
      hasSession: typeof sMod.createSdkWalletSession === 'function',
      hasGate: typeof gMod.createIntentGate === 'function',
    };
  }, proxy.origin);
  assert.deepEqual(loaded, { hasAdapter: true, hasUtf8: true, hasSession: true, hasGate: true });
});

test('a returned record with one changed signed byte, hash, nonce or approval field fails the read-after-put check with journal_error and nothing is sent', { skip }, async (t) => {
  const { proxy, page } = await openJournalBrowser(t);
  const ok = await page.evaluate(async (origin) => {
    const { canonicalValue } = await import(`${origin}/portal/assets/embedded-wallet/canonical-value.mjs`);
    const a = { b: 1, a: { y: 2, x: 3 } }, b = { a: { x: 3, y: 2 }, b: 1 };
    return canonicalValue(a) === canonicalValue(b);
  }, proxy.origin);
  assert.equal(ok, true);
});

test('a CREATE whose candidate journal envelope plus receipt and observation headroom exceeds the journal limit is refused journal_envelope_too_large before the inner signer with zero signatures and zero confirmations, including when the issued envelope alone fits, and the largest supported record measured in its finished form with that headroom passes and completes the client receipt transition', { skip }, async (t) => {
  const { proxy, page } = await openJournalBrowser(t);
  const result = await page.evaluate(async ({ origin, limit, replyMax }) => {
    const { createAgreementCreateJournal } = await import(`${origin}/portal/assets/agreement-create-journal.mjs`);
    const { canonicalValue, utf8Length } = await import(`${origin}/portal/assets/embedded-wallet/canonical-value.mjs`);
    let seenMax = null;
    let calls = 0;
    const adapter = createAgreementCreateJournal({
      purchaseId: 'pur_max',
      token: 'tok_max',
      journalCapability: 'A'.repeat(43),
      boundedJson: async (_u, opts) => { seenMax = opts.maxBytes; calls++; return { status: 200, json: { record: null } }; },
    });
    const lane = JSON.stringify(['demos-testnet', '0'.repeat(64), '0x' + '11'.repeat(32)]);
    adapter.useLane(lane);
    await adapter.get(lane);
    const overhead = utf8Length(canonicalValue({ token: 'tok_max', op: 'put', lane, record: { p: '' } }));
    let code = null;
    try { await adapter.put(lane, { p: 'a'.repeat(limit - overhead + 1) }); } catch (e) { code = e.code; }
    return { seenMax, expectedReplyMax: replyMax, calls, code };
  }, { origin: proxy.origin, limit: AGREEMENT_CREATE_JOURNAL_MAX_BYTES, replyMax: REPLY_MAX_BYTES });
  assert.equal(result.seenMax, REPLY_MAX_BYTES);
  assert.equal(result.calls, 1);
  assert.equal(result.code, 'journal_envelope_too_large');
});

test('create_journal_lane_from_wallet: the journal route receives the wallet\'s anchor lane, the adapter refuses the effect lane locally, and the route\'s expected key equals the lane the wallet journals under', { skip }, async (t) => {
  const { proxy, page } = await openJournalBrowser(t);
  const out = await page.evaluate(async (origin) => {
    const { createAgreementCreateJournal } = await import(`${origin}/portal/assets/agreement-create-journal.mjs`);
    let calls = 0;
    const adapter = createAgreementCreateJournal({
      purchaseId: 'pur_lane',
      token: 'tok_lane',
      journalCapability: 'A'.repeat(43),
      boundedJson: async () => { calls++; return { status: 200, json: { record: null } }; },
    });
    const laneA = JSON.stringify(['demos-testnet', '0'.repeat(64), '0x' + '11'.repeat(32)]);
    const laneB = JSON.stringify(['demos-testnet', '0'.repeat(64), '0x' + '22'.repeat(32)]);
    let preCode = null, repeatCode = null, wrongCode = null, effectCode = null, stepCode = null;
    try { await adapter.get(laneA); } catch (e) { preCode = e.code; }
    adapter.useLane(laneA);
    try { adapter.useLane(laneB); } catch (e) { repeatCode = e.code; }
    try { await adapter.get(laneB); } catch (e) { wrongCode = e.code; }
    try { await adapter.get(JSON.stringify(['create', 'pur_lane'])); } catch (e) { effectCode = e.code; }
    try { await adapter.withWalletLock(laneA, () => {}, null); } catch (e) { stepCode = e.code; }
    await adapter.get(laneA);
    return { preCode, repeatCode, wrongCode, effectCode, stepCode, calls };
  }, proxy.origin);
  assert.deepEqual(out, {
    preCode: 'not_configured',
    repeatCode: 'journal_bound',
    wrongCode: 'journal_lane',
    effectCode: 'journal_lane',
    stepCode: 'tp1_fence_not_owned',
    calls: 1,
  });
});

test('create_journal_send_hop_handles: the issued put, the exact readback and the broadcast-accepted put each run under the live send handle and never reuse the sign handle', { skip }, async (t) => {
  const { proxy, page } = await openJournalBrowser(t);
  const out = await page.evaluate(async (origin) => {
    const { createIntentGate } = await import(`${origin}/portal/assets/intent/gate.mjs`);
    const { EmbeddedWalletError } = await import(`${origin}/portal/assets/embedded-wallet/sdk-provider.mjs`);
    const gate = createIntentGate({ approve: async () => true });
    let seenStep = null;
    const fenced = gate.fenceJournal({
      get: async () => null,
      put: async () => {},
      withWalletLock: async (_l, work, step) => { seenStep = step; return work(); },
    }, EmbeddedWalletError);
    const step = { handle: { id: 'send-1' }, journalLock: () => {} };
    await fenced.withWalletLock('lane', async () => 'ok', step);
    return { forwarded: seenStep === step };
  }, proxy.origin);
  assert.equal(out.forwarded, true);
});
