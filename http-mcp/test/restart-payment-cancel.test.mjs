// The cancel after a restart of a payment that stopped before signing. It closes the payment's one signed grant for good in a
// transaction of its own, then checks the close again in the transaction that frees the wallet. Real server processes end by
// SIGKILL before and after the client's claim on the payment, between the lease and its answer, and between the close and the
// free. A table then sets each sign that keeps the wallet held, alone, over copies of one such payment.
import './helpers/lift-purchase-hold.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { nativeWalletLaneKey } from '@kynesyslabs/dacs-client/wallet/effect-history';

const { createRestartCancel } = await import('../src/sdk/restart-readback.mjs');
const { declinedPaymentWorld } = await import('./helpers/declined-payment-world.mjs');
const { toolRaw } = await import('./helpers/flows.mjs');
const { copies, MINUTE, recordOf, stoppedPayment } = await import('./helpers/payment-close-world.mjs');
const { buyerRequests, lane } = await import('./helpers/signed-relay-world.mjs');
const { recoveryRow } = await import('./helpers/switch-on-world.mjs');
const { FREED, unresolved } = await import('./helpers/ungranted-handout.mjs');

const child = (file) => fileURLToPath(new URL(`./helpers/${file}`, import.meta.url));
const HASH = 'e5'.repeat(32), LIMIT = { timeout: 180_000 };
// The payment's grant, and whether its relay capability is still there.
const grantOf = ({ h }, { id }) => ({ ...h.app.db.prepare(`SELECT lane_stage AS stage, expires_at AS expires, lease_hash AS lease,
  EXISTS (SELECT 1 FROM relay_capabilities c WHERE c.capability_hash = g.capability_hash) AS capability FROM signed_relay_grants g WHERE operation_id=? AND kind='pay'`).get(id) });
const CLOSED = { stage: 'signed', expires: 0, lease: null, capability: 0 };
const typesOf = ({ h }, { id }) => h.app.services.ops.history(id).map(({ type }) => type);

// Another server process on the app's files. `line()` is its next line of output, and `ended` how it ended.
function serverProcess(t, script, input) {
  const process_ = spawn(process.execPath, [script, JSON.stringify(input)], { stdio: ['pipe', 'pipe', 'inherit'] });
  const ended = new Promise((resolve, reject) => { process_.on('error', reject); process_.on('close', (code, signal) => resolve(signal ?? code)); });
  t.after(async () => { process_.kill('SIGKILL'); await ended; });
  const lines = createInterface({ input: process_.stdout })[Symbol.asyncIterator]();
  return { ended, line: async () => (await lines.next()).value };
}

// The wallet asks for its lease over that process, which ends itself at `stop`. Its clock runs a minute behind.
async function signatureInChild(t, w, order, stop) {
  const { h, journalPath, buyer } = w, { wallet } = buyer.user, { publicOrigin } = h.config, behindMs = MINUTE;
  const relay = serverProcess(t, child('relay-kill-child.mjs'), { path: h.app.db.location(), journalPath, accountId: buyer.accountId, publicOrigin, stop, behindMs });
  const origin = await relay.line();
  assert.match(origin ?? '', /^http:/, 'the other server serves the relay');
  const steps = lane({ wallet, ...buyerRequests({ wallet: () => wallet, clock: { now: () => Date.now() - behindMs }, origin: () => origin, publicOrigin }) }, order.relay);
  const bound = await steps.bind();
  assert.equal(bound.status, 200, JSON.stringify(bound.body));
  await assert.rejects(steps.signature(bound.body.binding, order.transfer), 'the wallet gets no answer');
  assert.deepEqual([await relay.line(), await relay.ended], [stop, 'SIGKILL']);
}

async function heldCancel(w, { id }) {
  const answer = await toolRaw(w.h, w.buyer.user, 'cancel_wallet_handoff', { operationId: id });
  assert.equal(answer.isError, true, JSON.stringify(answer.content));
  return JSON.parse(answer.content[0].text);
}

// What a freed payment leaves: a closed grant, one check of it before the one cancellation, and a wallet that buys again.
async function assertFreed(w, order, before) {
  assert.deepEqual(grantOf(w, order), CLOSED);
  assert.deepEqual(typesOf(w, order).slice(-2), ['payment_close_checked', 'cancelled']);
  assert.equal(typesOf(w, order).filter((type) => type === 'cancelled').length, 1);
  assert.equal(recoveryRow(w.h, order.id).state, 'terminal');
  assert.deepEqual(w.seen(), before, 'no payment dialog, no signature and nothing at the node');
  const { status, body } = await order.steps.bind();
  assert.deepEqual([status, body.error], [403, 'relay_access_denied']);
  assert.notEqual((await w.prepare(`after-${order.id}`)).operation.id, order.id);
}

