// The node address of a purchase. Reading may use other addresses; a purchase goes only to an HTTPS origin that the SDK accepts for the network.
import {assertNodeRpcEndpoint} from '@kynesyslabs/dacs-client/rpc-endpoint';
import {markRefusalProof} from './seller-output.mjs';

const refusal = (code, cause) => markRefusalProof(Object.assign(new Error(code, cause && {cause}), {code}), 'before-approval');

/**
 * Returns the SDK's own answer for this node address. Throws `purchase_https_required` for plain HTTP, also on this computer, and
 * `rpc_endpoint_mismatch` for an address with more than an origin or one the SDK does not accept for `network`. It reads and sends nothing.
 */
export function assertPurchaseRpcEndpoint(rpcUrl, {network} = {}) {
  const origin = typeof rpcUrl === 'string' && URL.canParse(rpcUrl) ? new URL(rpcUrl).origin : null;
  if (!origin || (rpcUrl !== origin && rpcUrl !== `${origin}/`)) throw refusal('rpc_endpoint_mismatch');
  if (origin.startsWith('http:')) throw refusal('purchase_https_required');
  try { return assertNodeRpcEndpoint({rpcUrl: `${origin}/`, network}); } catch (cause) { throw refusal('rpc_endpoint_mismatch', cause); }
}
