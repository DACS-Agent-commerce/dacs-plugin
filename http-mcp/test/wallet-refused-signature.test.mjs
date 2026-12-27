// A transaction that the wallet signed and then refused itself, and a permission without an answer: what the wallet's answer says about
// the signature, the hold and whether anything was sent. The key is used once at most.
import test from 'node:test';
import assert from 'node:assert/strict';
import { LOST_PERMISSION_MESSAGE } from '../public/portal/embedded-wallet/lease-records.mjs';
import { transactionWallet } from './helpers/tp1-transaction-wallet.mjs';

const CAPABILITY = 'a'.repeat(43), LEASE = 'c0ffee00'.repeat(4);
const HELD = 'The wallet stays held. Do not send this request again.';
const UNPROVEN = /nothing was signed|try again|start again/i;
const NAMES = { pay: 'payment', create: 'Agreement' };

async function linked(t, kind) {
  const w = await transactionWallet(t, kind);
  w.session.setRelayAccess(CAPABILITY);
  w.phase = phase => (w.atPhase?.(phase) ?? { binding: w.observe(), leaseId: LEASE });
  w.kinds = () => w.rows().map(row => row.kind);
  return w;
}
// The wallet stays held: the same request, a reload and another try use no key and send nothing.
async function staysHeld(w, keys) {
  for (const reload of [false, true]) {
    if (reload) { await w.reload(); w.session.setRelayAccess(CAPABILITY); }
    assert.equal((await w.send()).success, false);
  }
  assert.deepEqual([w.inputs.length, w.posts.length, w.events.includes('give-back')], [keys, 0, false]);
}

for (const kind of ['pay', 'create']) {
  test(`${kind}: a signed transaction that the wallet refuses is described as signed, not sent and held`, async t => {
    const w = await linked(t, kind);
    // The runtime hands back something else than what was signed and saved.
    w.afterSign = signed => { signed.content.timestamp += 1; };
    const answer = await w.send();
    assert.equal(answer.success, false);
    assert.equal(answer.error.code, 'payload_mismatch');
    assert.deepEqual([answer.data.state, answer.data.nonce, w.kinds()], ['withheld', undefined, ['signing-started', 'signed', 'signed-held']]);
    assert.equal(answer.error.message, `A signature was made for this ${NAMES[kind]}, but nothing was sent. ${HELD}`);
    assert.ok(answer.error.message.length <= 200);
    assert.doesNotMatch(answer.error.message, UNPROVEN);
    await staysHeld(w, 1);
  });

  test(`${kind}: a signature that was not saved is described as possible`, async t => {
    const w = await linked(t, kind);
    w.indexedDB.abortAt(rows => rows[0]?.kind === 'signed', new DOMException('unavailable', 'AbortError'));
    const answer = await w.send();
    assert.deepEqual([answer.success, answer.data.state, w.kinds()], [false, 'withheld', ['signing-started']]);
    assert.equal(answer.error.message, `The wallet may have made a signature for this ${NAMES[kind]}, but nothing was sent. ${HELD}`);
    assert.ok(answer.error.message.length <= 200);
    assert.doesNotMatch(answer.error.message, UNPROVEN);
    await staysHeld(w, 1);
  });

  test(`${kind}: a permission without an answer keeps the wallet held`, async t => {
    const w = await linked(t, kind);
    w.atPhase = phase => { if (phase === 'signature') throw new Error('TEST the answer is lost'); };
    const answer = await w.send();
    assert.deepEqual([answer.success, answer.data.lease, w.kinds()], [false, 'unknown', ['signing-started']]);
    assert.equal(answer.error.message, `The wallet cannot confirm the permission request. ${HELD}`);
    assert.ok(answer.error.message.length <= 200);
    assert.doesNotMatch(answer.error.message, UNPROVEN);
    await staysHeld(w, 0);
  });

  test(`${kind}: a saved key decision with no acknowledgement keeps the wallet held`, async t => {
    const w = await linked(t, kind);
    w.indexedDB.loseAnswerAt(rows => rows[0]?.state === 'key-called', new DOMException('unavailable', 'AbortError'));
    const answer = await w.send();
    assert.deepEqual([answer.success, answer.data.lease], [false, 'key-called']);
    assert.equal(answer.error.message, `The wallet may have signed. ${HELD}`);
    await staysHeld(w, 0);
  });

  test(`${kind}: a transaction that was sent keeps the answer of an unknown outcome`, async t => {
    const w = await linked(t, kind);
    w.lost = true;
    const answer = await w.send();
    assert.deepEqual([answer.error.code, answer.data.state], ['outcome_unknown', 'unknown']);
    assert.match(answer.error.message, /may have been sent as transaction/);
    assert.doesNotMatch(answer.error.message, /nothing was sent/i);
  });
}

test('a refusal before the key was called keeps its own sentence', async t => {
  const w = await linked(t, 'create');
  w.atPhase = phase => (phase === 'signature' ? Response.json({ error: 'relay_access_denied' }, { status: 403 }) : null);
  const answer = await w.send();
  assert.deepEqual([answer.data.lease, w.inputs], ['refused', []]);
  assert.match(answer.error.message, /^The server refused permission\. Nothing was signed or sent\./);
});

test('a lost permission directs the buyer to the other tab and keeps the wallet held', () => {
  assert.equal(LOST_PERMISSION_MESSAGE, `This page cannot find out whether permission was granted. Another open tab of this purchase may still know; look there first. ${HELD}`);
  assert.doesNotMatch(LOST_PERMISSION_MESSAGE, UNPROVEN);
});
