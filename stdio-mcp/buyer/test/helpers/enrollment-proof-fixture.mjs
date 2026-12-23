// Signs a node's enrollment answers with a test key, so tests can run the installed client's enrollment reader against them.
// The key comes from a readable label and pins nothing outside a test.
import {createHash, createPrivateKey, createPublicKey, sign} from 'node:crypto';
import {canonicalize} from '@kynesyslabs/dacs';
import {TESTNET_PROFILE_TP1, TP1_APPROVED_IDENTITY_RECORD} from '@kynesyslabs/dacs/wire';

const SEED_LABEL = 'dacs-plugin/enrollment-proof-test-only/v1', SIGNING_DOMAIN = 'dacs-enrollment-answer/v1\n';
const {chainIdentity, pinVersion} = TP1_APPROVED_IDENTITY_RECORD, {id, revision, base, tuple} = TESTNET_PROFILE_TP1;

function keyFrom(label) {
  const seed = createHash('sha256').update(label, 'utf8').digest();
  return createPrivateKey({format: 'der', type: 'pkcs8', key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed])});
}
const nodeKey = keyFrom(SEED_LABEL), otherKey = keyFrom(`${SEED_LABEL}/wrong-key`);

/** The pin of the test node, in the form the client's enrollment reader takes. */
export const trustedNode = Object.freeze({chainIdentity,
  publicKey: createPublicKey(nodeKey).export({format: 'der', type: 'spki'}).subarray(-32).toString('base64url')});

/**
 * Answers one read as the test node does. `request` is `{sellerClaim, participantClaim, listingPin, nonce}` from that read and `block` the
 * node's `{height, blockHash}`. Without `entries` the participant has one current entry. `wrongKey` signs with a key the pin does not name.
 */
export function signEnrollmentAnswer({request, block, entries, wrongKey = false}) {
  const current = {claim: request.participantClaim, profile: {id, revision, base: base.commit, chainIdentity, pinVersion}, modules: tuple,
    evidence: 'operator row 1', revoked: false};
  const unsigned = {version: 1, request, chainIdentity, height: block.height, blockHash: block.blockHash, complete: true, entries: entries ?? [current]};
  const signature = sign(null, Buffer.from(SIGNING_DOMAIN + canonicalize(unsigned), 'utf8'), wrongKey ? otherKey : nodeKey).toString('base64url');
  return structuredClone({result: 200, response: {...unsigned, signature}, require_reply: false, extra: ''});
}
