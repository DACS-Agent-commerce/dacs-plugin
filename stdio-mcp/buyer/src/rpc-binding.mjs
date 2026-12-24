// Node address checks for reading and for purchases. Reading admits HTTPS origins and approved testnet plain-HTTP origins; a purchase needs HTTPS.
import {assertNodeRpcEndpoint} from '@kynesyslabs/dacs-client/rpc-endpoint';
import {markRefusalProof} from './seller-output.mjs';

const refusal = (code, cause) => markRefusalProof(Object.assign(new Error(code, cause && {cause}), {code}), 'before-approval');

function canonicalOrigin(rpcUrl) {
  const origin = typeof rpcUrl === 'string' && rpcUrl.length > 0 && URL.canParse(rpcUrl) ? new URL(rpcUrl).origin : null;
  if (!origin || (rpcUrl !== origin && rpcUrl !== `${origin}/`)) throw refusal('rpc_endpoint_mismatch');
  return origin;
}

/**
 * Returns the canonical root (`origin + '/'`) when the SDK accepts this node address for reading under `network` and `chainIdentity`.
 * Throws `rpc_endpoint_mismatch` for missing, non-origin or refused input. It reads and sends nothing.
 */
export function assertApprovedRpcEndpoint(rpcUrl, {network, chainIdentity} = {}) {
  const origin = canonicalOrigin(rpcUrl);
  try { return assertNodeRpcEndpoint({rpcUrl: `${origin}/`, network, chainIdentity}); } catch (cause) { throw refusal('rpc_endpoint_mismatch', cause); }
}

/**
 * Returns the SDK's own answer for this node address. Throws `purchase_https_required` for plain HTTP, also on this computer, and
 * `rpc_endpoint_mismatch` for an address with more than an origin or one the SDK does not accept for `network`. It reads and sends nothing.
 */
export function assertPurchaseRpcEndpoint(rpcUrl, {network} = {}) {
  const origin = canonicalOrigin(rpcUrl);
  if (origin.startsWith('http:')) throw refusal('purchase_https_required');
  try { return assertNodeRpcEndpoint({rpcUrl: `${origin}/`, network}); } catch (cause) { throw refusal('rpc_endpoint_mismatch', cause); }
}