test('a server process killed once a request for a signature is saved, before any claim or lease: after the restart one cancel closes the payment and frees the wallet', LIMIT, async (t) => {
  const w = await declinedPaymentWorld(t), order = await w.handedOut('admitted'), before = w.seen();
  await signatureInChild(t, w, order, 'admitted');
  await w.restart();
  assert.deepEqual([grantOf(w, order).stage, grantOf(w, order).lease], ['signed', null]);
  await assert.rejects(w.prepare('while-held'), unresolved(order));
  assert.deepEqual(await w.cancel(order), FREED);
  await assertFreed(w, order, before);

  // Asked again, also after another restart, the cancel only says so.
  const rows = recordOf(w.h.app.db);
  assert.deepEqual(await w.cancel(order), FREED);
  await w.restart();
  assert.deepEqual(await w.cancel(order), FREED);
  assert.equal(typesOf(w, order).filter((type) => type === 'cancelled').length, 1);
  assert.equal(JSON.parse(rows)[1].length, JSON.parse(recordOf(w.h.app.db))[1].length, 'no further event');
});

for (const { stop, text, leased, says } of [
  { stop: 'claimed', text: 'between the claim on a payment and its lease', leased: false, says: /holds a claim on this payment, so this purchase was not cancelled/ },
  { stop: 'leased', text: 'between the lease of a payment and its answer', leased: true, says: /this purchase was not cancelled/ },
]) test(`a server process killed ${text}: the cancel after the restart refuses and the wallet stays held`, LIMIT, async (t) => {
  const w = await declinedPaymentWorld(t), order = await w.handedOut(stop), before = w.seen();
  await signatureInChild(t, w, order, stop);
  await w.restart();
  const rows = recordOf(w.h.app.db), grant = grantOf(w, order);
  assert.deepEqual([Boolean(grant.lease), grant.expires > 0, grant.capability], [leased, true, 1]);
  const { error, message } = await heldCancel(w, order);
  assert.equal(error, 'recovery_held');
  assert.match(message, says);
  assert.equal(recordOf(w.h.app.db), rows, 'nothing changed');
  await assert.rejects(w.prepare('while-held'), unresolved(order));
  assert.deepEqual(w.seen(), before);
});

test('a server process killed between the close of a payment and the free: the wallet stays held, and a second cancel finishes', LIMIT, async (t) => {
  const w = await declinedPaymentWorld(t), order = await w.handedOut('between'), before = w.seen();
  assert.equal((await order.steps.bind()).status, 200);
  await w.restart();
  const { h, journalPath, buyer } = w, { accountId, user: { wallet } } = buyer;
  const first = serverProcess(t, child('cancel-kill-child.mjs'), { path: h.app.db.location(), journalPath, accountId, operationId: order.id, wallet: wallet.address,
    bindingDigest: h.app.services.switchOn.currentBindingDigest(), nonce: order.content.nonce - 1 });
  assert.deepEqual([await first.line(), await first.ended], ['closed', 'SIGKILL']);

  const closed = () => [grantOf(w, order), w.status(order), typesOf(w, order).includes('payment_close_checked')];
  assert.deepEqual(closed(), [CLOSED, 'payment_handoff', false]);
  await assert.rejects(w.prepare('closed-and-held'), unresolved(order));
  await w.restart();
  assert.deepEqual(closed(), [CLOSED, 'payment_handoff', false]);
  await assert.rejects(w.prepare('closed-and-held-again'), unresolved(order));
  assert.deepEqual(await w.cancel(order), FREED);
  await assertFreed(w, order, { ...before, relayed: before.relayed + 1 });
});

test('a payment that failed on the chain stays held after a restart, whether its hash was reported before or not', LIMIT, async (t) => {
  for (const reported of [true, false]) await t.test(reported ? 'reported and read back as failed' : 'not reported', async (t) => {
    const w = await declinedPaymentWorld(t), order = await w.handedOut('failed'), { hash } = await w.pay(order);
    w.node.failed.add(hash);
    if (reported) {
      await w.reportHash(order, hash);
      assert.equal((await w.recheck(order)).status, 'payment_uncertain');
      assert.equal(w.coordinates(order).observation.txStatus, 'failed');
    }
    await w.restart();
    const before = w.seen(), status = w.status(order);
    for (const time of ['first', 'second']) assert.equal((await heldCancel(w, order)).error, 'recovery_held', `the ${time} cancel`);
    assert.deepEqual([w.status(order), typesOf(w, order).includes('cancelled')], [status, false]);
    await assert.rejects(w.prepare('while-held'), unresolved(order));
    assert.deepEqual(w.seen(), before);
  });
});

