// A native purchase in its payment handoff, written row by row, and the records that a cancellation of it is compared with.
// `BASES` are the records that may end as cancelled; `CASES` each differ from one of them in one thing and may not.
import { canonicalize, contentHash, sha256Hex } from '@kynesyslabs/dacs';
import { AGREEMENT_PROFILE } from '../../src/sdk/purchase-hold.mjs';
import { failureProof } from './payment-failure-proof.mjs';
import { seedPurchase } from './relay-world.mjs';

export const ID = 'purchase', WALLET = '0x' + '3'.repeat(64), PAYEE = '0x' + '4'.repeat(64), KEY = '5'.repeat(64), LEASE = '6'.repeat(64);
const AT = '2026-11-21T12:00:00.000Z', PAYLOAD = { content: { nonce: 1, from: WALLET, to: PAYEE, amount: '1' } };
export const PAYLOAD_HASH = sha256Hex(canonicalize(PAYLOAD));

const insert = (db, table, row) => db.prepare(`INSERT INTO ${table} (${Object.keys(row)}) VALUES (${Object.keys(row).map(() => '?')})`).run(...Object.values(row));

/** Writes the purchase with its approval and its saved payment. It has no event and no grant yet. */
export function savePurchase(db, { id = ID, wallet = WALLET } = {}) {
  seedPurchase(db, { operationId: id, wallet });
  const terms = { network: 'testnet', protocol: { profile: AGREEMENT_PROFILE }, buyer: { wallet }, seller: { payee: PAYEE }, price: { amountOs: '1' } };
  db.prepare('UPDATE operations SET terms=?,terms_hash=? WHERE id=?').run(JSON.stringify(terms), contentHash(terms), id);
  db.prepare("INSERT INTO challenges VALUES (?,?,'approve',null,'{}','approval',?,?,null,null)").run('challenge-' + id, 'nonce-' + id, AT, AT);
  insert(db, 'approvals', { id: 'approval-' + id, operation_id: id, challenge_id: 'challenge-' + id, signer_address: wallet, terms_hash: contentHash(terms), signature: 'fixture', approved_at: AT });
  insert(db, 'write_coordinates', { operation_id: id, kind: 'dem-transfer', network: 'testnet', from_address: wallet, nonce_fence: 0, expected_nonce: 1, target: PAYEE,
    amount_os: '1', payload: JSON.stringify(PAYLOAD), payload_hash: PAYLOAD_HASH, saved_at: AT });
}

/** Writes the events `types`, numbered from 1 or by `[seq, type]`. */
export function saveEvents(db, types, id = ID, proof = {}) {
  types.forEach((entry, index) => {
    const [seq, type] = Array.isArray(entry) ? entry : [index + 1, entry];
    const data = type === 'payment_handout_marked' ? { markId: 'mark' } : type === 'payment_failure_checked' ? proof : {};
    insert(db, 'operation_events', { operation_id: id, seq, at: AT, type, data: JSON.stringify(data) });
  });
}

/** Writes one grant. The defaults are an unsigned pay grant. */
export const saveGrant = (db, fields = {}) => insert(db, 'signed_relay_grants', { capability_hash: KEY, operation_id: ID, account_id: 'acct-relay', wallet: WALLET, kind: 'pay',
  approved_hash: PAYLOAD_HASH, issuer: 'handoff', expires_at: 5, ...fields });

/** Writes the admissions `phases` of one grant in order. An entry is a phase or `[phase, changed fields]`. */
export function saveAdmissions(db, phases, key = KEY) {
  phases.forEach((entry, index) => {
    const [phase, fields] = Array.isArray(entry) ? entry : [entry, {}];
    insert(db, 'signed_relay_auth', { auth_hash: sha256Hex(`${key}-${index}`), capability_hash: key, request_hash: sha256Hex('request'), phase, admitted_at: 1, ...fields });
  });
}

