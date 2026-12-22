import { AsyncLocalStorage } from 'node:async_hooks';
import type { OfferToolFields } from './prepare_core.js';

interface ToolRequest {
  name: string;
  args: {
    counterparty?: Pick<OfferToolFields['counterparty'], 'primary_claim'>;
    [field: string]: unknown;
  };
}

// A server can be as short-lived as one request. Share the async hook, but
// keep each server's binding separate even when one calls into another.
const requests = new AsyncLocalStorage<ReadonlyMap<symbol, ToolRequest>>();

/** Returns a server's request scope. run forwards the callback's result or error. */
export function createRequestContext() {
  const scope = Symbol();
  return {
    getStore(): ToolRequest | undefined {
      return requests.getStore()?.get(scope);
    },
    run<T>(request: ToolRequest, callback: () => T): T {
      // Copy the bindings so sibling calls cannot overwrite each other.
      const active = new Map(requests.getStore());
      active.set(scope, request);
      return requests.run(active, callback);
    },
  };
}
