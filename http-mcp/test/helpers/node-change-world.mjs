// A node whose address the server's settings can change between two starts, while the same chain answers at both addresses.
//
// Import ./lift-purchase-hold.mjs before this module for a test of what lies behind the purchase hold.
import assert from 'node:assert/strict';
import { unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { PURCHASE_SERVICE_ACTIVE } from '../../src/sdk/activation-seams.mjs';
import { transaction } from '../../src/store/database.mjs';
import { saveConfirmedPaymentCopy } from '../../src/wallet/confirmed-payment-copy.mjs';
import { RELAY_PHASES } from '../../src/wallet/relay-access.mjs';
import { NODE_ORIGIN, postJson, routedFetch, switchedOn } from './switch-on-world.mjs';

/** The second address of the same node. */
export const OTHER_ORIGIN = 'https://node-two.chain.invalid';

/**
 * Returns `{ configure, fetchImpl, move, origins }` over `node`: `configure` and `fetchImpl` are startHarness options, and after `move()` the
 * next start reads the node at OTHER_ORIGIN. `origins` lists the origin of every request as the server asked for it.
 */
export function movableNode(node, settings = {}) {
  const origins = [], route = routedFetch(node);
  let rpcUrl = NODE_ORIGIN;
  return {
    origins,
    move(to = OTHER_ORIGIN) { rpcUrl = to; },
    configure: (config) => ({ ...switchedOn(settings)(config), chain: { ...config.chain, rpcUrl } }),
    fetchImpl(input, init) {
      const url = new URL(input instanceof Request ? input.url : String(input));
      origins.push(url.origin);
      return route(url.origin === OTHER_ORIGIN ? `${NODE_ORIGIN}${url.pathname}${url.search}` : input, init);
    },
  };
}

/** Saves the signed payment of the world `p` of paid-readback-world.mjs as the signed relay keeps a confirmed one, with its grant. */
export function keepRelayCopy({ w, signed, operationId, accountId, wallet }) {
  const { db, services: { switchOn: { relayAccess } } } = w.h.app, now = () => Date.now();
  const tx = { content: signed.content, signature: signed.signature, hash: signed.hash, status: '', blockNumber: null }, canonicalHash = sha256Hex(canonicalize(tx));
  transaction(db, () => {
    const { capabilityHash } = relayAccess.mint({ operationId, phases: RELAY_PHASES });
    db.prepare(`INSERT INTO signed_relay_grants
      (capability_hash, operation_id, account_id, wallet, kind, approved_hash, issuer, lane_stage, first_signed_phase, signed_at, expires_at, confirmed_hash, confirmed_canonical_hash)
      VALUES (?, ?, ?, ?, 'pay', ?, 'handoff', 'signed', 'bind', ?, ?, ?, ?)`).run(capabilityHash, operationId, accountId, wallet, tx.hash, now(), now() + 60_000, tx.hash, canonicalHash);
    saveConfirmedPaymentCopy({ db, operationId, capabilityHash, wallet, hash: tx.hash, canonicalHash, transaction: tx, now });
  });
}

/** The stop file of the app of `h`. */
export function stopFile(h) {
  const path = join(h.config.dataDir, 'KILL');
  return { put: () => writeFileSync(path, ''), remove: () => unlinkSync(path) };
}

/** Whether `operationId` has a saved pause of its own. */
export const isPaused = (h, operationId) => h.app.db.prepare('SELECT 1 FROM stop_suspensions WHERE operation_id = ?').get(operationId) !== undefined;

/** One click on the page's check: `{ status, body }`. */
export const recheckClick = (h, operationId, given = {}) => postJson(h, `/portal/api/purchase/${operationId}/protocol/recheck`,
  { token: h.app.services.ops.handoffTokenFor(operationId), ...given });

/** Asserts that every purchase action but the check is refused with `code`, and that a refused one changes neither the purchase nor its row. */
export async function assertOthersRefused(h, { accountId, operationId, wallet }, code = 'recovery_held') {
  const { purchases, ops } = h.app.services, token = ops.handoffTokenFor(operationId);
  const saved = () => JSON.stringify(['operations', 'purchase_session_recovery', 'write_coordinates', 'signed_relay_grants', 'relay_capabilities'].map((table) => h.app.db.prepare(`SELECT * FROM ${table}`).all()));
  const before = saved();
  for (const name of PURCHASE_SERVICE_ACTIVE.filter((action) => action !== 'prepare' && action !== 'protocolRecheck')) {
    await assert.rejects(async () => purchases[name]({ accountId, operationId, token, address: wallet }), (error) => {
      assert.equal(error.code, code, `${name}: ${error.message}`);
      return true;
    }, name);
  }
  assert.equal(saved(), before, 'a refused action changes nothing');
}
