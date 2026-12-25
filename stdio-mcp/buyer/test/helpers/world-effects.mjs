// Counts what a call did in a world of factory-world.mjs: what it opened, asked, showed, signed and sent, and which files it left.
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';

/** Every file under `dir` with the hash of its bytes, by its path from there. */
export function filesUnder(dir) {
  const files = readdirSync(dir, { recursive: true }).map(name => join(dir, name)).filter(path => statSync(path).isFile());
  return Object.fromEntries(files.sort().map(path => [relative(dir, path), createHash('sha256').update(readFileSync(path)).digest('hex')]));
}

/**
 * Whether this call asks the node for the fee of the payment: the seller of `world` has the recorded order by then. When the node gives no answer to it,
 * the payment step stops before its page, and the purchase stays open.
 */
export function isPaymentFeeRead(message, world) {
  return message === 'getNetworkParameters' && Boolean(world?.sellers.at(-1)?.requests.includes(DACS_SELLER_HTTP_PATHS.commitments));
}

/** Notes every request that the world's node and Directory get. Give `chain` and `directory` to the world as they are, or call them from your own. */
export function countRequests() {
  const seen = { node: [], directory: [] };
  return { ...seen, chain(message) { seen.node.push(message); }, directory(url) { seen.directory.push(url.pathname); } };
}

/**
 * What happened up to now, as counts. `entry` is that of keystore-entry-hook.mjs and `asked` what `countRequests` gave. `network` is
 * seller-connector-hook.mjs in a world with the client's own connector.
 */
export function effectsOf(world, { entry, asked, network }) {
  const sellerRequests = network ? network.requests.length : world.effects().requests;
  return { openings: entry.calls.length, pages: world.links.length, messageSignatures: world.sigs.messages, transactionSignatures: world.sigs.transactions,
    nodeRequests: asked.node.length, directoryRequests: asked.directory.length, sellerRequests, broadcasts: world.node.broadcasts };
}