// One bound payment as a restart finds it, and a copy of its store for each case. `cancel(copy, inputs)` is the cancel over that copy.
async function recoveredPayment(t, { bound = true } = {}) {
  const w = await stoppedPayment(t), { id, buyer, clock, payload, transfer } = w, { rows, one } = w.parts();
  if (bound) w.bind();
  rows.advance(id, 'recovering', 1);
  rows.advance(id, 'recovered', 2);
  const open = copies(t, w.opened.db, { now: clock.now }), { network, chainIdentity } = await w.input(), { address } = buyer;
  const laneKey = nativeWalletLaneKey({ network, chainIdentity }, address), nonce = payload.content.nonce, clean = [];
  function cancel(copy, { entries = clean, held = new Map([[id, 'recovery_readback_only']]), locks = [], payerNonce = async () => nonce - 1, now = clock.now, ...inputs } = {}) {
    const journal = { entries: async () => (typeof entries === 'function' ? entries() : entries), async withWalletLock(key, work) { locks.push(key); return work(); } };
    return createRestartCancel({ db: copy.db, ops: copy.ops, accounts: copy.accounts, held, starts: null, journalOf: () => journal, currentBindingDigest: () => copy.state.binding,
      stopped: () => false, now, closePayment: () => copy.closePayment, payerNonce, ...inputs })({ accountId: 'buyer', operationId: id, wallet: address });
  }
  const native = (stage, at = nonce) => ({ stage, hash: HASH, nonce: at, signedTransaction: { hash: HASH, content: { ...payload.content, nonce: at } } });
  return { w, id, address, open, cancel, one, clock, laneKey, native, nonce, transfer, claimsKey: `devnet/transfer-claims/${JSON.stringify([network, chainIdentity, address])}`,
    claim: (expiresAt, nonceOf = nonce) => ({ transferClaims: 'dacs-chatgpt-plugin/native-transfer-claims/v1', claims: [{ leaseId: 'ab'.repeat(16), ...transfer, nonce: nonceOf, expiresAt: new Date(expiresAt).toISOString() }] }) };
}

test('the cancel reads and closes under the purchase\'s and the payer\'s journal locks, frees once and ends the recovery row', async (t) => {
  const p = await recoveredPayment(t), copy = p.open(), locks = [], held = new Map([[p.id, 'recovery_readback_only'], ['another', 'recovery_readback_only']]);
  const { operation, cancelled, message } = await p.cancel(copy, { locks, held });
  assert.deepEqual([operation.status, cancelled, [...held.keys()]], ['cancelled', true, ['another']]);
  assert.deepEqual(locks, [`plugin/agreement/${p.id}`, p.laneKey]);
  assert.match(message, /no longer be signed or sent here/);
  const row = copy.one('SELECT withdrawn_at, (SELECT state FROM purchase_session_recovery WHERE operation_id=id) AS state FROM operations WHERE id=?', p.id);
  assert.ok(row.withdrawn_at);
  assert.equal(row.state, 'terminal');
  assert.equal(copy.grant(p.id).expires_at, 0);
  assert.deepEqual(copy.ops.history(p.id).slice(-2).map(({ type }) => type), ['payment_close_checked', 'cancelled']);
  const after = recordOf(copy.db);
  assert.equal((await p.cancel(copy)).cancelled, true, 'asked again it only says so');
  assert.equal(recordOf(copy.db), after);
});

