// Payments that stopped before signing, for the tests of `closePayment`. `stoppedPayment` is a purchase of the installed client's
// own service, whose approval, handoff and pay grant the production code wrote. `relayPayment` is a payment behind the mounted
// signed relay, for the steps after a signature. The closing action is built as the server's composition builds it.
import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { canonicalize, contentHash, sha256Hex } from '@kynesyslabs/dacs';
import { TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
import * as client from '@kynesyslabs/dacs-client';
import { createAccountService } from '../../src/accounts.mjs';
import { createOperationStore } from '../../src/operations.mjs';
import { createRecoveryRows } from '../../src/sdk/purchase-recovery.mjs';
import { AGREEMENT_PROFILE } from '../../src/sdk/purchase-hold.mjs';
import { openDatabase, transaction } from '../../src/store/database.mjs';
import { createRelayAccess, RELAY_PHASES } from '../../src/wallet/relay-access.mjs';
import { createPaymentClose, createSignedLaneReader, createSignedRelayAdmission } from '../../src/wallet/signed-relay-admission.mjs';
import { createEphemeralWallet } from '../fixtures/wallet.mjs';
import { emptyJournalOf } from './empty-journal.mjs';
import { openInstalledPurchases } from './installed-purchases.mjs';
import { recordingLogger, seedPurchase } from './relay-world.mjs';
import { saveSessionEnd } from './session-end.mjs';
import { payable, sendCreate, signedWorld } from './signed-relay-world.mjs';

// The client's payload digest a signature request names; the package does not export it.
const { nativePayloadDigest } = await import(new URL('../../node_modules/@kynesyslabs/dacs-client/src/wallet/payload-helpers.mjs', import.meta.url));
export const BINDING_DIGEST = 'b1'.repeat(32), MINUTE = 60_000;
export const OTHER_ID = 'other-purchase', OTHER_ACCOUNT = 'other-buyer';

/** The stores and the closing action over `db`, as the composition builds them. `state.binding` is the startup binding digest. */
export function closeParts(db, { now, state = { binding: BINDING_DIGEST } }) {
  const accounts = createAccountService({ db, builtinIssuer: 'https://test.invalid', now }), rows = createRecoveryRows({ db, now }), signedLane = createSignedLaneReader({ db, now });
  const ops = createOperationStore({ db, handoffSecret: 'TEST-only-delivery'.repeat(2), now }), logger = recordingLogger();
  const closePayment = createPaymentClose({ db, accounts, recovery: rows, binding: () => state.binding, signedLane, now, log: logger });
  const one = (sql, ...args) => db.prepare(sql).get(...args), all = (sql, ...args) => db.prepare(sql).all(...args);
  return { db, accounts, rows, signedLane, ops, logger, state, closePayment, one, all, run: (sql, ...args) => db.prepare(sql).run(...args),
    grant: id => one("SELECT * FROM signed_relay_grants WHERE operation_id=? AND kind='pay'", id), status: id => one('SELECT status FROM operations WHERE id=?', id).status,
    causes: () => logger.lines.map(line => JSON.parse(line).fields.cause) };
}

/** What the client asks with for the purchase `id`: every value from its saved payment. */
export async function closeInput(db, id) {
  const { account_id: accountId, terms: text } = db.prepare('SELECT * FROM operations WHERE id=?').get(id), terms = JSON.parse(text);
  const row = db.prepare('SELECT * FROM write_coordinates WHERE operation_id=?').get(id);
  return { step: 'close', operationId: id, accountId, payer: terms.buyer.wallet, network: terms.network, chainIdentity: terms.domain.chainIdentity,
    payloadHash: row.payload_hash, payloadDigest: await nativePayloadDigest(JSON.parse(row.payload).content), nonceFence: row.nonce_fence, ownEntry: null };
}

/** The source journal's own cancellation entry for `input`, in the client's form. */
export function ownEntry(db, input, at) {
  const row = db.prepare('SELECT * FROM write_coordinates WHERE operation_id=?').get(input.operationId);
  return { nonce: row.expected_nonce, to: row.target, amountOs: row.amount_os, payloadDigest: input.payloadDigest, operationId: input.operationId, cancelledAt: new Date(at).toISOString() };
}

/** The status transaction that follows a close: the action's own check, its marker event and the transition, all or nothing. */
export function endCancelled({ db, ops, closePayment, status }, input) {
  const id = input.operationId;
  return transaction(db, () => {
    assert.equal(closePayment({ ...input, step: 'finish' }), 'checked');
    const { payloadHash, nonceFence } = input;
    ops.record(id, 'payment_close_checked', { payloadHash, nonceFence });
    return ops.transition(id, status(id), 'cancelled', { data: { reason: 'the payment stopped before signing', nonceFence } });
  });
}

/** Every row that a close or a cancellation may touch, as one text. */
export const recordOf = db => JSON.stringify(['operations', 'operation_events', 'write_coordinates', 'approvals', 'relay_capabilities', 'signed_relay_grants', 'signed_relay_auth',
  'purchase_session_recovery', 'agreement_create_deliveries', 'agreement_create_events'].map(table => db.prepare('SELECT * FROM ' + table).all()));

/**
 * Saves what `db` holds now. Each call of the returned function gives `closeParts` over a new store in memory with those rows,
 * opened as the server opens one, and `file()` the path of a copy on disk.
 */
export function copies(t, db, { now }) {
  const dir = mkdtempSync(join(tmpdir(), 'payment-close-')), saved = join(dir, 'saved.sqlite'), opened = [];
  t.after(() => { for (const copy of opened) copy.close(); rmSync(dir, { recursive: true, force: true }); });
  db.exec(`VACUUM INTO '${saved}'`);
  function load() {
    const copy = openDatabase(':memory:'), named = type => copy.prepare('SELECT name, sql FROM sqlite_schema WHERE type=?').all(type), triggers = named('trigger');
    opened.push(copy);
    // The rows go in as they were saved, so the store's guards stand aside for the copying alone.
    copy.exec(`PRAGMA foreign_keys = OFF; ATTACH '${saved}' AS saved; DELETE FROM meta;`);
    for (const { name } of triggers) copy.exec(`DROP TRIGGER ${name}`);
    for (const { name } of named('table')) copy.exec(`INSERT INTO main.${name} SELECT * FROM saved.${name} ORDER BY rowid`);
    for (const { sql } of triggers) copy.exec(sql);
    copy.exec('DETACH saved; PRAGMA foreign_keys = ON;');
    return closeParts(copy, { now });
  }
  return Object.assign(load, { file() { const path = join(dir, 'file.sqlite'); copyFileSync(saved, path); return path; } });
}

// Signed relay requests of one wallet, each with its own authentication time, before the times that the mounted relay's requests use.
// `lane()` gives the admission and access of the moment.
function requests({ wallet, now, lane }) {
  let tick = -MINUTE;
  const send = (body) => {
    const { admission, access } = lane();
    const identity = 'ed25519:' + wallet.address, timestamp = String(now() + ++tick);
    return admission.admitBinding({ access, body, rawBody: JSON.stringify(body), headers: { identity, timestamp, signature: wallet.signHex(sha256Hex(identity + ':' + timestamp)) } });
  };
  return { send, bind: () => send({ phase: 'bind', address: wallet.address }),
    signature: transfer => send({ phase: 'signature', address: wallet.address, binding: {}, transfer }),
    lease(leaseId) { const { admission, access } = lane(); admission.recordLease({ access, leaseId }); } };
}

/** Another buyer's purchase in the same store, in its payment handoff with a pay grant of its own. Its relay requests are real. */
export async function otherBuyer({ db, id = OTHER_ID, accountId = OTHER_ACCOUNT, wallet = createEphemeralWallet(), now, network, admission = null }) {
  const at = new Date(now()).toISOString(), payee = '0x' + '7'.repeat(64), amountOs = '3000000000';
  const approvalExpiresAt = seedPurchase(db, { operationId: id, accountId, wallet: wallet.address, handoffExpiresAt: now() + 60 * MINUTE });
  const terms = { approvalExpiresAt, buyer: { accountId, wallet: wallet.address }, seller: { payee }, price: { amountOs }, network }, termsHash = contentHash(terms);
  const content = { type: 'native', from: wallet.address, to: payee, amount: amountOs, data: ['native', { nativeOperation: 'send', args: [payee, amountOs] }], nonce: 1, timestamp: now() };
  const payload = JSON.stringify({ content, signature: null, hash: '', status: '', blockNumber: null });
  const run = (sql, ...args) => db.prepare(sql).run(...args);
  run('UPDATE operations SET terms=?, terms_hash=? WHERE id=?', JSON.stringify(terms), termsHash, id);
  run("INSERT OR IGNORE INTO wallets VALUES (?, ?, 'ed25519', ?, ?)", wallet.address, accountId, at, 'link-' + id);
  run("INSERT INTO challenges VALUES (?,?,'approve',null,'{}','approval',?,?,null,null)", 'approve-' + id, 'nonce-' + id, at, at);
  run('INSERT INTO approvals VALUES (?,?,?,?,?,?,?)', 'approval-' + id, id, 'approve-' + id, wallet.address, termsHash, 'fixture', at);
  // As the handoff route does: the proof is taken for the saved purchase, just before its payment is handed out.
  run("UPDATE operations SET status='approved' WHERE id=?", id);
  saveSessionEnd(db, id);
  const proof = admission?.preparePaymentGrant({ operationId: id });
  run("UPDATE operations SET status='payment_handoff' WHERE id=?", id);
  run(`INSERT INTO write_coordinates (operation_id,kind,network,from_address,nonce_fence,expected_nonce,target,amount_os,payload,payload_hash,saved_at)
    VALUES (?,'dem-transfer',?,?,0,1,?,?,?,?,?)`, id, network, wallet.address, payee, amountOs, payload, sha256Hex(canonicalize(JSON.parse(payload))), at);
  createOperationStore({ db, handoffSecret: 'TEST-only-delivery'.repeat(2), now }).record(id, 'payment_handoff', { nonceFence: 0, expectedNonce: 1, payloadHash: sha256Hex(canonicalize(JSON.parse(payload))) });
  const transfer = { nonce: 1, to: payee, amountOs, payloadDigest: await nativePayloadDigest(content) };
  return { id, accountId, wallet, transfer, proof };
}

/** The pay grant of the purchase `id` as the handoff route issues it, and that wallet's relay requests on it. */
export function payGrant({ db, admission, now }, { id, wallet, proof }) {
  const relayAccess = createRelayAccess({ db, now }), relay = transaction(db, () => {
    const minted = relayAccess.mint({ operationId: id, phases: RELAY_PHASES });
    admission.grantPayment({ operationId: id, relay: minted, proof });
    return minted;
  });
  const access = relayAccess.admit({ presented: relay.capability, wallet: wallet.address, phase: 'bind' });
  return { relay, ...requests({ wallet, now, lane: () => ({ admission, access }) }) };
}

/** A signed relay admission over `db` alone, for requests that end before the relay's transport. */
export function admissionOver(db, { accounts, now, stopped = () => false }) {
  return createSignedRelayAdmission({ db, relayAccess: createRelayAccess({ db, now }), accounts, delivery: { effectAuthority: () => ({ ok: false }), events: () => [] },
    signedLane: createSignedLaneReader({ db, now }), registeredNativeTransport: {}, journalOf: emptyJournalOf, currentBinding: () => ({ current: false }), stopped, clientNamespace: client,
    feeCeilingOs: client.PAID_WRITE_FEE_CEILING_OS, now });
}

/**
 * A payment of the installed client that was approved and handed over, with the wallet's requests on its pay grant: `bind()`,
 * `signature()` and `lease(id)`. `parts()` returns the stores and the closing action over the open database, `input()` the
 * client's question about this payment, and `reopen()` restarts the service over the same files.
 */
export async function stoppedPayment(t, options = {}) {
  const world = await openInstalledPurchases(t, options), { purchase, second, opened, clock, buyer } = world, now = clock.now, state = { binding: BINDING_DIGEST };
  // The helper saves both purchases with a fixture terms hash; the client's own prepare hashes the terms it saves.
  for (const { id } of [purchase, second]) opened.db.prepare('UPDATE operations SET terms_hash=? WHERE id=?').run(contentHash(opened.ops.get('buyer', id).terms), id);
  const parts = () => closeParts(opened.db, { now, state });
  const { accounts, rows } = parts();
  rows.create({ operationId: purchase.id, accountId: 'buyer', wallet: buyer.address, accounts, currentBindingDigest: () => state.binding });
  await purchase.submit();
  const { operation, payload, relay } = await purchase.approve();
  assert.equal(operation.status, 'payment_handoff');
  // The lane reader uses the real time. The wallet's requests start once that has reached the test clock.
  await wait(Math.max(0, clock.at - Date.now()));
  const { content } = payload, transfer = { nonce: content.nonce, to: content.to, amountOs: opened.coordinates.get(purchase.id).amountOs, payloadDigest: await nativePayloadDigest(content) };
  const access = () => opened.world.relayAccess.admit({ presented: relay.capability, wallet: buyer.address, phase: 'bind' });
  const lane = requests({ wallet: buyer, now, lane: () => ({ admission: opened.admission, access: access() }) });
  return Object.assign(world, { id: purchase.id, payload, relay, transfer, parts, access, bind: lane.bind, signature: () => lane.signature(transfer), lease: lane.lease,
    input: () => closeInput(opened.db, purchase.id) });
}

/**
 * A payment behind the mounted signed relay after a real Agreement CREATE. The relay's fixture purchase gets the parts a native
 * purchase has: its domain and profile, the terms' own hash and its recovery row.
 */
export async function relayPayment(t) {
  const s = await signedWorld(t), create = await sendCreate(s), p = await payable(s, create);
  return { s, p, ...prepareRelayClose(s) };
}

export function prepareRelayClose(s) {
  const { db } = s.w, id = 'purchase';
  const { terms: text } = db.prepare('SELECT terms FROM operations WHERE id=?').get(id);
  const terms = JSON.parse(text), full = { ...terms, domain: { network: terms.network, mode: 'public-chain-read', chainIdentity: TP1_APPROVED_IDENTITY_RECORD.chainIdentity },
    protocol: { ...terms.protocol, profile: AGREEMENT_PROFILE } };
  for (const [table, key] of [['operations', 'id'], ['approvals', 'operation_id']]) db.prepare(`UPDATE ${table} SET terms_hash=? WHERE ${key}=?`).run(contentHash(full), id);
  db.prepare('UPDATE operations SET terms=? WHERE id=?').run(JSON.stringify(full), id);
  const state = { binding: BINDING_DIGEST }, parts = () => closeParts(s.w.db, { now: s.clock.now, state }), { accounts, rows } = parts();
  rows.create({ operationId: id, accountId: 'acct-relay', wallet: s.wallet.address, accounts, currentBindingDigest: () => state.binding });
  return { id, parts, input: () => closeInput(s.w.db, id) };
}
