export const seen = [];
export function assertNodeRpcEndpoint(input) {
  seen.push(input);
  if (!['testnet', 'mainnet'].includes(input.network)) throw Object.assign(Error('rpc_endpoint_invalid'), {code: 'rpc_endpoint_invalid'});
  return input.rpcUrl;
}
