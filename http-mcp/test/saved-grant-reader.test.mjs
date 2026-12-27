// One reader gives the saved grant of a lane to the lease return and to the restart cancel of a confirmed payment. Each state of the
// grants table is asked of all of them. The table has no triggers here, so the answers come from the readers alone.
import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { openDatabase } from '../src/store/database.mjs';
import { createRestartPaymentCancel } from '../src/sdk/restart-payment-cancel.mjs';
import { createLeaseReturn, leaseNeverUsed } from '../src/wallet/lease-return.mjs';
import * as record from '../src/wallet/relay-record.mjs';
import { ID, KEY, PAYEE, WALLET, saveAdmissions, saveEvents, saveGrant, savePurchase } from './helpers/cancel-record-cases.mjs';

const ASK = { accountId: 'acct-relay', operationId: ID, kind: 'pay' }, LEASE = 'a'.repeat(64), HASH = 'c'.repeat(64), CHAIN = 'e'.repeat(64);
const SIGNED = { lane_stage: 'signed', first_signed_phase: 'bind', signed_at: 1 }, LEASED = { ...SIGNED, lease_hash: LEASE };
const BACK = { ...LEASED, given_back_at: 5, expires_at: 5 }, ENDED = { ...BACK, lease_ended_at: 6 };
const CONFIRMED = { ...LEASED, confirmed_hash: HASH, confirmed_canonical_hash: HASH }, SENT = ['bind', 'signature', 'confirmTx', 'broadcast', 'broadcastTx'];
const UNREADABLE = { back: { givenBack: false, reason: 'grant-unreadable' }, end: { ended: false, reason: 'grant-unreadable' } };
const GIVEN = { givenBack: true }, OPEN = { ended: false, reason: 'not-given-back' };

/** A handed-out payment with the rows `grants`, and the admissions `phases` of the first one. */
function saved(t, grants, phases = []) {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  savePurchase(db);
  saveEvents(db, ['created', 'payment_handoff']);
  for (const { name } of db.prepare("SELECT name FROM sqlite_schema WHERE type='trigger' AND tbl_name IN ('signed_relay_grants','signed_relay_auth')").all()) db.exec(`DROP TRIGGER ${name}`);
  for (const grant of grants) saveGrant(db, { expires_at: 9_000_000_000_000, ...grant });
  if (grants.length) saveAdmissions(db, phases, grants[0].capability_hash);
  return db;
}
const rows = db => db.prepare('SELECT * FROM signed_relay_grants ORDER BY rowid').all().map(row => ({ ...row }));

/** What the lease return answers for one state. Each question gets its own store, so no answer depends on an earlier one. */
async function answers(t, grants, phases) {
  const asked = [], client = async input => { asked.push(input); return { ended: true }; };
  const first = saved(t, grants, phases), second = saved(t, grants, phases), before = rows(first);
  const back = createLeaseReturn({ db: first, giveBackLease: client }).giveBack(ASK), end = await createLeaseReturn({ db: second, giveBackLease: client }).endLease(ASK);
  return { neverUsed: leaseNeverUsed(saved(t, grants, phases), ASK), back, end, asked: asked.length,
    unchanged: [first, second].map(db => JSON.stringify(rows(db)) === JSON.stringify(before)) };
}

const STATES = {
  'no grant': [[], [], { neverUsed: false, ...UNREADABLE, asked: 0, unchanged: [true, true] }],
  unsigned: [[{}], [], { neverUsed: true, back: GIVEN, end: OPEN, asked: 0, unchanged: [false, true] }],
  'signed without a lease': [[SIGNED], ['bind'], { neverUsed: true, back: GIVEN, end: OPEN, asked: 0, unchanged: [false, true] }],
  'signed with a lease': [[LEASED], ['bind', 'signature'], { neverUsed: false, back: GIVEN, end: OPEN, asked: 0, unchanged: [false, true] }],
  'given back': [[BACK], ['bind', 'signature'], { neverUsed: false, back: GIVEN, end: { ended: true }, asked: 1, unchanged: [true, false] }],
  ended: [[ENDED], ['bind', 'signature'], { neverUsed: true, back: GIVEN, end: { ended: true }, asked: 0, unchanged: [true, true] }],
  confirmed: [[CONFIRMED], SENT, { neverUsed: false, back: { givenBack: false, reason: 'confirmed' }, end: OPEN, asked: 0, unchanged: [true, true] }],
  'two rows': [[ENDED, { capability_hash: '7'.repeat(64) }], ['bind', 'signature'], { neverUsed: false, ...UNREADABLE, asked: 0, unchanged: [true, true] }],
};

