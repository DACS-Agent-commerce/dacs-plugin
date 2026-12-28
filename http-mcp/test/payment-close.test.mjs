// A payment that stopped before signing: what closes it, what keeps it held, and what the store refuses whoever asks.
import './helpers/lift-purchase-hold.mjs';
import { holdNext, transport } from './helpers/signed-transport-calls.mjs';
import test, { after, beforeEach } from 'node:test';
import { separateConnections } from './fixtures/purchase-record.mjs';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { failureProof } from './helpers/payment-failure-proof.mjs';

separateConnections();

const { OperationError } = await import('@kynesyslabs/dacs-client');
const { composeSdkPurchasesOn, preflightSwitchOn } = await import('../src/sdk/switch-on.mjs');
const { openDatabase, transaction } = await import('../src/store/database.mjs');
const { createPaymentClose, createSignedLaneReader } = await import('../src/wallet/signed-relay-admission.mjs');
const { admissionOver, closeInput, closeParts, copies, endCancelled, MINUTE, OTHER_ID, otherBuyer, ownEntry, payGrant, recordOf, relayPayment, stoppedPayment } = await import('./helpers/payment-close-world.mjs');
const { linkedUser } = await import('./helpers/flows.mjs');
const { broadcast, fee, paymentContent } = await import('./helpers/signed-relay-world.mjs');
const { RPC_PATH } = await import('./helpers/relay-world.mjs');
const { prepareArgs, routedFetch, switchOnHarness } = await import('./helpers/switch-on-world.mjs');

const HASH = 'e5'.repeat(32), OTHER_HASH = 'f6'.repeat(32), denied = { status: 403, body: { error: 'relay_access_denied', message: 'relay access denied' } };
const held = { name: 'OperationError', code: 'payment_close_refused', message: 'This payment is still unresolved. The wallet remains held.' };
const unresolved = error => error instanceof OperationError && error.code === 'unresolved_payment';
const lane = id => ({ operationId: id, kind: 'pay' });
beforeEach(() => { transport.calls.length = 0; transport.gate = null; });

// The action refuses with `cause` in its log, answers the client nothing else and leaves every row as it was.
function refuses(parts, input, cause, note = cause) {
  const before = recordOf(parts.db), logged = parts.causes().length;
  assert.throws(() => (input?.step === 'finish' ? transaction(parts.db, () => parts.closePayment(input)) : parts.closePayment(input)), held, note);
  assert.deepEqual(parts.causes().slice(logged), [cause], note);
  assert.equal(recordOf(parts.db), before, `${note}: nothing changed`);
}
const dropGuards = ({ db }) => {
  for (const { name } of db.prepare("SELECT name FROM sqlite_schema WHERE type='trigger'").all()) db.exec(`DROP TRIGGER ${name}`);
};

// One bound payment behind the relay, with a copy of its store per changed fact: `open` before the close, `closed` after it.
// The bind-only cases use fresh databases from the same two immutable snapshots.
const cleanups = [], snapshots = { after: fn => cleanups.push(fn) };
after(() => { for (const close of cleanups) close(); });
let bindCopies;
async function eligible(t, { signature = false } = {}) {
  if (!signature && bindCopies) return bindCopies();
  const r = await relayPayment(t), owner = signature ? t : snapshots, { clock } = r.s;
  const unsigned = copies(owner, r.s.w.db, { now: clock.now });
  assert.equal((await r.p.steps.bind()).status, 200);
  if (signature) {
    const { capability_hash: key } = r.parts().grant(r.id);
    r.parts().run("INSERT INTO signed_relay_auth VALUES (?,?,?,'signature',?)", HASH, key, OTHER_HASH, r.s.clock.now());
  }
  const input = await r.input(), open = copies(owner, r.s.w.db, { now: clock.now });
  const closed = () => { const copy = open(); assert.equal(copy.closePayment(input), 'closed'); return copy; };
  if (signature) return { ...r, input, before: unsigned(), open, closed };
  const at = clock.now();
  bindCopies = () => {
    clock.at = at;
    return { s: { clock }, input: { ...input }, before: unsigned(), open, closed };
  };
  return bindCopies();
}

