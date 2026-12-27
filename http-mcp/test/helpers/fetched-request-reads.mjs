import assert from 'node:assert/strict';
import { fetchedPurchase } from './spent-request.mjs';

/** Check the bridge's denomination read separately from every read after the wallet request. */
export async function fetchWithBridgeReads(w, buyer, chain) {
  const preparation = [];
  const purchase = await fetchedPurchase(w, buyer, { beforeRequest() {
    preparation.push(chain.reads);
    chain.reads = [];
  } });
  assert.deepEqual(preparation, [['getNetworkInfo']]);
  return purchase;
}
