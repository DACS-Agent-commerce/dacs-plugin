/** What the plugin entry uses of purchase-tools.mjs. The plugin and the buyer have separate copies of the MCP package, so `server` is any object. */
export const BUYER_APPROVAL_ORIGIN: string;
export const PURCHASE_TOOL_NAMES: readonly ['dacs_search', 'dacs_get_listing', 'dacs_buy', 'dacs_purchase_status'];
export function registerPurchaseTools(server: object, config: Readonly<Record<string, unknown>>): { readonly close: () => Promise<void> };
export function wireEntryShutdown(entry: {
  stdin: NodeJS.ReadStream;
  transport: { onclose?: () => void; close(): Promise<void> };
  proc: NodeJS.Process;
  close: () => Promise<void>;
  onDone: () => void;
}): { shutdown: () => Promise<void> };
