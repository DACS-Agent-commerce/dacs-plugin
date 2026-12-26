import assert from 'node:assert/strict';
import { sha256Hex } from '@kynesyslabs/dacs';

/** Saves the signed lane of a purchase with the rows that the relay writes: the bind, and with `lease` also its signature. */
export function signLane(db, operationId, { kind = 'create', lease = null, at = Date.now() } = {}) {
  const grant = db.prepare('SELECT capability_hash, approved_hash FROM signed_relay_grants WHERE operation_id = ? AND kind = ?').get(operationId, kind);
  assert.equal(db.prepare(`UPDATE signed_relay_grants SET lane_stage = 'signed', first_signed_phase = 'bind', signed_at = ?, lease_hash = ?
    WHERE capability_hash = ?`).run(at, lease, grant.capability_hash).changes, 1);
  for (const phase of lease ? ['bind', 'signature'] : ['bind']) {
    db.prepare('INSERT INTO signed_relay_auth (auth_hash, capability_hash, request_hash, phase, admitted_at) VALUES (?,?,?,?,?)')
      .run(sha256Hex(phase + grant.capability_hash), grant.capability_hash, grant.approved_hash, phase, at);
  }
}