const signed = { lane_stage: 'signed', first_signed_phase: 'bind', signed_at: 1 };
const HANDED = ['created', 'payment_handoff'], CLOSED = [...HANDED, 'payment_close_checked'];
const CHECKED = [...HANDED, 'payment_failure_checked'];
const FAILED = { ...signed, lease_hash: LEASE, confirmed_hash: LEASE, confirmed_canonical_hash: LEASE };
const SENT = ['bind', 'signature', 'confirmTx', 'broadcast', 'broadcastTx'];

/** Each record that may end as cancelled: its events, grants, admissions, and whether the grant is closed or its transaction failed. */
export const BASES = {
  unsigned: { events: HANDED, grants: [{}], admissions: [] },
  closed: { events: CLOSED, grants: [signed], admissions: ['bind', 'signature'], close: true },
  failed: { events: CHECKED, grants: [FAILED], admissions: SENT, failed: true },
  aged: { events: CHECKED, grants: [FAILED], admissions: [], failed: true },
  ungranted: { events: ['payment_handout_marked', 'payment_handoff', 'payment_handout_closed'], grants: [], admissions: [] },
};

const report = fields => db => insert(db, 'purchase_wallet_reports', { operation_id: ID, seq: 1, report_digest: KEY, recorded_at: AT, ...fields });
const later = () => Date.now() + 3_600_000;

/** `[name, base, changes, trigger]`. The refusing trigger defaults to native_payment_record.
 * `changes` replaces parts of the base, and `also(db)` writes one more row. */
