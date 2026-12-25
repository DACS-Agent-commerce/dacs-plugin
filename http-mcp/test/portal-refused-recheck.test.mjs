// After the seller refuses a “Re-check DACS steps” click, the purchase page draws the saved purchase again, so that the next click names
// the suspension saved with it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { portalHarness } from './helpers/portal-auto-harness.mjs';

const RECHECK = 'Re-check DACS steps';
const PROFILE = { profile: 'testnet-tp1', evidenceMode: 'testnet-tp1-pinned', network: 'TEST', chainIdentity: 'b'.repeat(64), methods: ['sendTransaction'] };
const DOMAIN = { mode: 'public-chain-read', network: 'TEST', chainIdentity: 'b'.repeat(64) };
const evidence = { protocol: { stage: 'agreement-anchored', nativePayment: {} }, next: 'TEST-next' };

for (const page of ['plain', 'hooked', 'auto-advance']) {
  test(`${page} page: a re-check click that the seller refuses draws the saved purchase, and the next click names its suspension`, async () => {
    const saved = { status: 'payment_uncertain', evidence, writesSuspended: true, sellerSuspension: { id: 'TEST-1' } };
    let refusals = 1;
    const h = portalHarness(saved, async (path, body, enrich) => {
      if (!path.endsWith('recheck') || refusals-- < 1) return { ok: true, data: enrich({ ...saved, writesSuspended: false, sellerSuspension: null }) };
      Object.assign(saved, { sellerSuspension: { id: 'TEST-2' } });
      return { ok: false, status: 409, data: { error: 'seller_refused', message: 'TEST the seller did not accept this request' } };
    }, { page, auto: page === 'auto-advance', pageSdk: true, domain: DOMAIN, profile: PROFILE });
    const click = () => h.document.getElementById('flow').querySelectorAll('button').find(({ text }) => text === RECHECK).fire('click');
    const clicks = () => h.requests.filter(({ path }) => path.endsWith('/protocol/recheck')).map(({ body }) => ({ ...body }));
    const reads = () => h.requests.filter(({ path }) => path.endsWith('/view')).length;
    await h.start();
    assert.equal(reads(), 1);
    await click();
    assert.deepEqual(clicks(), [{ token: 'TEST', resume: true, resumeSuspensionId: 'TEST-1' }]);
    assert.equal(reads(), 2, 'the saved purchase is read once');
    assert.match(h.document.getElementById('log').text, /TEST the seller did not accept this request/);
    await click();
    assert.deepEqual(clicks()[1], { token: 'TEST', resume: true, resumeSuspensionId: 'TEST-2' });
    assert.equal(h.wallet.length, 0);
    h.destroy();
  });
}
