// Two buyers side by side from the seller's commitment to the reported payment: the approval, the payment handoff and what
// follows them, through the real portal routes over a scripted seller and node (helpers/seller-composition-world.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';
import { sellerComposition } from './helpers/seller-composition-world.mjs';

const { act, databaseRows, exposesKeyOf, said } = await import('./helpers/two-tenants.mjs');

const UNKNOWN = 'pur_AAAAAAAAAAAAAAAA', HASH = 'ab'.repeat(32);
// Every purchase action of the portal that this world mounts.
const ACTIONS = ['view', 'challenge', 'approve', 'handoff', 'withdraw-approval', 'report', 'native-payment/lane', 'agreement/identity', 'agreement/plan', 'agreement/sign', 'completion/request', 'completion/countersign', 'protocol/recheck', 'wallet-check'];

/** Two buyers, each with one purchase the seller has committed to. */
async function committedPair(t) {
  const world = await sellerComposition(t), a = await world.buyer(), b = await world.buyer(), mine = await world.order(a), yours = await world.order(b);
  await world.committed(mine);
  await world.committed(yours);
  world.forget();
  const ask = async (order, token, action, given = {}) => said(await act(world.h, order.id, action, { token, address: b.wallet.address, ...given }));
  /** Runs `work` and asserts that no row, seller request or service call came from it. */
  const quiet = async (label, work) => {
    const rows = databaseRows(world.db);
    world.forget();
    const answer = await work();
    assert.equal(databaseRows(world.db), rows, `${label}: a row changed`);
    assert.deepEqual(world.effects().sent, [], `${label}: a seller request`);
    assert.deepEqual(world.effects().forbidden, [], label);
    return answer;
  };
  /** The other buyer's token on the first purchase answers as an unknown purchase, for every action. */
  const foreign = async (state) => {
    for (const action of ACTIONS) {
      const answer = await quiet(`${state} ${action}`, () => ask(mine, yours.args.token, action));
      assert.deepEqual([answer.status, answer.body.error], [404, 'not_found'], `${state} ${action}`);
      assert.deepEqual(world.effects().entered, [], `${state} ${action}: no service call`);
      assert.deepEqual(await quiet(action, () => ask({ id: UNKNOWN }, yours.args.token, action)), answer, `${state} ${action}: an unknown purchase`);
      assert.deepEqual(await quiet(action, () => ask(mine, undefined, action)), answer, `${state} ${action}: no token`);
    }
  };
  return { world, a, b, mine, yours, ask, quiet, foreign };
}
const signed = (wallet, { challengeId, message }) => ({ challengeId, signature: wallet.signHex(message) });

test('an approval and its payment handoff belong to one buyer in every state of the purchase', async (t) => {
  const { world, a, b, mine, yours, ask, quiet, foreign } = await committedPair(t);
  const { row } = world, consumed = (id) => world.db.prepare('SELECT consumed_at FROM challenges WHERE id = ?').get(id).consumed_at;
  assert.deepEqual([row(mine).status, row(yours).status], ['awaiting_approval', 'awaiting_approval']);

  await foreign('awaiting approval');
  for (const address of [b.wallet.address, `0x${'ee'.repeat(32)}`]) {
    const answer = await quiet('another wallet', () => ask(mine, mine.args.token, 'challenge', { address }));
    assert.deepEqual([answer.status, answer.body.error], [409, 'wrong_wallet'], 'the approval link takes the purchase\'s wallet only');
  }

  const own = await ask(mine, mine.args.token, 'challenge', { address: a.wallet.address }), other = await ask(yours, yours.args.token, 'challenge');
  assert.deepEqual([own.status, other.status], [200, 200], JSON.stringify([own.body, other.body]));
  const unknown = await quiet('an unknown challenge', () => ask(yours, yours.args.token, 'approve', { challengeId: 'chl_unknown', signature: b.wallet.signHex(own.body.message) }));
  assert.deepEqual([unknown.status, unknown.body.error], [400, 'unknown_challenge']);
  for (const wallet of [a.wallet, b.wallet]) {
    assert.deepEqual(await quiet('the first buyer\'s challenge on the second purchase', () => ask(yours, yours.args.token, 'approve', signed(wallet, own.body))), unknown);
  }
  assert.deepEqual(await quiet('the second buyer\'s challenge on the first purchase', () => ask(mine, mine.args.token, 'approve', signed(b.wallet, other.body))), unknown);
  const bad = await quiet('the other wallet\'s signature', () => ask(mine, mine.args.token, 'approve', signed(b.wallet, own.body)));
  assert.deepEqual([bad.status, bad.body.error, consumed(own.body.challengeId)], [400, 'bad_signature', null]);

  const approved = await ask(mine, mine.args.token, 'approve', signed(a.wallet, own.body));
  assert.deepEqual([approved.status, approved.body.status, approved.body.terms.buyer.wallet], [200, 'payment_handoff', a.wallet.address]);
  assert.ok(approved.body.payload, 'the owner gets the payment');
  assert.equal(row(yours).status, 'awaiting_approval', 'the other purchase is not approved with it');
  await foreign('payment handoff');
  assert.equal((await ask(mine, mine.args.token, 'handoff')).status, 200);

  const reported = await ask(mine, mine.args.token, 'report', { txHash: HASH });
  assert.deepEqual([reported.status, reported.body.status], [200, 'broadcast_reported'], JSON.stringify(reported.body));
  await foreign('reported payment');
  assert.equal(row(yours).status, 'awaiting_approval');

  // The second buyer's own purchase goes the same way with its own parts.
  const second = await ask(yours, yours.args.token, 'approve', signed(b.wallet, other.body));
  assert.deepEqual([second.status, second.body.status, second.body.terms.buyer.wallet], [200, 'payment_handoff', b.wallet.address]);
  assert.notDeepEqual(second.body.payload, approved.body.payload);
  const text = JSON.stringify(second.body);
  assert.ok(!text.includes(mine.id) && !text.includes(a.wallet.address));
});

test('no answer, log line or saved row of an approved purchase carries the seller\'s key or its session key', async (t) => {
  const { world, a, mine, ask } = await committedPair(t), texts = [];
  const take = async (action, given) => { const answer = await ask(mine, mine.args.token, action, given); assert.equal(answer.status, 200, `${action}: ${JSON.stringify(answer.body)}`); texts.push(JSON.stringify(answer.body)); return answer.body; };
  await take('approve', signed(a.wallet, await take('challenge', { address: a.wallet.address })));
  await take('handoff');
  await take('report', { txHash: HASH });
  await take('protocol/recheck');
  assert.equal((await take('view')).id, mine.id);
  const { sessionPublicKey } = world.row(mine).state.protocol.sessionDelegation.payload;
  assert.match(sessionPublicKey, /^[0-9a-f]{64}$/, 'the saved delegation names the session key');
  const keys = [world.seller.claim.replace('did:demos:agent:', ''), sessionPublicKey], rows = [];
  for (const { name } of world.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()) {
    for (const saved of world.db.prepare(`SELECT * FROM "${name}"`).all()) for (const value of Object.values(saved)) rows.push(value instanceof Uint8Array ? Buffer.from(value).toString('utf8') : String(value));
  }
  assert.ok(rows.some((text) => text.includes(sessionPublicKey)), 'the rows hold the public session key');
  assert.equal(exposesKeyOf([...texts, ...rows, ...world.h.logs], keys), null);
});
