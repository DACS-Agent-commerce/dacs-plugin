import { sha256Hex } from '@kynesyslabs/dacs';
import { transaction } from '../store/database.mjs';
import { checkSizes } from './signed-relay-request.mjs';

/** Returns `saveKey`, which records one wallet key call for a leased grant. The checks are the relay admission's own. */
export function createKeySave({ db, now, keyUse, hasPhase, live, checkPurchase, compare, requireRelay, checked, validAccess, object, isHash, createBodyLimit }) {
  // The key may be called as soon as the answer leaves. No confirmation, retry or return can replace this fact.
  return function saveKey({ access, rawBody, body, leaseMs }) {
    requireRelay(!db.isTransaction && validAccess(access) && rawBody != null && object(body)
      && body.method === 'saveKey' && Object.keys(body).length === 6);
    const { lane, leaseId, content } = body;
    const hash = object(content) && sha256Hex(JSON.stringify(content)), referenceBlock = content?.reference_block;
    requireRelay(typeof leaseId === 'string' && /^[a-f0-9]{32}$/.test(leaseId)
      && isHash(hash) && body.hash === hash
      && Number.isSafeInteger(referenceBlock) && referenceBlock >= 0 && referenceBlock === body.referenceBlock);
    const leaseHash = sha256Hex(leaseId);
    return transaction(db, () => {
      const { grant, row } = live(access, true);
      checkPurchase(grant);
      const validForMs = Math.min(leaseMs, Math.min(grant.expires_at, Date.parse(access.expiresAt)) - now());
      requireRelay(Number.isSafeInteger(validForMs) && validForMs > 0);
      const create = grant.kind === 'create';
      checked(checkSizes({ rawBody, rawBodyLimit: create ? createBodyLimit : undefined }));
      requireRelay(lane === JSON.stringify(create ? ['create', grant.operation_id] : ['pay', grant.operation_id, content.nonce])
        && grant.lease_hash === leaseHash && hasPhase(grant, 'signature') && grant.confirmed_hash === null
        && !keyUse.get(grant.capability_hash));
      // Include the eventual signature's size when checking the CREATE journal bound.
      const signature = { type: 'ed25519', data: '0x' + '0'.repeat(128) };
      compare({ transaction: { content, hash, signature, status: '', blockNumber: null } }, grant, row);
      const { capability_hash: capabilityHash, operation_id: id } = grant, keyCalledAt = now(), { nonce } = content;
      const mark = { source: 'host-issued-content', contentHash: hash, referenceBlock, capabilityHash, leaseHash, nonce, keyCalledAt };
      requireRelay(db.prepare(`INSERT INTO signed_relay_keys
        (capability_hash,lease_hash,tx_hash,reference_block,nonce,key_called_at) VALUES (?,?,?,?,?,?)`)
        .run(capabilityHash, leaseHash, hash, referenceBlock, nonce, keyCalledAt).changes === 1);
      requireRelay(db.prepare(`INSERT INTO operation_events (operation_id,seq,at,type,data)
        SELECT ?,COALESCE(MAX(seq),0)+1,?,?,? FROM operation_events WHERE operation_id=?`)
        .run(id, new Date(keyCalledAt).toISOString(), 'web_key_issued_' + grant.kind, JSON.stringify(create ? mark : { ...mark, content }), id).changes === 1);
      return { saved: true, hash, content, referenceBlock, lane, leaseHash, validForMs };
    });
  };
}
