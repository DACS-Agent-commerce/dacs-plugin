// Further purchases beside the one of signed-relay-world.mjs, in the same stores: rows that were only prepared, and buyers whose payment
// was handed out with its grant and who call the real relay with their own wallets.
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
import { createEphemeralWallet } from '../fixtures/wallet.mjs';
import { transaction } from '../../src/store/database.mjs';
import { RELAY_ACCESS_HEADER, RELAY_PHASES } from '../../src/wallet/relay-access.mjs';
import { BINDING_PATH, HOUR, OTHER_WALLET as PAYEE, PUBLIC_ORIGIN } from './relay-world.mjs';
import { paymentContent } from './signed-relay-world.mjs';

const iso = ms => new Date(ms).toISOString(), AMOUNT_OS = '25000000000', NETWORK = TP1_APPROVED_IDENTITY_RECORD.network;

/** Saves a purchase row. `expiresAt` is a time in milliseconds or the exact text to store; `state` is the saved state, or its text. */
export function saveRow(w, id, { status = 'agreement_pending', expiresAt = w.clock.now() + HOUR, protocol = {}, state, terms = {}, wallet = createEphemeralWallet().address } = {}) {
  const at = iso(w.clock.now()), ends = typeof expiresAt === 'string' ? expiresAt : iso(expiresAt);
  const saved = canonicalize({ buyer: { accountId: 'acct-relay', wallet }, seller: { payee: PAYEE }, price: { amountOs: AMOUNT_OS }, network: NETWORK, protocol: { jobId: `job-${id}` }, ...terms });
  w.db.prepare(`INSERT INTO operations (id, account_id, kind, idempotency_key, request_hash, status, terms, terms_hash, state, handoff_token_hash, handoff_expires_at, expires_at, created_at, updated_at)
    VALUES (?, 'acct-relay', 'purchase', ?, 'req', ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(id, id, status, saved, sha256Hex(saved), state ?? JSON.stringify({ protocol }), sha256Hex(id), iso(w.clock.now() + 24 * HOUR), ends, at, at);
  return { id, wallet, termsHash: sha256Hex(saved) };
}

/** Saves `count` purchases that nobody signed anything for. */
export function prepareMany(w, count, options = {}) {
  transaction(w.db, () => { for (let index = 0; index < count; index += 1) saveRow(w, `prepared-${index}`, { wallet: w.wallet.address, ...options }); });
}

/** A buyer with an own wallet whose payment was handed out with its grant; `bind()` and `signature(binding)` call the relay at `origin()`. */
export function furtherBuyer(s, id, { origin = () => s.w.origin } = {}) {
  const { w } = s, wallet = createEphemeralWallet(), { address } = wallet, at = iso(w.clock.now()), ends = w.clock.now() + HOUR;
  w.db.prepare("INSERT INTO wallets VALUES (?, 'acct-relay', 'ed25519', ?, ?)").run(address, at, `link-${id}`);
  const { termsHash } = saveRow(w, id, { status: 'approved', wallet, expiresAt: ends, protocol: { stage: 'payment', sessionCommandCapability: { expiresAt: ends } }, terms: { buyer: { accountId: 'acct-relay', wallet: address } } });
  // Each buyer's purchase is checked against that buyer's own wallet link, as the server does.
  const linkCurrent = w.gates.linkCurrent;
  w.gates.linkCurrent = operationId => {
    if (operationId !== id) return linkCurrent(operationId);
    const order = w.load(id);
    return order?.terms.buyer.wallet === address && w.accounts.walletOwner(address) === order.accountId && w.accounts.walletLinkGeneration(address) === `link-${id}`;
  };
  w.db.prepare("INSERT INTO challenges VALUES (?, ?, 'approve', null, '{}', 'approval', ?, ?, null, null)").run(`ch-${id}`, `n-${id}`, at, iso(ends));
  w.db.prepare("INSERT INTO approvals VALUES (?, ?, ?, ?, ?, 'fixture', ?)").run(`ap-${id}`, id, `ch-${id}`, address, termsHash, at);
  const payload = JSON.stringify({ content: paymentContent(address, { nonce: 1, unsigned: true }), signature: null, hash: '', status: '', blockNumber: null });
  const payloadHash = sha256Hex(canonicalize(JSON.parse(payload)));
  const relay = transaction(w.db, () => {
    const minted = w.relayAccess.mint({ operationId: id, phases: RELAY_PHASES }), proof = w.admission.preparePaymentGrant({ operationId: id });
    w.db.prepare("UPDATE operations SET status='payment_handoff' WHERE id=?").run(id);
    w.db.prepare(`INSERT INTO write_coordinates (operation_id, kind, network, from_address, nonce_fence, expected_nonce, target, amount_os, payload, payload_hash, saved_at)
      VALUES (?, 'dem-transfer', ?, ?, 0, 1, ?, ?, ?, ?, ?)`).run(id, NETWORK, address, PAYEE, AMOUNT_OS, payload, payloadHash, at);
    w.ops.record(id, 'payment_handoff', { nonceFence: 0, expectedNonce: 1, payloadHash });
    w.admission.grantPayment({ operationId: id, relay: minted, proof });
    return minted;
  });
  let tick = 0;
  async function call(body, { signal } = {}) {
    const identity = 'ed25519:' + address, timestamp = String(w.clock.now() + ++tick);
    const response = await fetch(origin() + BINDING_PATH, { method: 'POST', signal, body: JSON.stringify({ address, ...body }), headers: { origin: PUBLIC_ORIGIN, 'content-type': 'application/json',
      [RELAY_ACCESS_HEADER]: relay.capability, identity, timestamp, signature: wallet.signHex(sha256Hex(identity + ':' + timestamp)).slice(2) } });
    return { status: response.status, body: await response.json() };
  }
  const transfer = { nonce: 1, to: PAYEE, amountOs: AMOUNT_OS, payloadDigest: 'd3'.repeat(32) };
  const one = sql => w.db.prepare(sql).get(relay.capabilityHash);
  return { id, wallet, relay, call, bind: options => call({ phase: 'bind' }, options), signature: (binding, options) => call({ phase: 'signature', binding, transfer }, options),
    grant: () => one('SELECT * FROM signed_relay_grants WHERE capability_hash=?'), admissions: () => one('SELECT count(*) AS n FROM signed_relay_auth WHERE capability_hash=?').n };
}