test('each sign that a payment may be signed, or that cannot be read, keeps the wallet held and changes nothing', async (t) => {
  const p = await recoveredPayment(t), { id, address, clock, laneKey, native, nonce, claim, claimsKey } = p;
  const cancelledKey = claimsKey.replace('transfer-claims', 'cancelled-payments'), kept = { ...p.transfer, operationId: id, cancelledAt: new Date(clock.now()).toISOString() };
  const lose = async () => { throw new Error('TEST unreadable'); };
  const signed = (transaction, more) => [`eb/${encodeURIComponent(laneKey)}/${HASH}/first/signed`, { state: 'signed', kind: 'native', bytes: Buffer.from(transaction).toString('base64'), ...more }];
  const set = (sql, ...values) => (copy) => copy.run(sql, ...values);
  const CASES = [
    ['a grant that got its lease', { change: set("UPDATE signed_relay_grants SET lease_hash=? WHERE kind='pay'", HASH) }],
    ['a grant with a confirmed hash', { change: set("UPDATE signed_relay_grants SET confirmed_hash=? WHERE kind='pay'", HASH) }],
    ['an admitted confirmation', { change: (copy) => copy.run("INSERT INTO signed_relay_auth VALUES (?,?,?,'confirmTx',?)", HASH, copy.grant(id).capability_hash, HASH, clock.now()) }],
    ['a second payment grant', { change: (copy) => { const kept = 'operation_id, account_id, wallet, kind, approved_hash, issuer, expires_at';
      copy.run(`INSERT INTO signed_relay_grants (capability_hash, ${kept}) SELECT ?, ${kept} FROM signed_relay_grants WHERE kind='pay'`, HASH); } }],
    ['a reported hash', { change: set('UPDATE write_coordinates SET reported_tx_hash=? WHERE operation_id=?', HASH, id) }],
    ['a named hash in the history', { change: (copy) => copy.ops.record(id, 'wallet_hash_unreadable', { hashNamed: true }) }],
    ['a recovery row that is not recovered', { change: set("UPDATE purchase_session_recovery SET state='active', revision=revision+1") }],
    ['a changed startup binding', { change: (copy) => { copy.state.binding = 'c2'.repeat(32); } }],
    ['a new link of the wallet', { change: set("UPDATE wallets SET link_challenge_id='linked again' WHERE address=?", address) }],
    ['a used payment nonce', { inputs: { payerNonce: async () => nonce }, says: /has sent a transaction since/ }],
    ['a lower nonce than the saved one', { inputs: { payerNonce: async () => nonce - 2 }, says: /is not the one saved/ }],
    ['an unreadable nonce', { inputs: { payerNonce: lose }, says: /could not be read/ }],
    ['an unreadable wallet journal', { inputs: { entries: lose }, says: /journal is unreadable/ }],
    ['a claim on the payment', { inputs: { entries: [[claimsKey, claim(clock.now() + MINUTE)]] }, says: /holds a claim on this payment/ }],
    ['a claim on the payment that has ended', { inputs: { entries: [[claimsKey, claim(1)]] }, says: /holds a claim on this payment/ }],
    ['a list of claims that is none', { inputs: { entries: [[claimsKey, { ...claim(1), claims: 'TEST' }]] }, says: /journal is unreadable/ }],
    ['a list of claims of another version', { inputs: { entries: [[claimsKey, { ...claim(1, nonce + 1), transferClaims: 'TEST/v2' }]] }, says: /journal is unreadable/ }],
    ['a claim without a readable nonce', { inputs: { entries: [[claimsKey, claim(1, 'TEST')]] }, says: /journal is unreadable/ }],
    ['a retained transfer with the payment\'s nonce', { inputs: { entries: [[`devnet/native-transfer/${HASH}`, native('observed')]] }, says: /holds a signed transaction/ }],
    ['a failed transfer with the payment\'s nonce', { inputs: { entries: [[`devnet/native-transfer/${HASH}`, native('failed')]] }, says: /holds a signed transaction/ }],
    ['an earlier write that is not read back yet', { inputs: { entries: [[laneKey, native('broadcast-accepted', nonce - 1)]] }, says: /holds a signed transaction/ }],
    ['a retained record without a readable payer', { inputs: { entries: [[laneKey, { ...native('observed', nonce - 1), signedTransaction: { hash: HASH, content: { nonce: nonce - 1 } } }]] }, says: /journal is unreadable/ }],
    ['a retained record whose payer is in capital letters', { inputs: { entries: [[laneKey, { ...native('observed', nonce - 1), signedTransaction: { hash: HASH, content: { from: '0x' + address.slice(2).toUpperCase(), nonce: nonce - 1 } } }]] }, says: /journal is unreadable/ }],
    ['a signed record of the payment', { inputs: { entries: [signed(JSON.stringify(native('x').signedTransaction))] }, says: /holds a signed transaction/ }],
    ['a signed record that cannot be read', { inputs: { entries: [signed('TEST')] }, says: /journal is unreadable/ }],
    ['the client\'s own cancellation entry before any close', { inputs: { entries: [[cancelledKey, { cancelledPayments: 'dacs-chatgpt-plugin/cancelled-native-payments/v2', transfers: [kept] }]] } }],
    ['a list of cancelled payments of another version', { inputs: { entries: [[cancelledKey, { cancelledPayments: 'TEST/v3', transfers: [] }]] }, says: /journal is unreadable/ }],
  ];
  for (const [name, { change, inputs, says = /this purchase was not cancelled/ }] of CASES) await t.test(name, async () => {
    const copy = p.open(), held = new Map([[id, 'recovery_readback_only']]);
    change?.(copy);
    const before = recordOf(copy.db);
    await assert.rejects(p.cancel(copy, { held, ...inputs }), (error) => { assert.equal(error.code, 'recovery_held', String(error.stack)); assert.match(error.message, says); return true; });
    assert.equal(recordOf(copy.db), before, 'nothing changed');
    assert.equal(held.get(id), 'recovery_readback_only');
  });
  for (const [name, code, inputs, change] of [['the host stop', 'writes_stopped', { stopped: () => true }], ['a suspension of this purchase', 'writes_suspended', {},
    (copy) => copy.run('INSERT INTO stop_suspensions VALUES (?, ?, ?, ?)', id, new Date(clock.now()).toISOString(), 'TEST', 'TEST')]]) await t.test(name, async () => {
    const copy = p.open();
    change?.(copy);
    const before = recordOf(copy.db);
    await assert.rejects(p.cancel(copy, inputs), { code });
    assert.equal(recordOf(copy.db), before);
  });
});