export const CASES = [
  // The purchase events.
  ['the first event number is missing', 'unsigned', { events: [[2, 'created'], [3, 'payment_handoff']] }],
  ['an event number is missing in the middle', 'closed', { events: [[1, 'created'], [2, 'payment_handoff'], [4, 'payment_close_checked']] }],
  ['no handoff event', 'unsigned', { events: ['created'] }],
  ['two handoff events', 'unsigned', { events: [...HANDED, 'payment_handoff'] }],
  ['no event at all', 'unsigned', { events: [] }],
  // The number of grants, a signed copy and a wallet report without a lease.
  ['a second pay grant', 'unsigned', { grants: [{}, { capability_hash: '7'.repeat(64) }] }],
  ['a signed copy without a lease', 'closed', { events: ['payment_signed_copy_saved', 'payment_handoff', 'payment_close_checked'] }],
  ['a reported transaction without a lease', 'closed', { also: report({ tx_hash: KEY }) }],
  ['a reported transaction without a signature', 'unsigned', { also: report({ tx_hash: KEY }) }],
  ['a wallet report without a grant', 'ungranted', { also: report({ wallet_error: 'refused' }) }],
  // The grant itself.
  ['another issuer', 'unsigned', { grants: [{ issuer: 'claim' }] }],
  ['a capability hash that is no hash', 'unsigned', { grants: [{ capability_hash: 'x' }] }],
  ['an unsigned grant with a signing time', 'unsigned', { grants: [{ signed_at: 1 }] }],
  ['an unsigned grant with an admission', 'unsigned', { admissions: ['bind'] }],
  ['a first phase that is no bind', 'closed', { grants: [{ ...signed, first_signed_phase: 'signature' }] }],
  ['no signing time', 'closed', { grants: [{ ...signed, signed_at: null }] }],
  ['a signing time that is no whole number', 'closed', { grants: [{ ...signed, signed_at: 'x' }] }],
  ['a signing time of zero', 'closed', { grants: [{ ...signed, signed_at: 0 }], admissions: [['bind', { admitted_at: 0 }]] }],
  ['a signing time in the future', 'closed', () => ({ grants: [{ ...signed, signed_at: later() }], admissions: [['bind', { admitted_at: later() }]] })],
  // The admissions of a grant without a lease.
  ['no admission', 'closed', { admissions: [] }],
  ['more admissions than a grant can get', 'closed', { admissions: Array(17).fill('bind') }],
  ['an authentication that is no hash', 'closed', { admissions: [['bind', { auth_hash: 'x' }]] }],
  ['a request that is no hash', 'closed', { admissions: [['bind', { request_hash: 'x' }]] }],
  ['an admission time that is no whole number', 'closed', { admissions: ['bind', ['signature', { admitted_at: 'x' }]] }],
  ['an admission before the signing time', 'closed', { grants: [{ ...signed, signed_at: 2 }], admissions: [['bind', { admitted_at: 2 }], 'signature'] }],
  ['an admission in the future', 'closed', () => ({ admissions: ['bind', ['signature', { admitted_at: later() }]] })],
  ['admission times that go back', 'closed', { admissions: ['bind', ['bind', { admitted_at: 3 }], ['signature', { admitted_at: 2 }]] }],
  ['a first admission that is no bind', 'closed', { admissions: ['signature', 'bind'] }],
  ['a first bind at another time than the signing', 'closed', { admissions: [['bind', { admitted_at: 2 }]] }],
  ['a confirmation without a lease', 'closed', { admissions: ['bind', 'signature', 'confirmTx'] }],
  ['a claimed send without a lease', 'closed', { admissions: ['bind', 'signature', 'broadcast'] }],
  ['a send without a lease', 'closed', { admissions: ['bind', 'signature', 'broadcastTx'] }],
  // A transaction that was read back as failed.
  ['no failure check', 'failed', { events: HANDED }, 'native_payment_cancel_proven'],
  ['another event after the failure check', 'failed', { events: [...CHECKED, 'handoff_refused'] }, 'native_payment_cancel_proven'],
  ['a lease that is no hash', 'failed', { grants: [{ ...FAILED, lease_hash: 'x' }] }],
  ['a confirmation that is no hash', 'failed', { grants: [{ ...FAILED, confirmed_hash: 'x' }], reported: 'x' }],
  ['a canonical confirmation that is no hash', 'failed', { grants: [{ ...FAILED, confirmed_canonical_hash: 'x' }] }],
  ['no admission before the grant ran out', 'aged', () => ({ grants: [{ ...FAILED, expires_at: later() }] })],
  ['no admission soon after the signing', 'aged', () => ({ grants: [{ ...FAILED, signed_at: Date.now() - 60_000 }] })],
  ['admissions without the confirmation', 'failed', { admissions: ['bind', 'signature'] }],
  ['a confirmation before the signature', 'failed', { admissions: ['bind', 'confirmTx', 'signature'] }],
  ['a confirmation after the claimed send', 'failed', { admissions: ['bind', 'signature', 'confirmTx', 'broadcast', 'confirmTx'] }],
  ['a send that was not claimed', 'failed', { admissions: ['bind', 'signature', 'confirmTx', 'broadcastTx'] }],
  ['two sends', 'failed', { admissions: [...SENT, 'broadcastTx'] }],
];

/** Writes the record of `base` with `changes` for a purchase that `savePurchase` wrote. */
export function saveRecord(db, base, changes = {}) {
  const { events, grants, admissions, close, failed, reported = LEASE, also } = { ...BASES[base], ...(typeof changes === 'function' ? changes() : changes) };
  const proof = failed && failureProof(reported);
  saveEvents(db, events, ID, proof);
  for (const grant of grants) saveGrant(db, grant);
  saveAdmissions(db, admissions, grants[0]?.capability_hash);
  if (close) db.exec("UPDATE signed_relay_grants SET expires_at=0 WHERE lane_stage='signed'");
  if (failed) db.prepare('UPDATE write_coordinates SET reported_tx_hash=?,observation=?').run(reported, JSON.stringify(proof));
  also?.(db);
}

/** Ends the purchase as cancelled, as its status update does. */
export const cancel = (db, id = ID) => db.prepare("UPDATE operations SET status='cancelled' WHERE id=?").run(id);
export const UNPROVEN = { code: 'ERR_SQLITE_ERROR', message: 'native_payment_cancel_unproven' };

/** Runs `work` and takes every change of it back. */
export function undone(db, work) {
  db.exec('SAVEPOINT original');
  try { return work(); } finally { db.exec('ROLLBACK TO original; RELEASE original'); }
}
