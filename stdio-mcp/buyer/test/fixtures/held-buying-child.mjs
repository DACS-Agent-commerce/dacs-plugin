// Asks the shipped buyer for one purchase, without any hook, and prints the activation, the refusal and how often a port was used.
import { STDIO_PURCHASE_ACTIVATION } from '../../src/activation.mjs';
import { createBuyerAdapter, unboundPurchasePorts } from '../../src/buyer-adapter.mjs';

let touched = 0, code = null;
const buyer = createBuyerAdapter({
  ...unboundPurchasePorts(),
  getListing: async () => { touched++; },
  page: { prepare: async () => { touched++; } },
  terminal: { acquire: () => { touched++; } },
  guards: { effectsStopped: () => false, effectsStoppedReason: () => 'plugin_held' },
  mode: 'keystore',
  clock: { now: () => 1000 },
});
try { await buyer.buy({ listingId: 'fixture-report', version: 1, seller: 'did:demos:agent:' + '1'.repeat(64) }); } catch (error) { ({ code } = error); }
console.log(JSON.stringify({ activation: STDIO_PURCHASE_ACTIVATION, code, touched }));