test('claims and transactions of other payments do not keep the wallet held', async (t) => {
  const p = await recoveredPayment(t), { clock, laneKey, native, nonce, claim, claimsKey } = p;
  const other = { ...native('observed', nonce - 1) }, another = { ...native('broadcast-accepted', nonce) };
  another.signedTransaction = { hash: HASH, content: { ...another.signedTransaction.content, from: '0x' + '9'.repeat(64) } };
  const entries = [[claimsKey, claim(clock.now() + MINUTE, nonce - 1)], [claimsKey.replace(p.address, '0x' + '9'.repeat(64)), claim(clock.now() + MINUTE)], [laneKey, other], [`devnet/native-transfer/${HASH}`, another],
    [`eb/${encodeURIComponent(laneKey)}/${HASH}/first/signed`, { state: 'signed', kind: 'agreement', bytes: Buffer.from(JSON.stringify(other.signedTransaction)).toString('base64') }]];
  assert.equal((await p.cancel(p.open(), { entries })).cancelled, true);
});

test('a payment that no wallet request signed, and one without a grant, stay held after a restart', async (t) => {
  const p = await recoveredPayment(t, { bound: false });
  for (const change of [() => {}, (copy) => { copy.run("DELETE FROM signed_relay_grants WHERE kind='pay'"); copy.run('DELETE FROM relay_capabilities'); }]) {
    const copy = p.open();
    change(copy);
    const before = recordOf(copy.db);
    await assert.rejects(p.cancel(copy), { code: 'recovery_held' });
    assert.equal(recordOf(copy.db), before);
  }
});

test('a cancel that cannot free the wallet leaves the payment closed and held, and the next one frees it once', async (t) => {
  const p = await recoveredPayment(t), { id } = p;
  const faults = {
    'the status cannot be saved': (copy) => ({ ops: Object.create(copy.ops, { transition: { value() { throw new Error('TEST the disk is full'); } } }) }),
    'the close is not confirmed again': (copy) => ({ closePayment: () => (input) => { if (input.step === 'finish') throw Object.assign(new Error('TEST'), { code: 'payment_close_refused' }); return copy.closePayment(input); } }),
    'a stop comes after the close': (copy) => { let on = false; return { stopped: () => on, closePayment: () => (input) => { const answer = copy.closePayment(input); on = input.step === 'close'; return answer; } }; },
    'a hash is reported after the close': (copy) => ({ closePayment: () => (input) => { const answer = copy.closePayment(input);
      if (input.step === 'close') copy.ops.record(id, 'wallet_hash_unreadable', { hashNamed: true }); return answer; } }),
  };
  for (const [name, fault] of Object.entries(faults)) await t.test(name, async () => {
    const copy = p.open(), held = new Map([[id, 'recovery_readback_only']]);
    await assert.rejects(p.cancel(copy, { held, ...fault(copy) }));
    assert.deepEqual([copy.grant(id).expires_at, copy.status(id), held.has(id)], [0, 'payment_handoff', true]);
    assert.equal(copy.ops.history(id).some(({ type }) => type === 'payment_close_checked'), false);
    if (name.startsWith('a hash')) { await assert.rejects(p.cancel(copy, { held }), { code: 'recovery_held' }); return; }
    assert.equal((await p.cancel(copy, { held })).cancelled, true);
    assert.equal(copy.ops.history(id).filter(({ type }) => type === 'cancelled').length, 1);
  });
});
