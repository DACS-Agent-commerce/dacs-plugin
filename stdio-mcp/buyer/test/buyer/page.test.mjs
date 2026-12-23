import test from 'node:test';
import assert from 'node:assert/strict';
import { answer } from './pty-child.test.mjs';
import { PAGE, runRole, SEAM } from '../helpers/server-runs.mjs';
import { createBuyer } from '../../src/engine.mjs';
import { fixtureOffer } from '../helpers/fixture-seller.mjs';
import { createOfflineWallet } from '../helpers/simulated-wallet.mjs';
import { approvalCard, createPageApproval } from '../../src/page.mjs';

async function local(t, drift) {
  const now = () => 1_800_000_000_000, offer = fixtureOffer(now()), wallet = createOfflineWallet();
  const buyer = createBuyer({ seller: { quote: () => offer }, wallet, now });
  const page = createPageApproval({ now }), links = [];
  t.after(() => page.close());
  const buy = () => buyer.buy({listingId: offer.listingId, version: 1, seller: offer.seller}, async (step, view) => {
    const hold = await page.prepare({ card: approvalCard(step, view), expiresAt: view.expiresAt });
    hold.activate();
    links.push(hold.url);
    const response = await fetch(hold.url), html = await response.text();
    assert.equal(response.headers.get('referrer-policy'), 'same-origin');
    for (const text of ['fixture-report', 'Fee ceiling', '0.3 DEM', 'Cap left', 'testnet', 'exact request &lt;script&gt;'])
      assert.ok(html.includes(text), text);
    for (const line of step === 1 ? ['seller session delegation', 'identity presentation', 'Agreement signature', 'Agreement anchor'] : ['Anchor tx'])
      assert.ok(html.includes(line), line);
    assert.equal(wallet.calls.length, step - 1);
    if (drift && step === 2) offer.price.amount = '2';
    assert.equal(await answer(hold.url), 200);
    assert.notEqual(await answer(hold.url), 200);
    return hold.decision;
  }, 'exact request <script>');
  if (drift) await assert.rejects(buy(), /quote_changed/);
  else assert.equal((await buy()).status, 'simulated_complete');
  assert.equal(wallet.calls.length, drift ? 1 : 2);
  assert.equal(new Set(links).size, 2);
}
test('actual loopback Start then Pay cards: zero wallet calls before Start, four writes listed, single-use codes', t => local(t, false));
test('terms changed during real Pay page require a new approval with no wallet call', t => local(t, true));
test('MCP default uses actual local page, with no elicitation or approval secret in tool results', async t => {
  const { bought, known, replies, events, elicited, effects } = await runRole(t, 'flow');
  assert.deepEqual([bought.answer, replies, events], [SEAM, [200], PAGE]);
  assert.doesNotMatch(JSON.stringify([bought, known]), /\/a\/|bearer/i);
  // The client would have accepted every question asked in the chat.
  assert.deepEqual([elicited, effects], [0, 0]);
});
