import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createPurchaseAutoAdvance } from '../src/portal/purchase-auto-advance.mjs';
import { autoAdvancePortalSource } from '../src/portal/auto-advance-assets.mjs';
import { applyIntentHooks } from '../src/portal/intent-hooks.mjs';

const directory = new URL('../public/portal/', import.meta.url);

test('the automatic entry brackets approval and keeps the wallet refresh on the request', () => {
  const page = readFileSync(new URL('portal.js', directory), 'utf8');
  const automatic = autoAdvancePortalSource(page);
  const hooked = applyIntentHooks(fileURLToPath(directory)).get('portal.js').body.toString();
  for (const source of [page, automatic, hooked]) {
    assert.match(source, /walletSign\(challenge.message, \{[^}]*approvalRefresh, submit: post/);
    assert.match(source, /walletSign\(message, \{[^}]*approvalRefresh \}/);
  }
  assert.match(automatic, /await purchaseAuto.claimApproval\(check\);\s+sameWallet\(\);\s+needAgreementTime\(view\);[^]*?await walletSign\(challenge.message,/);
});

test('the approval claim separates two passive reads and persists only from the claim onward', async () => {
  for (const phase of ['before', 'after', 'ready']) {
    const saved = new Map(), order = [];
    const storage = { getItem: key => saved.get(key) ?? null, setItem(key, value) { order.push('claim'); saved.set(key, value); } };
    const open = () => createPurchaseAutoAdvance({ storage });
    const page = open();
    let asked = 0, signed = 0, sent = 0;
    const run = async () => {
      await page.claimApproval(async () => {
        const when = page.asked('approval') ? 'after' : 'before';
        order.push(when);
        if (phase === when) throw new Error('This purchase is paused.');
        return true;
      });
      asked++;
      signed++;
      sent++;
    };
    if (phase === 'ready') await run();
    else await assert.rejects(run, phase === 'before' ? /paused/ : /paused.*held.*check/i);
    assert.deepEqual(order, phase === 'before' ? ['before'] : ['before', 'claim', 'after']);
    assert.equal(open().asked('approval'), phase !== 'before');
    if (phase !== 'before') await assert.rejects(run, /readback-only/);
    assert.deepEqual([asked, signed, sent], phase === 'ready' ? [1, 1, 1] : [0, 0, 0]);
  }
});

test('a missing answer and a page closed during either approval read stop at that read', async () => {
  for (const during of [1, 2]) {
    for (const close of [false, true]) {
      const auto = createPurchaseAutoAdvance({});
      let reads = 0;
      await assert.rejects(auto.claimApproval(async () => {
        if (++reads !== during) return true;
        if (close) { auto.destroy(); return true; }
      }), close ? /closed/ : /unknown/);
      assert.equal(auto.asked('approval'), during === 2);
      assert.equal(reads, during);
    }
  }
});

test('both entries check the noted payment inside the wallet lock and supply a transaction refresh', () => {
  const page = readFileSync(new URL('portal.js', directory), 'utf8');
  for (const source of [page, autoAdvancePortalSource(page)]) {
    const send = source.slice(source.indexOf('  const refresh = async () => {'), source.indexOf('    const res = await checked.request(request);'));
    assert.equal(send.includes('await effect.approvalRefresh()'), true);
    assert.ok(send.startsWith('  const refresh = async () => {'));
    assert.ok(source.includes('paymentNotes.once(id, nonce, send, check, evidence, refresh)'));
    assert.equal(source.includes("purpose: 'payment', approvalRefresh"), true);
  }
});
