import { after, mock } from 'node:test';
import assert from 'node:assert/strict';
import { sha256Hex } from '@kynesyslabs/dacs';

// Each loopback request has its own connection across synchronous database and journal writes.
export function separateConnections() {
  const send = globalThis.fetch;
  const localFetch = mock.method(globalThis, 'fetch', (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.hostname !== '127.0.0.1') return send(input, init);
    const headers = new Headers(init?.headers ?? input.headers);
    headers.set('connection', 'close');
    return send(input, { ...init, headers });
  });
  after(() => localFetch.mock.restore());
}

export function recordCreateSigning(db, id, lease = sha256Hex(id)) {
  const at = Date.now();
  assert.equal(db.prepare(`UPDATE signed_relay_grants SET lane_stage='signed', first_signed_phase='bind', signed_at=?, lease_hash=?
    WHERE operation_id=? AND kind='create'`).run(at, lease, id).changes, 1);
  for (const phase of lease ? ['bind', 'signature'] : ['bind']) {
    assert.equal(db.prepare(`INSERT INTO signed_relay_auth SELECT ?,capability_hash,approved_hash,?,?
      FROM signed_relay_grants WHERE operation_id=? AND kind='create'`).run(sha256Hex(id + phase), phase, at, id).changes, 1);
  }
}