// Rows that the table takes and that are not complete, each with one or two columns that do not fit the others.
const DAMAGED = {
  'a capability hash that is no hash': { ...SIGNED, capability_hash: 'x' },
  'an expiry that is text': { ...SIGNED, expires_at: 'x' },
  'an expiry below zero': { ...SIGNED, expires_at: -1 },
  'an unsigned row with a signing time': { signed_at: 1 },
  'an unsigned row with a lease': { lease_hash: LEASE },
  'a first phase that is no bind': { ...SIGNED, first_signed_phase: 'signature' },
  'a signed row without a signing time': { ...SIGNED, signed_at: null },
  'a signing time that is text': { ...SIGNED, signed_at: 'x' },
  'a signing time of zero': { ...SIGNED, signed_at: 0 },
  'a lease that is no hash': { ...LEASED, lease_hash: 'x' },
  'a confirmation without its second hash': { ...LEASED, confirmed_hash: HASH },
  'a second hash without its confirmation': { ...LEASED, confirmed_canonical_hash: HASH },
  'a confirmation without a lease': { ...CONFIRMED, lease_hash: null },
  'a confirmed row that was given back': { ...CONFIRMED, given_back_at: 5 },
  'given back before the signing': { ...BACK, signed_at: 6 },
  'given back at a time that is text': { ...BACK, given_back_at: 'x' },
  'ended without having been given back': { ...LEASED, lease_ended_at: 6 },
  'ended before it was given back': { ...ENDED, lease_ended_at: 4 },
  'an ended lease that is not there': { ...ENDED, lease_hash: null },
};

for (const [name, [grants, phases, expected]] of Object.entries(STATES)) test(`the lease return with a grant in this state: ${name}`, async t => {
  assert.deepEqual(await answers(t, grants, phases), expected);
  const grant = record.savedGrant(saved(t, grants, phases), ID, 'pay');
  if (grants.length !== 1) assert.equal(grant, null);
  else assert.deepEqual({ ...grant }, rows(saved(t, grants))[0], 'the whole row is given');
});

for (const [name, grant] of Object.entries(DAMAGED)) test(`an incomplete grant gives back, ends and frees nothing: ${name}`, async t => {
  assert.deepEqual(await answers(t, [grant], ['bind']), { neverUsed: false, ...UNREADABLE, asked: 0, unchanged: [true, true] });
  assert.equal(record.savedGrant(saved(t, [grant]), ID, 'pay'), null);
});

test('another lane has no grant, and an error of the store is thrown', t => {
  const db = saved(t, [SIGNED]);
  assert.deepEqual([record.savedGrant(db, ID, 'create'), record.savedGrant(db, 'other', 'pay')], [null, null]);
  assert.throws(() => record.savedGrant({ prepare() { throw new Error('TEST store'); } }, ID, 'pay'), /TEST store/);
});

/** The restart cancel of a payment with a saved confirmation. Resolves how often the chain was asked and what was saved. */
async function restart(t, grants) {
  const db = saved(t, grants, SENT), content = { type: 'native', from: WALLET, to: PAYEE, amount: '1', data: ['native', {}], nonce: 1, timestamp: 1 };
  db.prepare('UPDATE write_coordinates SET payload=?, payload_hash=?').run(JSON.stringify({ content }), sha256Hex(canonicalize({ content })));
  const terms = { network: 'testnet', domain: { chainIdentity: CHAIN } }, seen = [], changes = [];
  const purchase = () => ({ terms, row: { status: 'payment_uncertain' }, rec: { state: 'recovered' } });
  const refuse = detail => { throw Object.assign(new Error(detail), { code: 'recovery_held' }); };
  const source = { pins: { network: 'testnet', chainIdentity: CHAIN }, observeBinding: async () => { seen.push('chain'); return null; }, close: async () => { seen.push('closed'); } };
  const cancel = createRestartPaymentCancel({ db, payerNonce: async () => 0, openSource: async () => source,
    ops: { history: () => [], record: (...args) => { changes.push(args); } }, closePayment: () => () => ({ hash: HASH, content, signature: {} }) });
  const journal = { withWalletLock: (_lane, work) => work(), entries: async () => [], put: async (...args) => { changes.push(args); }, get: async () => null }, before = rows(db);
  await assert.rejects(cancel({ accountId: ASK.accountId, operationId: ID, wallet: WALLET, journal, read: purchase, refuse, end: () => { changes.push('end'); }, done: () => { changes.push('done'); } }),
    { message: 'the outcome of this payment is unknown' });
  assert.deepEqual([changes, rows(db)], [[], before]);
  return seen;
}

test('the restart cancel of a confirmed payment asks the chain only with one complete signed grant', async t => {
  assert.deepEqual(await restart(t, [CONFIRMED]), ['chain', 'closed']);
  for (const [name, grants] of Object.entries({ 'two rows': [CONFIRMED, { capability_hash: '7'.repeat(64) }], 'no second hash': [{ ...CONFIRMED, confirmed_canonical_hash: null }],
    'given back': [{ ...CONFIRMED, given_back_at: 5 }], ended: [{ ...CONFIRMED, given_back_at: 5, lease_ended_at: 6 }], 'no signing time': [{ ...CONFIRMED, signed_at: null }],
    'no lease': [{ ...CONFIRMED, lease_hash: null }], 'a lease that is no hash': [{ ...CONFIRMED, lease_hash: 'x' }] })) {
    assert.deepEqual(await restart(t, grants), ['closed'], name);
  }
});
