// The cancel after a restart of a payment that stopped before signing, while the purchase carries its own pause. The pause is no
// reason to refuse this one cancel, and neither is the general one. The proof is the same as without a pause, the pause stays saved,
// and a signature and the cancel exclude each other in both orders. Every case runs over a copy of the store of one such payment.
import './helpers/lift-purchase-hold.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';

const { transaction } = await import('../src/store/database.mjs');
const { saveConfirmedPaymentCopy } = await import('../src/wallet/confirmed-payment-copy.mjs');
const { createRelayAccess } = await import('../src/wallet/relay-access.mjs');
const { admissionOver, MINUTE, recordOf } = await import('./helpers/payment-close-world.mjs');
const { HASH, pause, recoveredPayment } = await import('./helpers/recovered-payment-world.mjs');

const LEASE = 'ab'.repeat(16);
const pausesOf = ({ db }) => db.prepare('SELECT operation_id FROM stop_suspensions ORDER BY operation_id').all().map((row) => row.operation_id);

// The transaction of the payment as the relay keeps it with the confirmation.
function signedCopy({ w }) {
  const { content } = w.payload, tx = { content, signature: { type: 'ed25519', data: '0x' + 'cd'.repeat(64) }, hash: sha256Hex(JSON.stringify(content)), status: '', blockNumber: null };
  return { transaction: tx, hash: tx.hash, canonicalHash: sha256Hex(canonicalize(tx)) };
}
const keepCopy = (p, copy) => transaction(copy.db, () => saveConfirmedPaymentCopy({ db: copy.db, operationId: p.id, capabilityHash: copy.grant(p.id).capability_hash, wallet: p.address, now: p.clock.now, ...signedCopy(p) }));

// The sign click of the payment's wallet at a server on this store that does not hold the purchase: the request, then its lease.
function signClick({ w, address, transfer, clock }, copy) {
  const { buyer, relay } = w, admission = admissionOver(copy.db, { accounts: copy.accounts, now: clock.now });
  const access = createRelayAccess({ db: copy.db, now: clock.now }).admit({ presented: relay.capability, wallet: address, phase: 'bind' });
  return { request() {
    const body = { phase: 'signature', address, binding: {}, transfer }, identity = 'ed25519:' + address, timestamp = String(clock.now());
    admission.admitBinding({ access, body, rawBody: JSON.stringify(body), headers: { identity, timestamp, signature: buyer.signHex(sha256Hex(identity + ':' + timestamp)) } });
  }, lease: () => admission.recordLease({ access, leaseId: LEASE }) };
}