test('W1 one truthful reader', async t => {
  const declined = await stoppedPayment(t), { purchase, second } = declined;
  assert.equal(declined.parts().signedLane(lane(declined.id)), 'unsigned');
  await purchase.report({ walletError: 'the wallet stopped', walletErrorCode: 'user_denied' });
  assert.equal((await purchase.cancel()).cancelled, true, 'a payment declined before its first request ends on the client\'s own proof');
  assert.equal(declined.parts().signedLane(lane(declined.id)), 'unsigned');
  await second.submit();
  assert.equal(second.status(), 'awaiting_approval');

  const { s, id, parts, input, p } = await relayPayment(t);
  const reads = () => parts().signedLane(lane(id));
  assert.equal(reads(), 'unsigned');
  assert.equal((await p.steps.bind()).status, 200);
  assert.equal(reads(), 'signed', 'after the first bind');
  const asked = await input();
  assert.equal(parts().closePayment(asked), 'closed');
  assert.equal(reads(), 'signed', 'after the close');
  assert.equal(endCancelled(parts(), asked).status, 'cancelled');
  assert.equal(reads(), 'signed', 'after the cancellation');
  await s.restart();
  assert.equal(reads(), 'signed', 'after a restart');
  const source = new URL('../src/', import.meta.url), files = readdirSync(source, { recursive: true }).filter(name => name.endsWith('.mjs'));
  const built = files.flatMap(name => (readFileSync(new URL(name, source), 'utf8').match(/(?<!function )createSignedLaneReader\(/g) ?? []).map(() => name.replaceAll('\\', '/')));
  // One process runs one of the two compositions: the one with purchases on, or the passive one of app.mjs with purchases off.
  assert.deepEqual(built.sort(), ['app.mjs', 'sdk/switch-on.mjs'], 'each composition builds one lane reader');
});

for (const stop of ['bind', 'signature']) {
  test(`W2 bind and lone admission: a payment stopped after its ${stop} stays held until its own close, then frees the wallet`, async t => {
    const w = await stoppedPayment(t), { purchase, second, clock, id } = w;
    w.bind();
    if (stop === 'signature') {
      w.signature();
      await purchase.report({ walletError: 'the wallet page closed', walletErrorCode: 'wallet_failed' });
      // A wallet error that the client cannot explain leaves the payment uncertain, by this same store call.
      w.opened.ops.transition(id, 'payment_handoff', 'payment_uncertain', { data: { reason: 'the wallet returned an error without a hash' } });
    }
    const input = await w.input(), blocked = async (why) => assert.rejects(second.submit(), unresolved, why);
    await blocked('after the stop');
    w.reopen();
    await blocked('after a restart');
    await purchase.recheck().catch(() => {});
    await blocked('after a readback');

    // Another buyer's leased payment has its confirmation saved now; a third one's request 13 minutes later runs the sweep.
    const { db } = w.opened, now = clock.now, { network } = input, admission = admissionOver(db, { accounts: w.parts().accounts, now });
    const leased = await otherBuyer({ db, now, network, admission }), other = payGrant({ db, admission, now }, leased);
    other.bind();
    other.signature(leased.transfer);
    other.lease('ab'.repeat(16));
    db.prepare('UPDATE signed_relay_grants SET confirmed_hash=?, confirmed_canonical_hash=? WHERE operation_id=?').run(HASH, OTHER_HASH, leased.id);
    const admitted = operation => w.parts().all('SELECT phase FROM signed_relay_auth JOIN signed_relay_grants USING (capability_hash) WHERE operation_id=? ORDER BY signed_relay_auth.rowid', operation).map(({ phase }) => phase);
    const kept = admitted(id);
    assert.deepEqual([kept, admitted(leased.id)], [stop === 'bind' ? ['bind'] : ['bind', 'signature'], ['bind', 'signature']]);
    clock.at += 13 * MINUTE;
    const thirdAdmission = admissionOver(db, { accounts: w.parts().accounts, now }), third = await otherBuyer({ db, id: 'third-purchase', accountId: 'third-buyer', now, network, admission: thirdAdmission });
    payGrant({ db, admission: thirdAdmission, now }, third).bind();
    assert.deepEqual(admitted(id), kept, 'the stopped payment keeps its bind');
    assert.deepEqual(admitted(leased.id), [], 'the old rows of the confirmed payment are gone');
    await blocked('after 13 minutes');

    // The control: without its bind row the same payment stays held for good.
    const copy = copies(t, db, { now }), unbound = copy();
    unbound.run('DELETE FROM signed_relay_auth WHERE capability_hash=?', w.relay.capabilityHash);
    refuses(unbound, input, 'admissions_broken');

    assert.equal(w.parts().closePayment(input), 'closed');
    await blocked('a close alone frees nothing');
    w.reopen();
    await blocked('a close alone frees nothing after a restart');
    assert.equal(w.parts().closePayment(input), 'closed', 'the same close again answers the same');
    assert.equal(endCancelled(w.parts(), input).status, 'cancelled');
    await second.submit();
    assert.equal(second.status(), 'awaiting_approval', 'the same wallet buys again');
    assert.throws(() => w.bind(), { code: 'relay_access_denied' });
  });
}

test('W3 a payment refused for an earlier cancellation\'s terms is never signed, and closes on that record', async t => {
  const { s, p, id, parts, input } = await relayPayment(t), asked = await input();
  const key = `devnet/cancelled-payments/${JSON.stringify([asked.network, asked.chainIdentity, s.wallet.address])}`;
  const earlier = { nonce: p.transfer.nonce, to: p.transfer.to, amountOs: p.transfer.amountOs, payloadDigest: HASH, operationId: 'earlier-purchase', cancelledAt: new Date(s.clock.now()).toISOString() };
  await s.w.journal.put(key, { cancelledPayments: 'dacs-chatgpt-plugin/cancelled-native-payments/v2', transfers: [earlier] });
  const counts = () => [s.node.confirms.length, s.node.broadcasts.length], before = counts(), bound = await p.steps.bind();
  assert.equal(bound.status, 200);
  const refused = await p.steps.signature(bound.body.binding, p.transfer);
  assert.deepEqual([refused.status, refused.body.error], [409, 'payment_cancelled'], JSON.stringify(refused));
  const { ops, grant, status, closePayment } = parts();
  ops.record(id, 'handoff_refused', { reason: 'payment_terms_cancelled', verification: null });
  assert.deepEqual([grant(id).lane_stage, grant(id).lease_hash, status(id)], ['signed', null, 'payment_handoff']);
  assert.equal(closePayment(asked), 'closed');
  assert.equal(endCancelled(parts(), asked).status, 'cancelled');
  assert.deepEqual(counts(), before, 'the node was asked to confirm and to send nothing');
  assert.deepEqual((await s.w.journal.get(key)).transfers, [earlier], 'the earlier entry is as it was');
});

// The second tab holds the same wallet, capability and origin. `live` first proves that its request reaches the transport.
async function secondTab(t) {
  const { s, p, id, parts, input } = await relayPayment(t), auth = () => parts().all('SELECT * FROM signed_relay_auth').length;
  const access = s.w.relayAccess.admit({ presented: p.relay.capability, wallet: s.wallet.address, phase: 'bind' });
  async function closes() {
    assert.equal(parts().closePayment(await input()), 'closed');
    assert.equal(endCancelled(parts(), await input()).status, 'cancelled');
  }
  async function noEffect(work, note) {
    const before = [transport.calls.length, s.node.calls.length, s.node.confirms.length, s.node.broadcasts.length, auth(), JSON.stringify(parts().grant(id))];
    assert.deepEqual(await work(), denied, note);
    assert.deepEqual([transport.calls.length, s.node.calls.length, s.node.confirms.length, s.node.broadcasts.length, auth(), JSON.stringify(parts().grant(id))], before, `${note}: nothing was admitted or forwarded`);
  }
  return { s, p, id, parts, access, closes, noEffect };
}

test('W4 second tab asks to sign', async t => {
  const { p, closes, noEffect } = await secondTab(t), before = transport.calls.length;
  assert.equal((await p.steps.bind()).status, 200);
  assert.deepEqual(transport.calls.slice(before), ['bind'], 'control: a live bind reaches the transport');
  await closes();
  await noEffect(() => p.steps.bind(), 'a fresh bind');
});

test('W4b second tab requests a lease', async t => {
  const live = await secondTab(t), bound = await live.p.steps.bind(), before = transport.calls.length;
  assert.equal((await live.p.steps.signature(bound.body.binding, live.p.transfer)).status, 200);
  assert.deepEqual(transport.calls.slice(before), ['signature'], 'control: a live signature request reaches the transport');

  const { s, p, id, parts, access, closes, noEffect } = await secondTab(t), waiting = await p.steps.bind();
  const run = parts().run, { capability_hash: key } = parts().grant(id);
  run("INSERT INTO signed_relay_auth VALUES (?,?,?,'signature',?)", HASH, key, OTHER_HASH, s.clock.now());
  await closes();
  await noEffect(() => p.steps.signature(waiting.body.binding, p.transfer), 'a fresh signature request');
  assert.throws(() => s.w.admission.recordLease({ access, leaseId: 'ab'.repeat(16) }), { code: 'relay_access_denied' });
  assert.equal(parts().grant(id).lease_hash, null);
  assert.throws(() => run('UPDATE signed_relay_grants SET lease_hash=? WHERE capability_hash=? AND lease_hash IS NULL', HASH, key), /signed payment holder/, 'the store refuses the write by itself');
});

test('a close between the admission of a signature request and its lease refuses the lease, and the answer is dropped', async t => {
  const { s, p, id, parts, closes } = await secondTab(t), bound = await p.steps.bind(), before = transport.calls.length;
  const phases = () => parts().all('SELECT phase FROM signed_relay_auth WHERE capability_hash=? ORDER BY rowid', parts().grant(id).capability_hash).map(({ phase }) => phase);
  const held = holdNext(), asked = p.steps.signature(bound.body.binding, p.transfer);
  let record, writes;
  try {
    await Promise.race([held.reached, asked.then(() => assert.fail('the signature request ended before reaching the transport'))]);
    assert.deepEqual([phases(), parts().grant(id).lease_hash], [['bind', 'signature'], null], 'the request is admitted and has no lease yet');
    await closes();
    record = t.mock.method(s.w.admission, 'recordLease'); writes = t.mock.method(s.w.journal, 'put');
  } finally { held.open(); }
  assert.deepEqual(await asked, { status: 500, body: { error: 'network_binding_unavailable',
    message: 'native transport binding failed or its outcome is unknown; nothing is retried' } }, 'the page gets no signature answer');
  assert.equal(record.mock.callCount(), 1);
  const { leaseId } = record.mock.calls[0].arguments[0];
  assert.match(leaseId, /^[a-f0-9]{32}$/);
  const claims = writes.mock.calls.map(call => call.arguments[1].claims).filter(Boolean);
  assert.deepEqual(claims.map(list => list.map(claim => claim.leaseId)), [[leaseId], []], 'the transport removes the claim for the refused lease');
  // The relay gives the lease back when it cannot save it for the closed payment.
  assert.deepEqual([parts().grant(id).lease_hash, parts().grant(id).expires_at, transport.calls.slice(before)], [null, 0, ['signature', 'release']]);
  assert.equal(s.node.broadcasts.length, 1, 'the CREATE alone was sent');
});

test('W4c second tab confirms and W4d second tab broadcasts', async t => {
  const live = await secondTab(t), before = transport.calls.length;
  live.p.leaseId = await live.p.steps.lease(live.p.transfer);
  const confirmed = await live.p.steps.confirm(live.p.tx);
  assert.equal(confirmed.status, 200);
  assert.equal((await live.p.steps.claim(live.p.leaseId, live.p.tx.hash)).status, 200);
  assert.equal((await live.p.steps.broadcast(confirmed.body)).status, 200);
  assert.deepEqual(transport.calls.slice(before), ['bind', 'signature', 'confirmTx', 'broadcast', 'broadcastTx'], 'control: every live request reaches the transport');

  const { s, p, closes, noEffect } = await secondTab(t), sends = s.node.broadcasts.length;
  await p.steps.bind();
  await closes();
  // The closed payment itself is never signed here: these envelopes carry the live control's transaction.
  await noEffect(() => p.steps.confirm(live.p.tx), 'a confirmation');
  await noEffect(() => p.steps.claim(live.p.leaseId, live.p.tx.hash), 'a broadcast claim');
  await noEffect(() => p.steps.broadcast(confirmed.body), 'a broadcast');
  assert.equal(s.node.broadcasts.length, sends);
});

// Each row changes one fact of a payment that closes without it: its name, the change, and the cause in the log.
const by = (sql, ...args) => ({ run }) => assert.equal(run(sql, ...args).changes, 1, sql);
const NEXT = "INSERT INTO accounts (id, auth_issuer, auth_subject, created_at) VALUES ('next','wallet','next','now')";
const OWNER = [
  ['another account asks', 'buyer_differs', null, { accountId: 'someone-else' }],
  ['another wallet is named', 'buyer_differs', null, { payer: '0x' + '9'.repeat(64) }],
  ['another purchase is named', 'purchase_state', null, { operationId: 'unknown' }],
  ['the wallet is linked to another account', 'buyer_differs', ({ run }) => { run(NEXT); run("UPDATE wallets SET account_id='next'"); }],
  ['the purchase belongs to another account', 'buyer_differs', ({ run }) => { run(NEXT); run("UPDATE operations SET account_id='next'"); }],
  ['the wallet is unlinked', 'buyer_differs', by('DELETE FROM wallets')],
  ['the wallet was linked again', 'recovery_generation_changed', by("UPDATE wallets SET link_challenge_id='again'")],
  ['the recovery row is gone', 'recovery_row_unusable', by('DELETE FROM purchase_session_recovery')],
  ['the recovery row is being recovered', 'recovery_row_unusable', by("UPDATE purchase_session_recovery SET state='recovering', revision=revision+1")],
  ['the recovery row is final', 'recovery_row_unusable', by("UPDATE purchase_session_recovery SET state='terminal', revision=revision+1")],
  ['the recovery row names another account', 'recovery_account_changed', by("UPDATE purchase_session_recovery SET account_id='someone-else'")],
  ['the startup binding changed', 'recovery_binding_changed', ({ state }) => { state.binding = HASH; }],
];

test('a payment bind requires the saved wallet link after restart', async t => {
  const w = await stoppedPayment(t);
  w.reopen();
  const { db, world: { accounts } } = w.opened, { address } = w.buyer;
  assert.equal(accounts.walletLinkGeneration(address), w.parts().rows.get(w.id).binding_generation);
  assert.equal(db.prepare('UPDATE wallets SET link_challenge_id=? WHERE address=?').run('later-link', address).changes, 1);
  assert.equal(accounts.walletLinkGeneration(address), 'later-link');
  const before = recordOf(db);
  assert.throws(() => w.bind(), { code: 'relay_access_denied' });
  assert.equal(recordOf(db), before);
});

test('W5 owner and link', async t => {
  const { input, open, closed } = await eligible(t);
  for (const [name, cause, change, patch] of OWNER) {
    for (const [step, copy] of [['close', open()], ['close', closed()], ['finish', closed()]]) {
      dropGuards(copy);
      change?.(copy);
      refuses(copy, { ...input, ...patch, step }, cause, `${name} (${step})`);
    }
  }
  const recovered = open();
  recovered.rows.advance(input.operationId, 'recovering', 1);
  recovered.rows.advance(input.operationId, 'recovered', 2);
  assert.equal(recovered.closePayment(input), 'closed', 'the same owner and link close after a restart');
});

const holderIs = column => ({ run }) => assert.equal(run(`UPDATE signed_relay_grants SET ${column}=? WHERE kind='pay'`, HASH).changes, 1);
const admittedAs = phase => ({ run, one, id }) => {
  const { capability_hash: key, signed_at: at } = one("SELECT * FROM signed_relay_grants WHERE kind='pay'");
  run('INSERT INTO signed_relay_auth VALUES (?,?,?,?,?)', HASH, key, OTHER_HASH, phase, at);
  return id;
};
const LEASED = [
  ...['lease_hash', 'confirmed_hash', 'confirmed_canonical_hash'].map(column => [`${column} alone`, 'grant_leased', holderIs(column)]),
  ...['confirmTx', 'broadcast', 'broadcastTx'].map(phase => [`a ${phase} admission alone`, 'admitted_beyond_signature', admittedAs(phase)]),
  ['a second signature admission', 'admitted_beyond_signature', copy => { copy.db.exec('DROP INDEX signed_relay_one_signature'); admittedAs('signature')(copy); copy.run("INSERT INTO signed_relay_auth SELECT ?, capability_hash, request_hash, phase, admitted_at FROM signed_relay_auth WHERE auth_hash=?", OTHER_HASH, HASH); }],
];

test('W6 ever leased', async t => {
  const r = await relayPayment(t), { s, p, id, parts } = r, bound = await p.steps.bind(), input = await r.input();
  assert.equal((await p.steps.signature(bound.body.binding, p.transfer)).status, 200);
  refuses(parts(), input, 'grant_leased', 'a recorded lease');
  assert.equal((await p.steps.confirm(p.tx)).status, 200);
  const { db, accounts, all, grant } = parts(), { expires_at, capability_hash } = grant(id);
  const phases = () => all('SELECT phase FROM signed_relay_auth WHERE capability_hash=? ORDER BY rowid', capability_hash).map(row => row.phase);
  assert.deepEqual(phases(), ['bind', 'signature', 'confirmTx']);
  s.clock.at = Math.max(expires_at + 1, s.clock.at + 13 * MINUTE);
  const now = s.clock.now, admission = admissionOver(db, { accounts, now });
  payGrant({ db, admission, now }, await otherBuyer({ db, now, network: input.network, admission })).bind();
  assert.deepEqual(phases(), []);
  assert.equal(createSignedLaneReader({ db: s.w.db, now: s.clock.now })({ operationId: id, kind: 'pay' }), 'signed');
  refuses(parts(), input, 'grant_leased', 'the lease outlives its admissions');
  assert.throws(() => parts().run('UPDATE signed_relay_grants SET lease_hash=NULL WHERE operation_id=?', id), /signed payment holder is fixed|FOREIGN KEY/);
  assert.throws(() => parts().run("UPDATE signed_relay_grants SET expires_at=0 WHERE kind='pay'"), /signed payment holder cannot close/);

  const { open, closed, input: asked } = await eligible(t);
  assert.equal(open().closePayment(asked), 'closed', 'the comparison payment closes');
  for (const [name, cause, change] of LEASED) for (const [step, copy] of [['close', open()], ['finish', closed()]]) {
    dropGuards(copy);
    change(copy);
    refuses(copy, { ...asked, step }, cause, `${name} (${step})`);
  }
});

test('W7 already signed stays held', async t => {
  const { s, p, id, parts, input } = await relayPayment(t), asked = await input();
  const stays = async (note, cause = 'grant_leased') => {
    refuses(parts(), asked, cause, note);
    assert.throws(() => transaction(parts().db, () => { parts().ops.record(id, 'payment_close_checked', {}); parts().ops.transition(id, parts().status(id), 'cancelled', {}); }), /native_payment_cancel_unproven/, `${note}: the store refuses the cancellation too`);
    assert.equal(parts().status(id), 'payment_handoff', note);
  };
  p.leaseId = await p.steps.lease(p.transfer);
  await stays('after the signature lease');
  const over = s.signTx(paymentContent(s.wallet.address, { fees: fee('17500000000') })), asks = s.node.confirms.length;
  assert.equal((await p.steps.confirm(over)).status, 403);
  assert.equal(s.node.confirms.length, asks, 'the node is not asked about a payment above the fee limit');
  await stays('after a total fee refusal');
  const confirmed = await p.steps.confirm(p.tx);
  assert.equal(confirmed.status, 200);
  await stays('after the confirmation');
  assert.equal((await p.steps.claim(p.leaseId, p.tx.hash)).status, 200);
  await stays('after the broadcast claim');
  s.node.mode = 'drop-broadcast';
  const sends = s.node.broadcasts.length;
  assert.notEqual((await p.steps.broadcast(confirmed.body)).status, 200, 'the answer to the send is lost');
  await stays('after a lost answer');
  assert.equal(s.node.broadcasts.length, sends + 1);
  assert.equal((await s.post(RPC_PATH, broadcast(confirmed.body), { capability: p.relay.capability })).status, 403);
  assert.equal(s.node.broadcasts.length, sends + 1, 'nothing is sent again');
});

const event = (type, data, at = 'end') => ({ run, one }) => {
  const last = one('SELECT max(seq) AS seq FROM operation_events').seq;
  // Two steps, because each place in the history is taken by one event only.
  if (at === 'start') for (const place of ['-seq', '1-seq']) run('UPDATE operation_events SET seq=' + place);
  run('INSERT INTO operation_events VALUES (?,?,?,?,?)', 'purchase', at === 'start' ? 1 : last + 1, 'now', type, typeof data === 'string' ? data : JSON.stringify(data));
};
const changedPayload = change => ({ run, one }) => {
  const { payload } = one('SELECT payload FROM write_coordinates'), value = JSON.parse(payload);
  change(value.content);
  run('UPDATE write_coordinates SET payload=?', JSON.stringify(value));
};
const RECORDS = [
  ['the grant is gone', 'lane_unsigned', by("DELETE FROM signed_relay_grants WHERE kind='pay'"), null, { unlinked: true }],
  ['a second pay grant exists', 'grant_differs', ({ run }) => run(`INSERT INTO signed_relay_grants (capability_hash,operation_id,account_id,wallet,kind,approved_hash,issuer,expires_at)
    SELECT ?, operation_id, account_id, wallet, kind, approved_hash, issuer, 5 FROM signed_relay_grants WHERE kind='pay'`, HASH)],
  ...[['issuer', 'claim'], ['first_signed_phase', 'signature'], ['signed_at', 0], ['approved_hash', HASH], ['account_id', 'someone-else'], ['wallet', '0x' + '9'.repeat(64)]]
    .map(([column, value]) => [`the grant has another ${column}`, 'grant_differs', by(`UPDATE signed_relay_grants SET ${column}=? WHERE kind='pay'`, value)]),
  ['the stage mark stands alone', 'admissions_broken', ({ run, one }) => run('DELETE FROM signed_relay_auth WHERE capability_hash=?', one("SELECT * FROM signed_relay_grants WHERE kind='pay'").capability_hash)],
  ['the bind row has another time', 'admissions_broken', by("UPDATE signed_relay_auth SET admitted_at=admitted_at-1 WHERE capability_hash=(SELECT capability_hash FROM signed_relay_grants WHERE kind='pay')")],
  ['the bind row has no request hash', 'admissions_broken', by("UPDATE signed_relay_auth SET request_hash='' WHERE capability_hash=(SELECT capability_hash FROM signed_relay_grants WHERE kind='pay')")],
  ['the first admission is a signature', 'admissions_broken', by("UPDATE signed_relay_auth SET phase='signature' WHERE capability_hash=(SELECT capability_hash FROM signed_relay_grants WHERE kind='pay')")],
  ['the handoff event is gone', 'history_broken', ({ run }) => { run("UPDATE operation_events SET type='other' WHERE type='payment_handoff'"); }],
  ['two handoff events exist', 'history_broken', event('payment_handoff', {})],
  ['the handoff event names another payload', 'history_broken', ({ run }) => run("UPDATE operation_events SET data=json_set(data,'$.payloadHash',?) WHERE type='payment_handoff'", HASH)],
  ...['nonceFence', 'expectedNonce'].map(name => [`the handoff event has another ${name}`, 'history_broken', ({ run }) => run(`UPDATE operation_events SET data=json_set(data,'$.${name}',9) WHERE type='payment_handoff'`)]),
  ['the history has a gap', 'history_broken', ({ run, one }) => run('INSERT INTO operation_events VALUES (?,?,?,?,?)', 'purchase', one('SELECT max(seq) AS seq FROM operation_events').seq + 2, 'now', 'note', '{}')],
  ['an event cannot be read', 'record_unreadable', event('note', '{')],
  ['an event has no data', 'history_broken', event('note', 'null')],
  ['the approval is gone', 'payment_differs', by('DELETE FROM approvals')],
  ['the approval covers other terms', 'payment_differs', by('UPDATE approvals SET terms_hash=?', HASH)],
  ['the approval has another signer', 'payment_differs', by('UPDATE approvals SET signer_address=?', '0x' + '9'.repeat(64))],
  ['the terms changed after their hash', 'terms_differ', by("UPDATE operations SET terms=json_set(terms,'$.price.amountOs','1')")],
  ['the terms cannot be read', 'record_unreadable', by("UPDATE operations SET terms='{'")],
  ['the coordinates are gone', 'payment_differs', by('DELETE FROM write_coordinates')],
  ...[['kind', 'other'], ['network', 'other'], ['from_address', '0x' + '9'.repeat(64)], ['nonce_fence', 5], ['expected_nonce', 7], ['target', '0x' + '9'.repeat(64)], ['amount_os', '1'], ['payload_hash', HASH]]
    .map(([column, value]) => [`the coordinates have another ${column}`, 'payment_differs', by(`UPDATE write_coordinates SET ${column}=?`, value)]),
  ['the saved payload changed', 'payment_differs', changedPayload(content => { content.timestamp += 1; })],
  ['the purchase moved on', 'purchase_state', by("UPDATE operations SET status='broadcast_reported'")],
  ...['reported_tx_hash', 'reported_at', 'observation', 'verified_at'].map(column => [`${column} is saved`, 'payment_evidence', by(`UPDATE write_coordinates SET ${column}=?`, HASH)]),
  ['a wallet report names a hash', 'payment_evidence', ({ run }) => run("INSERT INTO purchase_wallet_reports (operation_id,seq,report_digest,tx_hash,recorded_at) VALUES ('purchase',1,?,?,'now')", OTHER_HASH, HASH)],
  ['a used nonce is on record', 'payment_evidence', ({ run }) => run("INSERT INTO wallet_nonce_consumptions VALUES ('wallet','network',2,?,'purchase','now')", HASH)],
  ['a detached hash is in the history', 'payment_evidence', event('pointer_rejected', { txHash: HASH })],
  ['a named hash is in the history', 'payment_evidence', event('note', { hashNamed: true })],
  ['a later nonce is in the history', 'payment_evidence', event('note', { nonce: 2 })],
  ['a close mark is already there', 'payment_evidence', event('payment_close_checked', {})],
];
const INPUTS = [
  [{ network: 'other' }, 'terms_differ'], [{ chainIdentity: 'other' }, 'terms_differ'], [{ payloadHash: HASH }, 'payment_differs'], [{ nonceFence: 0 }, 'payment_differs'],
  [{ payloadDigest: HASH }, 'payload_differs'], [{ payloadDigest: HASH.toUpperCase() }, 'input_invalid'], [{ nonceFence: '1' }, 'input_invalid'], [{ step: 'other' }, 'input_invalid'],
  [{ operationId: '' }, 'input_invalid'], [{ ownEntry: undefined }, 'own_entry_differs'], [{ extra: 1 }, 'input_invalid'],
];

test('W8 incomplete records', async t => {
  const { input, open, closed, s } = await eligible(t);
  for (const [name, cause, change, patch, { unlinked } = {}] of RECORDS) {
    for (const [step, copy] of [['close', open()], ['finish', closed()]]) {
      dropGuards(copy);
      if (unlinked) copy.db.exec('PRAGMA foreign_keys = OFF');
      change(copy);
      refuses(copy, { ...input, ...patch, step }, cause, `${name} (${step})`);
    }
  }
  const control = open(), finishing = closed();
  for (const [patch, cause] of INPUTS) {
    refuses(control, { ...input, ...patch }, cause, JSON.stringify(patch));
    if (!patch.step) refuses(finishing, { ...input, ...patch, step: 'finish' }, cause, `finish ${JSON.stringify(patch)}`);
  }
  for (const value of [undefined, null, 'purchase', []]) refuses(control, value, 'input_invalid', String(value));

  // The capability of a first close: missing, or another one than the grant's.
  for (const [name, change] of [['missing', by("DELETE FROM relay_capabilities WHERE capability_hash=(SELECT capability_hash FROM signed_relay_grants WHERE kind='pay')")],
    ...[['account_id', 'someone-else'], ['operation_id', 'other'], ['wallet', '0x' + '9'.repeat(64)], ['phases', 'bind']].map(([column, value]) =>
      [`of another ${column}`, by(`UPDATE relay_capabilities SET ${column}=? WHERE capability_hash=(SELECT capability_hash FROM signed_relay_grants WHERE kind='pay')`, value)])]) {
    const copy = open();
    change(copy);
    refuses(copy, input, 'capability_differs', `the capability is ${name}`);
  }
  // Half a close is never repaired, and expiry alone is no close.
  const half = open(), expired = open();
  half.run("UPDATE signed_relay_grants SET expires_at=0 WHERE kind='pay'");
  for (const step of ['close', 'finish']) refuses(half, { ...input, step }, 'half_closed', `half a close (${step})`);
  s.clock.at += 60 * MINUTE;
  refuses(expired, { ...input, step: 'finish' }, 'not_closed', 'an expired grant is not closed');
  assert.equal(expired.closePayment(input), 'closed', 'the time that passed decides nothing');

  // The source's own entry belongs to a closed payment, and only an identical one.
  const own = ownEntry(control.db, input, s.clock.now());
  refuses(control, { ...input, ownEntry: own }, 'not_closed', 'an own entry before the first close');
  assert.equal(finishing.closePayment({ ...input, ownEntry: own }), 'closed');
  assert.equal(transaction(finishing.db, () => finishing.closePayment({ ...input, step: 'finish', ownEntry: own })), 'checked');
  for (const patch of [{ nonce: 9 }, { to: '0x' + '9'.repeat(64) }, { amountOs: '1' }, { payloadDigest: HASH }, { operationId: 'other' }, { cancelledAt: 'yesterday' }, { extra: 1 }]) {
    const cause = patch.cancelledAt ? 'record_unreadable' : 'own_entry_differs';
    for (const step of ['close', 'finish']) refuses(finishing, { ...input, step, ownEntry: { ...own, ...patch } }, cause, `${JSON.stringify(patch)} (${step})`);
  }

  // What does not count against a close.
  for (const [name, change] of [['a refusal without a hash', event('handoff_refused', { reason: 'payment_terms_cancelled', verification: null })], ['the CREATE hash before the handoff', event('protocol_agreement', { txHash: HASH }, 'start')],
    ['a wallet report without a hash', ({ run }) => run("INSERT INTO purchase_wallet_reports (operation_id,seq,report_digest,wallet_error,recorded_at) VALUES ('purchase',1,?,'stopped','now')", OTHER_HASH)],
    ['a further bind', admittedAs('bind')], ['one signature admission', admittedAs('signature')], ['the uncertain state', by("UPDATE operations SET status='payment_uncertain'")]]) {
    const copy = open();
    change(copy);
    assert.equal(copy.closePayment(input), 'closed', name);
  }

  const unread = open(), before = recordOf(unread.db);
  unread.db.exec('ALTER TABLE approvals RENAME TO hidden');
  assert.throws(() => unread.closePayment(input), held);
  assert.deepEqual(unread.causes(), ['record_unreadable']);
  unread.db.exec('ALTER TABLE hidden RENAME TO approvals');
  assert.equal(recordOf(unread.db), before);
  const path = open.file(), older = new DatabaseSync(path);
  older.exec('DROP TRIGGER native_payment_cancel_proven');
  older.close();
  assert.throws(() => openDatabase(path), { code: 'purchase_state_schema_mismatch' }, 'a store without one of the guards is not opened');
});

test('a store whose rule for a native cancellation has another text is not opened and stays as it is', async t => {
  const { open } = await eligible(t), path = open.file(), other = new DatabaseSync(path);
  const { sql } = other.prepare("SELECT sql FROM sqlite_master WHERE name='native_payment_cancel_proven'").get(), rule = 'g.confirmed_hash = c.reported_tx_hash';
  assert.equal(sql.split(rule).length, 2);
  other.exec('DROP TRIGGER native_payment_cancel_proven');
  other.exec(sql.replace(rule, "(SELECT type FROM operation_events WHERE operation_id = OLD.id ORDER BY seq DESC LIMIT 1) = 'TEST'"));
  other.close();
  const bytes = readFileSync(path);
  assert.throws(() => openDatabase(path), (error) => error.code === 'purchase_state_schema_mismatch' && error.message.includes('native_payment_cancel_proven') && /Nothing in the file was changed/.test(error.message));
  assert.deepEqual(readFileSync(path), bytes);
});

// Further admissions of the pay grant after its first bind, `offsets` in milliseconds from the time of that bind.
const furtherBinds = (offsets) => ({ run, one }) => {
  const { capability_hash: key, signed_at: at } = one("SELECT * FROM signed_relay_grants WHERE kind='pay'");
  for (const [index, offset] of offsets.entries()) run("INSERT INTO signed_relay_auth VALUES (?,?,?,'bind',?)", sha256Hex('auth ' + index), key, sha256Hex('request ' + index), at + offset);
};

test('W8 times: a clock that went back closes nothing, and the same payment closes once its time is reached again', async t => {
  const { input, open, closed, s } = await eligible(t), signedAt = s.clock.now();
  // Each copy is changed and asked at the time of the bind, then the clock alone goes back.
  const kept = open(), done = closed(), later = [open(), closed()], bindOnly = [open(), closed()], disordered = [open(), closed()];
  s.clock.at = signedAt - 1;
  refuses(kept, input, 'grant_differs', 'the grant was signed after now (close)');
  refuses(done, { ...input, step: 'finish' }, 'grant_differs', 'the grant was signed after now (finish)');
  s.clock.at = signedAt;
  for (const [index, step] of ['close', 'finish'].entries()) {
    for (const copy of [later[index], bindOnly[index], disordered[index]]) dropGuards(copy);
    furtherBinds([1])(later[index]);
    refuses(later[index], { ...input, step }, 'admissions_broken', `a further admission after now (${step})`);
    bindOnly[index].run("UPDATE signed_relay_auth SET admitted_at=admitted_at+1 WHERE capability_hash=(SELECT capability_hash FROM signed_relay_grants WHERE kind='pay')");
    refuses(bindOnly[index], { ...input, step }, 'admissions_broken', `the bind admission after now (${step})`);
    furtherBinds([-1])(disordered[index]);
    refuses(disordered[index], { ...input, step }, 'admissions_broken', `an admission before the one that precedes it (${step})`);
  }
  assert.equal(kept.closePayment(input), 'closed');
  assert.equal(transaction(done.db, () => done.closePayment({ ...input, step: 'finish' })), 'checked');
  s.clock.at = signedAt + 1;
  assert.equal(later[0].closePayment(input), 'closed', 'the admission is no longer after now');
});

test('W8 rows: sixteen admissions can be closed and seventeen cannot', async t => {
  const { input, open, closed } = await eligible(t);
  for (const [step, copy] of [['close', open], ['finish', closed]]) {
    const full = copy(), over = copy(), ask = parts => (step === 'finish' ? transaction(parts.db, () => parts.closePayment({ ...input, step })) : parts.closePayment(input));
    for (const [parts, further] of [[full, 15], [over, 16]]) {
      dropGuards(parts);
      furtherBinds(Array(further).fill(0))(parts);
    }
    assert.equal(ask(full), step === 'finish' ? 'checked' : 'closed');
    refuses(over, { ...input, step }, 'admissions_broken', `seventeen admissions (${step})`);
  }
});

// The payload is another one from the start: its hash is the same in the coordinates, the handoff event and the grant, and the
// question names that hash and its digest. Only the comparison of the content with the purchase is left to refuse it.
test('W8 content: a payload that agrees with every hash but not with the purchase closes nothing', async t => {
  const { input, open, closed } = await eligible(t);
  const consistent = async (copy, change) => {
    dropGuards(copy);
    changedPayload(change)(copy);
    const hash = sha256Hex(canonicalize(JSON.parse(copy.one('SELECT payload FROM write_coordinates').payload)));
    copy.run('UPDATE write_coordinates SET payload_hash=?', hash);
    copy.run("UPDATE operation_events SET data=json_set(data,'$.payloadHash',?) WHERE type='payment_handoff'", hash);
    copy.run("UPDATE signed_relay_grants SET approved_hash=? WHERE kind='pay'", hash);
    return closeInput(copy.db, input.operationId);
  };
  const CONTENT = [['nonce', 9], ['from', '0x' + '9'.repeat(64)], ['to', '0x' + '9'.repeat(64)], ['amount', '1']];
  for (const [step, copy] of [['close', open], ['finish', closed]]) {
    for (const [name, value] of CONTENT) {
      const parts = copy(), asked = await consistent(parts, content => { assert.notEqual(content[name], value); content[name] = value; });
      assert.notEqual(asked.payloadDigest, input.payloadDigest);
      refuses(parts, { ...asked, step }, 'payload_differs', `the content has another ${name} (${step})`);
    }
  }
  // The same change to a field that the purchase does not name is accepted, so nothing else refused the four above.
  const control = open(), asked = await consistent(control, content => { content.timestamp += 1; });
  assert.equal(control.closePayment(asked), 'closed');
});

test('the action closes once, only in a transaction of its own, and logs causes without any value of the purchase', async t => {
  const { input, open, s, p } = await eligible(t, { signature: true }), copy = open(), { db, closePayment } = copy;
  assert.ok(Object.isFrozen(closePayment));
  assert.throws(() => transaction(db, () => closePayment(input)), held, 'a close inside another transaction could still roll back');
  assert.throws(() => closePayment({ ...input, step: 'finish' }), held, 'a finish belongs to the status transaction');
  assert.deepEqual(copy.causes(), ['transaction_misplaced', 'transaction_misplaced']);
  assert.throws(() => transaction(db, () => closePayment({ ...input, step: 'finish' })), held);
  const grants = () => copy.all('SELECT * FROM signed_relay_grants').map(row => ({ ...row })), capabilities = () => copy.all('SELECT * FROM relay_capabilities').map(row => row.capability_hash), before = grants();
  const key = p.relay.capabilityHash, shown = capabilities();
  assert.ok(shown.includes(key));
  assert.equal(closePayment(input), 'closed');
  assert.deepEqual(grants(), before.map(row => (row.capability_hash === key ? { ...row, expires_at: 0 } : row)), 'only the expiry of the one pay grant changed');
  assert.deepEqual(capabilities(), shown.filter(hash => hash !== key), 'only its capability is gone');
  const closed = recordOf(db);
  assert.equal(closePayment(input), 'closed');
  assert.equal(transaction(db, () => closePayment({ ...input, step: 'finish' })), 'checked');
  assert.equal(recordOf(db), closed);

  // A write that is refused half way takes the first one back.
  const torn = open(), text = recordOf(torn.db);
  torn.db.exec("CREATE TRIGGER keep BEFORE DELETE ON relay_capabilities BEGIN SELECT RAISE(ABORT, 'kept'); END");
  assert.throws(() => torn.closePayment(input), held);
  torn.db.exec('DROP TRIGGER keep');
  assert.equal(recordOf(torn.db), text);
  const lines = [...copy.logger.lines, ...torn.logger.lines].join('\n');
  for (const secret of [p.relay.capability, key, s.wallet.address, input.payloadHash, input.payloadDigest, input.accountId, 'kept']) assert.ok(!lines.includes(secret));
  for (const name of ['db', 'accounts', 'recovery', 'binding', 'signedLane', 'now', 'log']) {
    const { accounts, rows, signedLane, logger } = copy, given = { db, accounts, recovery: rows, binding: () => HASH, signedLane, now: Date.now, log: logger };
    assert.equal(typeof createPaymentClose(given), 'function');
    assert.throws(() => createPaymentClose({ ...given, [name]: null }), { name: 'TypeError', message: 'payment_close_input_invalid' });
  }
});

test('W14 neighbours keep their own rights', async t => {
  const { s, id, p, parts, input: ask } = await relayPayment(t), { db } = s.w, now = s.clock.now, { accounts } = parts();
  const input = await ask(), admission = admissionOver(db, { accounts, now });
  // The same wallet's other purchase and another wallet's purchase, each stopped after its own bind.
  const same = await otherBuyer({ db, id: 'same-wallet', accountId: input.accountId, wallet: s.wallet, now, network: input.network, admission }), other = await otherBuyer({ db, now, network: input.network, admission });
  payGrant({ db, admission, now }, same).bind();
  const theirs = payGrant({ db, admission, now }, other);
  refuses(parts(), input, 'lane_unsigned', 'another purchase of the wallet lends no bind');
  await p.steps.bind();
  refuses(parts(), { ...input, operationId: same.id }, 'recovery_row_unusable', 'the proof of one purchase closes no other');
  const others = () => ['relay_capabilities', 'signed_relay_grants', 'signed_relay_auth', 'agreement_create_deliveries', 'agreement_create_events', 'wallet_nonce_consumptions']
    .map(table => parts().all('SELECT * FROM ' + table).filter(row => row.capability_hash !== p.relay.capabilityHash));
  const rowsBefore = others(), journal = JSON.stringify(await s.w.journal.entries());
  theirs.bind();
  theirs.signature(other.transfer);
  theirs.lease('cd'.repeat(16));
  assert.ok(parts().grant(OTHER_ID).lease_hash, 'another wallet goes on paying while this one is held');
  const during = others();
  assert.notDeepEqual(during, rowsBefore);
  assert.equal(parts().closePayment(input), 'closed');
  assert.equal(endCancelled(parts(), input).status, 'cancelled');
  assert.deepEqual(others(), during, 'the CREATE, the other grants and their capabilities are as they were');
  assert.equal(JSON.stringify(await s.w.journal.entries()), journal, 'the wallet journal is untouched');
  assert.deepEqual([parts().status(same.id), parts().status(other.id)], ['payment_handoff', 'payment_handoff']);
  assert.equal(parts().one("SELECT count(*) AS n FROM relay_capabilities WHERE operation_id=?", id).n, 1, 'the CREATE capability stays');
});

test('the store keeps a signed payment\'s grant, whoever writes', async t => {
  const { before: unsigned, open, closed, input } = await eligible(t), id = input.operationId;
  const columns = 'capability_hash,operation_id,account_id,wallet,kind,approved_hash,issuer,expires_at,lane_stage,first_signed_phase,signed_at', pay = "WHERE kind='pay'";
  const again = (hash, operation, stage = "'signed','bind',1") => `(${columns}) SELECT '${hash}', ${operation}, account_id, wallet, kind, approved_hash, issuer, 5, ${stage} FROM signed_relay_grants ${pay}`;
  const key = open().grant(id).capability_hash, capability = (hash, operation) => `INTO relay_capabilities VALUES ('${hash}','a','${operation}','w','bind','2099','now')`;
  const fixed = /signed payment holder (is fixed|cannot close)/, one = /UNIQUE constraint failed/, shut = /signed_payment_closed|UNIQUE constraint failed/;
  const table = [
    // The signed grant before its close.
    [open, one, `INSERT OR REPLACE INTO signed_relay_grants ${again(key, 'operation_id')}`], [open, one, `INSERT OR REPLACE INTO signed_relay_grants ${again(key, "'elsewhere'", "'unsigned',null,null")}`],
    [open, one, `INSERT OR REPLACE INTO signed_relay_grants ${again(HASH, 'operation_id')}`], [open, one, `UPDATE OR REPLACE signed_relay_grants SET capability_hash='${key}' WHERE kind='create'`],
    [open, one, `UPDATE OR REPLACE signed_relay_grants SET kind='pay' WHERE kind='create'`], [open, fixed, `DELETE FROM signed_relay_grants ${pay}`],
    [open, fixed, `UPDATE signed_relay_grants SET lane_stage='unsigned', first_signed_phase=NULL, signed_at=NULL ${pay}`],
    ...['capability_hash', 'operation_id', 'account_id', 'wallet', 'approved_hash', 'signed_at'].map(column => [open, fixed, `UPDATE signed_relay_grants SET ${column}='${HASH}' ${pay}`]),
    [open, fixed, `UPDATE signed_relay_grants SET kind='create' ${pay}`], [open, fixed, `UPDATE signed_relay_grants SET issuer='claim' ${pay}`], [open, fixed, `UPDATE signed_relay_grants SET first_signed_phase='signature' ${pay}`],
    // A saved lease or confirmation, which also keeps the grant from closing.
    ...['lease_hash', 'confirmed_hash', 'confirmed_canonical_hash'].flatMap(column => [
      [open, fixed, `UPDATE signed_relay_grants SET ${column}=NULL ${pay}`, `UPDATE signed_relay_grants SET ${column}='${HASH}' ${pay}`],
      [open, fixed, `UPDATE signed_relay_grants SET ${column}='${OTHER_HASH}' ${pay}`, `UPDATE signed_relay_grants SET ${column}='${HASH}' ${pay}`],
      [open, /cannot close/, `UPDATE signed_relay_grants SET expires_at=0 ${pay}`, `UPDATE signed_relay_grants SET ${column}='${HASH}' ${pay}`]]),
    [open, shut, `INSERT INTO signed_relay_grants (capability_hash,operation_id,account_id,wallet,kind,approved_hash,issuer,expires_at) VALUES ('${HASH}','elsewhere','a','w','pay','h','handoff',0)`],
    // The closed grant.
    ...['expires_at=9', "lease_hash='x'", "confirmed_hash='x'", 'expires_at=0'].map(set => [closed, fixed, `UPDATE signed_relay_grants SET ${set} ${pay}`]),
    [closed, fixed, `DELETE FROM signed_relay_grants ${pay}`], [closed, shut, `INSERT ${capability(HASH, id)}`], [closed, shut, `INSERT OR REPLACE ${capability(key, 'elsewhere')}`],
    [closed, shut, `UPDATE relay_capabilities SET capability_hash='${key}'`], [closed, shut, `UPDATE relay_capabilities SET operation_id='${id}'`],
    [closed, shut, `INSERT INTO signed_relay_grants ${again(HASH, 'operation_id', "'unsigned',null,null")}`], [closed, shut, `INSERT OR REPLACE INTO signed_relay_grants ${again(HASH, 'operation_id')}`],
    // A grant that no request signed cannot pass for a closed one.
    [() => unsigned, /cannot close/, `UPDATE signed_relay_grants SET expires_at=0 ${pay}`],
    [() => unsigned, /cannot close/, `UPDATE signed_relay_grants SET expires_at=0, lane_stage='signed', first_signed_phase='bind', signed_at=1 ${pay}`],
  ];
  for (const [from, message, sql, first] of table) {
    const copy = from();
    if (first) copy.db.exec(first);
    const before = recordOf(copy.db);
    assert.throws(() => copy.db.exec(sql), message, sql);
    assert.equal(recordOf(copy.db), before, sql);
  }
  // A neighbour's rows are free.
  const copy = closed();
  for (const sql of [`INSERT ${capability(HASH, 'elsewhere')}`, `INSERT INTO signed_relay_grants ${again(OTHER_HASH, "'elsewhere'", "'unsigned',null,null")}`, "UPDATE signed_relay_grants SET lease_hash='x' WHERE operation_id='elsewhere'",
    "UPDATE signed_relay_grants SET approved_hash='x' WHERE kind='create'", "DELETE FROM signed_relay_grants WHERE operation_id='elsewhere'"]) assert.doesNotThrow(() => copy.db.exec(sql), sql);
});

test('the store lets a native payment end as cancelled only with its proof', async t => {
  const { before, open, closed, input } = await eligible(t), id = input.operationId;
  const cancels = (copy) => copy.db.exec("UPDATE operations SET status='cancelled' WHERE id='purchase'");
  const mark = (copy, type = 'payment_close_checked') => copy.ops.record(id, type, {});
  const fresh = copies(t, before.db, { now: () => 0 });
  function refusedFrom(copy, note) {
    const text = recordOf(copy.db);
    assert.throws(() => cancels(copy), /native_payment_cancel_unproven|malformed JSON/, note);
    assert.equal(recordOf(copy.db), text, note);
  }
  const passes = (copy, note) => { assert.doesNotThrow(() => cancels(copy), note); assert.equal(copy.status(id), 'cancelled', note); };

  passes(fresh(), 'an intact payment that no request signed');
  for (const sql of ['DELETE FROM write_coordinates', "UPDATE write_coordinates SET kind='other'", "UPDATE write_coordinates SET target='other'", "UPDATE write_coordinates SET amount_os='1'", "UPDATE write_coordinates SET payload_hash='other'",
    "UPDATE write_coordinates SET from_address='other'", "UPDATE write_coordinates SET reported_tx_hash='h'", "UPDATE write_coordinates SET observation='{}'", "UPDATE write_coordinates SET verified_at='now'", "DELETE FROM signed_relay_grants WHERE kind='pay'",
    "UPDATE write_coordinates SET from_address='other'; UPDATE signed_relay_grants SET wallet='other' WHERE kind='pay'",
    ...['account_id', 'wallet', 'approved_hash', 'lease_hash', 'confirmed_hash', 'confirmed_canonical_hash'].map(column => `UPDATE signed_relay_grants SET ${column}='other' WHERE kind='pay'`)]) {
    for (const status of ['payment_handoff', 'payment_uncertain']) {
      const copy = fresh();
      copy.db.exec(`UPDATE operations SET status='${status}'`);
      copy.db.exec(sql);
      refusedFrom(copy, `${sql} (${status})`);
    }
  }

  const signed = open();
  refusedFrom(signed, 'a signed payment');
  mark(signed);
  refusedFrom(signed, 'a signed payment that was never closed, with the mark');
  signed.run('DELETE FROM relay_capabilities');
  refusedFrom(signed, 'nor without its capability');
  signed.db.exec("UPDATE operations SET status='approved'");
  refusedFrom(signed, 'a signed payment by way of another state');

  const shut = closed();
  refusedFrom(shut, 'a closed payment without the mark');
  mark(shut);
  shut.ops.record(id, 'note', {});
  refusedFrom(shut, 'a mark that is not the latest event');
  mark(shut, 'payment_failure_checked');
  refusedFrom(shut, 'an event that no proof asks for');
  mark(shut);
  passes(shut, 'a closed payment with the mark as its latest event');
  for (const sql of ["UPDATE write_coordinates SET reported_tx_hash='h'", "UPDATE write_coordinates SET observation='{}'", 'DELETE FROM write_coordinates']) {
    const copy = closed();
    mark(copy);
    copy.db.exec(sql);
    refusedFrom(copy, `closed and marked, then ${sql}`);
  }
  const back = closed();
  mark(back);
  back.db.exec('DROP TRIGGER closed_payment_capability_insert');
  back.run("INSERT INTO relay_capabilities VALUES (?,'a','purchase','w','bind','2099','now')", back.grant(id).capability_hash);
  refusedFrom(back, 'a closed payment whose capability is there');

  // A payment that failed on chain has a proof of its own: the reported transaction is the one that its grant confirmed.
  const proof = failureProof(HASH, input.nonceFence + 1);
  const failure = (hash = HASH, status = 'failed') => `UPDATE write_coordinates SET reported_tx_hash='${HASH}', observation='${JSON.stringify({ ...proof, txHash: hash, txStatus: status })}'`;
  const confirmed = (hash = HASH, kind = 'pay') => `UPDATE signed_relay_grants SET confirmed_hash='${hash}', confirmed_canonical_hash='${hash}' WHERE kind='${kind}'`;
  const changed = (...statements) => {
    const copy = open();
    for (const sql of statements) assert.equal(copy.run(sql).changes, 1, sql);
    return copy;
  };
  const checked = copy => {
    copy.ops.record(id, 'payment_failure_checked', proof);
    return copy;
  };
  for (const [note, ...statements] of [['another hash', confirmed(), failure(OTHER_HASH)], ['another state', confirmed(), failure(HASH, 'confirmed')], ['no state', confirmed(), failure(HASH, null)],
    ['a late hash alone', confirmed(), `UPDATE write_coordinates SET reported_tx_hash='${HASH}'`], ['an unreadable observation', confirmed(), `UPDATE write_coordinates SET reported_tx_hash='${HASH}', observation='{'`],
    ['no confirmed hash', failure()], ['an empty confirmed hash', confirmed(''), failure()], ['another confirmed hash', confirmed(OTHER_HASH), failure()], ['a confirmed hash in capital letters', confirmed(HASH.toUpperCase()), failure()],
    ['the confirmed hash of its Agreement request alone', confirmed(HASH, 'create'), failure()], ['a verified settlement', confirmed(), failure(), "UPDATE write_coordinates SET verified_at='now'"]]) {
    refusedFrom(checked(changed(...statements)), `a failed payment with ${note}`);
  }
  const named = checked(changed(failure()));
  refusedFrom(named, 'a failed payment with an event in place of its confirmed hash');
  refusedFrom(checked(changed(confirmed())), 'a confirmed payment that nobody reported');
  const unsigned = fresh();
  for (const sql of [confirmed(), failure()]) assert.equal(unsigned.run(sql).changes, 1, sql);
  refusedFrom(checked(unsigned), 'a failed payment with a confirmed hash on a grant that no request signed');
  refusedFrom(checked(changed(confirmed(), failure())), 'a confirmation needs its admissions');
  const reported = changed(confirmed(), failure());
  reported.run("UPDATE signed_relay_grants SET lease_hash=? WHERE kind='pay'", HASH);
  for (const phase of ['signature', 'confirmTx']) reported.run(`INSERT INTO signed_relay_auth
    SELECT ?,capability_hash,approved_hash,?,signed_at FROM signed_relay_grants WHERE kind='pay'`, sha256Hex(phase), phase);
  passes(checked(reported), 'a failed payment whose grant confirmed the reported transaction');

  // Purchases without a native payment, and other endings, are as before.
  const plain = fresh();
  plain.db.exec("UPDATE operations SET terms=json_remove(terms,'$.protocol.profile'); DELETE FROM write_coordinates");
  passes(plain, 'a purchase of another profile');
  const early = fresh();
  early.db.exec("UPDATE operations SET status='approved'; DELETE FROM write_coordinates");
  passes(early, 'a purchase before its handoff');
  const closedNow = open();
  assert.doesNotThrow(() => closedNow.db.exec("UPDATE operations SET status='payment_failed'"), 'another ending');
  assert.equal((await closeInput(closedNow.db, id)).operationId, id);
});

test('the active composition always has the close, and refuses every purchase action without it', async t => {
  const world = await switchOnHarness(t), { h, node, origins } = world, user = await linkedUser(h), given = [], warned = [];
  const preflight = await preflightSwitchOn({ config: h.config }), logger = { info() {}, warn: (name, fields) => warned.push([name, fields]) };
  async function composed(paymentCloseFactory) {
    const sdk = await composeSdkPurchasesOn({ config: h.config, db: h.app.db, ...h.app.services, paymentCloseFactory, fetchImpl: routedFetch(node, origins), now: Date.now, logger, stopped: () => false, preflight });
    t.after(() => sdk.close());
    return sdk;
  }
  const sdk = await composed(parts => { given.push(parts); return createPaymentClose(parts); }), [parts] = given;
  assert.deepEqual([given.length, Object.keys(parts).sort()], [1, ['accounts', 'binding', 'db', 'log', 'now', 'recovery', 'signedLane']]);
  assert.equal(parts.binding(), sdk.currentBindingDigest());
  assert.equal(parts.signedLane(lane('unknown')), 'unknown');
  assert.ok(!JSON.stringify(Object.keys(sdk)).includes('closePayment'), 'no member of the composition offers it');
  const unavailable = { name: 'OperationError', code: 'not_configured' };
  await assert.rejects(sdk.purchases.prepare(prepareArgs(h, user)), error => error.code !== unavailable.code);
  for (const factory of [() => { throw new TypeError('payment_close_input_invalid'); }, parts => createPaymentClose({ ...parts, signedLane: null }), () => null]) {
    const without = await composed(factory), reads = node.reads.length;
    await assert.rejects(without.purchases.prepare(prepareArgs(h, user)), unavailable);
    await assert.rejects(without.purchases.cancel({ accountId: user.accountId, operationId: 'unknown' }), unavailable);
    assert.equal(node.reads.length, reads, 'nothing was read for it');
  }
  assert.deepEqual(warned.filter(([name]) => name === 'payment_close_unavailable').map(([, { cause }]) => cause), ['TypeError', 'TypeError', 'TypeError']);
});

// The digests this file compares are the client's own, over the content the wallet would sign.
test('the closing question carries the client\'s own digests', async t => {
  const { s, p, input } = await relayPayment(t), asked = await input(), { payload } = s.w.db.prepare('SELECT payload FROM write_coordinates').get();
  assert.equal(asked.payloadHash, sha256Hex(canonicalize(JSON.parse(payload))));
  assert.equal(asked.payloadDigest, p.transfer.payloadDigest, 'the digest that the wallet names in its signature request');
  assert.equal(closeParts(s.w.db, { now: s.clock.now }).grant('purchase').approved_hash, asked.payloadHash);
});
