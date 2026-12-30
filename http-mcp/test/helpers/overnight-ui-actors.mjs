// Test-only actors for the overnight UI tests (SIMULATED fixtures only).
//
// A "synthetic wallet" here is a fresh node:crypto Ed25519 key standing in
// for a Demos wallet EXTENSION: it signs portal messages and Demos-shaped
// transactions locally and posts them to the offline fixture chain through
// the same execute confirmTx/broadcastTx calls demosdk 4.0.16 uses. It is used
// where the built-in (embedded) wallet has no published capability, and is
// never presented as the embedded wallet. Keys live only in test memory.
import { createHash } from 'node:crypto';
import { createEphemeralWallet } from '../fixtures/wallet.mjs';

export { createEphemeralWallet };

const sha256 = (s) => createHash('sha256').update(s).digest('hex');

export function dashboardClient(h) {
  const post = async (path, body, headers = { 'content-type': 'application/json', 'x-dacs-tester': '1' }) => {
    const res = await fetch(`${h.origin}${path}`, { method: 'POST', headers, body: JSON.stringify(body ?? {}) });
    return { status: res.status, body: await res.json() };
  };
  return {
    post,
    state: async () => (await fetch(`${h.origin}/tester/api/state`)).json(),
    action: async (action, args) => (await post('/tester/api/action', { action, args })).body,
    evidence: async () => (await post('/tester/api/evidence', {})).body,
  };
}

// Signs a Demos-shaped transaction the way the fixture chain (and demosdk
// 4.0.16) hashes it: hash = sha256(JSON.stringify(content)), ed25519 over the
// UTF-8 hash string, by content.from.
export function signTransaction(wallet, payload) {
  const content = structuredClone(payload.content);
  const hash = sha256(JSON.stringify(content));
  return { content, hash, signature: { type: 'ed25519', data: wallet.signHex(hash) } };
}

async function rpc(url, body) {
  const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return res.json();
}

// confirmTx then broadcastTx, as the SDK's confirm()/broadcast() do. Returns
// { confirmed, broadcast, hash }.
export async function broadcastTransaction(chainUrl, tx) {
  const confirmed = await rpc(chainUrl, { method: 'execute', params: [{ extra: 'confirmTx', data: tx }] });
  if (confirmed?.response?.data?.valid !== true) return { confirmed, broadcast: null, hash: null };
  const broadcast = await rpc(chainUrl, { method: 'execute', params: [{ extra: 'broadcastTx', data: confirmed }] });
  return { confirmed, broadcast, hash: broadcast?.result === 200 ? broadcast.response.txHash : null };
}
