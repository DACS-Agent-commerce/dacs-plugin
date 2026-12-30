// The four buyer tools on an MCP server that another program makes, from the settings that it has read. The plugin entry uses this module.
import { createTestnetAdmission } from './admission.mjs';
import { createApprovalTerminal } from './approval-terminal.mjs';
import { createDirectoryClient, parseDirectoryOrigin } from './directory.mjs';
import { purchaseToolsConfig } from './purchase-settings.mjs';
import { assertApprovedRpcEndpoint } from './rpc-binding.mjs';
import * as parts from './runtime.mjs';
import { bindPurchases, registerBuyerTools, verifiedInputs } from './server.mjs';

export { wireEntryShutdown } from './entry-events.mjs';
export { BUYER_APPROVAL_ORIGIN } from './purchase-settings.mjs';
export { TOOL_NAMES as PURCHASE_TOOL_NAMES } from './server.mjs';

/** The Listing reader over the configured node, made with the first call. A node address that can't be used refuses only that call, so the
 * other three tools still answer. */
function lazyListingReader({ chainRpcUrl, network, expectedChainIdentity }, directory, fetchImpl, clock) {
  let opening = null;
  const open = async () => {
    const rpcUrl = assertApprovedRpcEndpoint(chainRpcUrl, { network, chainIdentity: expectedChainIdentity });
    const admission = createTestnetAdmission({ rpcUrl, fetchImpl, now: clock });
    return (await verifiedInputs({ admission, rpcUrl, fetchImpl, directory, config: { rpcUrl } }, clock)).verifier;
  };
  return async request => {
    opening ??= open().catch(() => { opening = null; throw Error('listing_reader_unavailable'); });
    return (await opening).getListing(request);
  };
}

/**
 * Registers dacs_search, dacs_get_listing, dacs_buy and dacs_purchase_status on `server`, before it is connected. `config` is a
 * `PurchaseToolsConfig` in keystore mode; it is checked and copied first, and a refusal registers nothing. No file, node or wallet is opened here.
 * `close()` ends the purchase parts that calls have opened, and gives one promise however often it is called.
 */
export function registerPurchaseTools(server, config) {
  const settings = purchaseToolsConfig(config);
  if (settings.walletMode !== 'keystore') throw Object.assign(Error('wallet_mode_required'), { code: 'wallet_mode_required' });
  const purchaseConfig = parts.purchaseConfigOf({ ...settings, directoryOrigin: parseDirectoryOrigin(settings.directoryOrigin) });
  const { fetch: fetchImpl } = globalThis, clock = Date.now;
  const directoryClient = createDirectoryClient({ origin: purchaseConfig.directoryOrigin, fetchImpl });
  const getListing = lazyListingReader(purchaseConfig, directoryClient, fetchImpl, clock);
  const { buyer, projectListing, attach } = bindPurchases(parts, { purchaseConfig, fetchImpl, getListing, terminal: createApprovalTerminal(), clock });
  registerBuyerTools(server, { buyer, directoryClient, getListing, projectListing });
  return Object.freeze({ close: attach(server) });
}