test('the cancel of a payment that stopped before signing, while the purchase carries its own pause', async (t) => {
  const p = await recoveredPayment(t), { id, native, nonce, clock, claim, claimsKey } = p, kept = `devnet/native-transfer/${HASH}`;
  // A saved pause admits no new sign request, so `before` lets one in ahead of it.
  const paused = (before) => { const copy = p.open(); before?.(copy); pause(copy, id); return { copy, held: new Map([[id, 'recovery_readback_only']]) }; };
  const lose = async () => { throw new Error('TEST unreadable'); };
  const CASES = {
    'a signature was released': { change: (copy) => copy.run("UPDATE signed_relay_grants SET lease_hash=? WHERE kind='pay'", HASH) },
    'a signed transaction is in the wallet journal': { inputs: { entries: [[kept, native('prepared')]] }, says: /holds a signed transaction/ },
    'a claim is in the wallet journal': { inputs: { entries: [[claimsKey, claim(clock.now() + MINUTE)]] }, says: /holds a claim on this payment/ },
    'the signed copy is saved with its confirmation': { change(copy) {
      keepCopy(p, copy);
      copy.run("UPDATE signed_relay_grants SET confirmed_hash=?, confirmed_canonical_hash=? WHERE kind='pay'", signedCopy(p).hash, signedCopy(p).canonicalHash);
    } },
    'the signed copy alone is saved': { change: (copy) => keepCopy(p, copy) },
    'the chain gives no account number': { inputs: { payerNonce: lose }, says: /could not be read/ },
    'the answer of the chain holds no account number': { inputs: { payerNonce: async () => undefined }, says: /is not the one saved/ },
    'the account number was used': { inputs: { payerNonce: async () => nonce }, says: /has sent a transaction since/ },
    'the wallet journal cannot be read': { inputs: { entries: lose }, says: /journal is unreadable/ },
  };
  for (const [name, { change, inputs, says = /this purchase was not cancelled/ }] of Object.entries(CASES)) await t.test(`it refuses and changes nothing when ${name}`, async () => {
    const { copy, held } = paused();
    change?.(copy);
    const before = recordOf(copy.db);
    await assert.rejects(p.cancel(copy, { held, ...inputs }), (error) => { assert.equal(error.code, 'recovery_held', String(error.stack)); assert.match(error.message, says); return true; });
    assert.equal(recordOf(copy.db), before, 'nothing changed');
    assert.deepEqual([held.has(id), pausesOf(copy)], [true, [id]]);
  });

  // The general pause alone, without the purchase's own one: the proof decides.
  for (const [name, entries, cancelled] of [['the proof is complete', [], true], ['a claim is in the wallet journal', [[claimsKey, claim(clock.now() + MINUTE)]], false]]) {
    await t.test(`beside the general pause alone it ${cancelled ? 'cancels' : 'refuses'} when ${name}`, async () => {
      const copy = p.open(), held = new Map([[id, 'recovery_readback_only']]);
      pause(copy, '*');
      const before = recordOf(copy.db);
      if (cancelled) assert.equal((await p.cancel(copy, { held, entries })).cancelled, true);
      else {
        await assert.rejects(p.cancel(copy, { held, entries }), { code: 'recovery_held', message: /holds a claim on this payment/ });
        assert.equal(recordOf(copy.db), before, 'nothing changed');
      }
      assert.deepEqual([copy.status(id), held.has(id), pausesOf(copy)], [cancelled ? 'cancelled' : 'payment_handoff', !cancelled, ['*']]);
    });
  }

  await t.test('a stop that comes while the chain is asked refuses with the grant still open', async () => {
    const { copy, held } = paused(), before = recordOf(copy.db);
    let on = false;
    await assert.rejects(p.cancel(copy, { held, stopped: () => on, payerNonce: async () => { on = true; return nonce - 1; } }), { code: 'writes_stopped' });
    assert.equal(recordOf(copy.db), before);
    assert.ok(copy.grant(id).expires_at > 0);
    assert.deepEqual([held.has(id), pausesOf(copy)], [true, [id]]);
  });

  await t.test('a stop that comes after the close leaves the payment closed, held and paused, and the next cancel finishes', async () => {
    const { copy, held } = paused();
    let on = false;
    const closePayment = () => (input) => { const answer = copy.closePayment(input); on = input.step === 'close'; return answer; };
    await assert.rejects(p.cancel(copy, { held, stopped: () => on, closePayment }), { code: 'writes_stopped' });
    assert.deepEqual([copy.grant(id).expires_at, copy.status(id), held.has(id), pausesOf(copy)], [0, 'payment_handoff', true, [id]]);
    assert.throws(() => signClick(p, copy));
    assert.equal((await p.cancel(copy, { held })).cancelled, true);
    assert.deepEqual([copy.status(id), held.has(id), pausesOf(copy)], ['cancelled', false, [id]]);
  });

  await t.test('a sign click that is answered while the cancel asks the chain: the payment is signed and the cancel refuses', async () => {
    let click;
    const { copy, held } = paused((copy) => { click = signClick(p, copy); click.request(); });
    await assert.rejects(p.cancel(copy, { held, payerNonce: async () => { click.lease(); return nonce - 1; } }), { code: 'recovery_held' });
    const { lease_hash: lease, expires_at: expires } = copy.grant(id);
    assert.deepEqual([lease, expires > 0, copy.status(id), held.has(id)], [sha256Hex(LEASE), true, 'payment_handoff', true]);
  });

  for (const asked of [false, true]) await t.test(`a sign click ${asked ? 'whose request was admitted before the cancel' : 'that comes after the close'}: the wallet gets no signature and the cancel is done`, async () => {
    let click, refusals = 0;
    const { copy, held } = paused((copy) => { click = signClick(p, copy); if (asked) click.request(); });
    const refused = () => { if (!asked) assert.throws(() => click.request(), { code: 'relay_access_denied' }); assert.throws(() => click.lease(), { code: 'relay_access_denied' }); refusals += 1; };
    const closePayment = () => (input) => { const answer = copy.closePayment(input); if (input.step === 'close') refused(); return answer; };
    assert.equal((await p.cancel(copy, { held, closePayment })).cancelled, true);
    refused();
    assert.equal(refusals, 2);
    assert.deepEqual([copy.grant(id).lease_hash, copy.grant(id).expires_at, copy.status(id)], [null, 0, 'cancelled']);
  });
});
