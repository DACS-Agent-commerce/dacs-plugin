import assert from 'node:assert/strict';
import {sha256Hex} from '@kynesyslabs/dacs';
import {
  bindTp1Profile, sellerSessionDelegationSigningBytes, TESTNET_PROFILE_TP1, TP1_APPROVED_IDENTITY_RECORD,
} from '@kynesyslabs/dacs/wire';

/** Return a renewal and its SDK wallet message. Reject unexpected authority reads or lossy decoding. */
export async function createRealDelegation({round}) {
  const local = {endpoint: 'https://rpc.example.invalid/', transportAuthority: 'vector-authority', connectionId: 'vector-conn-1'};
  const record = TP1_APPROVED_IDENTITY_RECORD;
  const buyer = 'did:demos:agent:' + 'ab'.repeat(32);
  const seller = 'did:demos:agent:' + 'cd'.repeat(32);
  const jobId = '01K7FZ8Q9W3V5T2R1N0M8K6J4H';
  const listingPin = {listingId: 'approved-identity', version: 1, contentHash: 'd'.repeat(64)};
  const tp1 = await bindTp1Profile({record, local, readAuthority: async scope => {
    const claims = scope.sessionId === null ? [] : [buyer, seller];
    assert.deepEqual(scope, {local, sessionId: claims.length ? jobId : null, participants: claims});
    return {
      local: {...scope.local}, chainIdentity: record.chainIdentity, provenance: 'TEST-authority-1',
      sessionId: scope.sessionId,
      participants: claims.map(claim => structuredClone({claim, profile: tp1.profile, modules: TESTNET_PROFILE_TP1.tuple})),
    };
  }});
  const {profile, recordDigest, localDigest, authorityDigest} = tp1;
  const sessionPublicKey = sha256Hex(`session-${round}`);
  const notBefore = 1_700_000_000_000;
  const expiresAt = notBefore + 60_000;
  const payload = {
    version: '1', kind: 'seller-session-delegation', buyer, sessionPublicKey, seller,
    listingPin, jobId, notBefore, expiresAt, profile,
  };
  const bytes = await sellerSessionDelegationSigningBytes(payload, tp1, local);
  const messageSha256 = sha256Hex(bytes);
  const message = bytes.toString('utf8');
  assert.ok(Buffer.from(message, 'utf8').equals(bytes));
  assert.equal(sha256Hex(message), messageSha256);
  const binding = {round, operationId: 'start', sessionPublicKey, messageSha256, listingPin, seller, jobId, expiresAt};
  return {payload, message, messageSha256, bindingDigests: {recordDigest, localDigest, authorityDigest, profile}, binding};
}
