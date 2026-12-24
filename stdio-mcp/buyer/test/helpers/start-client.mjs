// What the buyer adapter takes from the installed client, with two members that a test can watch or change: the reader of the saved anchor ID
// and the storage reserve. Everything else is the client's own. Import this module before anything loads the adapter.
import { registerHooks } from 'node:module';
// Those hooks refuse a double that they do not know, so they must be in place before the ones below, which run first.
import './purchase-doubles.mjs';

/** `onRead()` runs before each read of a saved anchor ID. `reserveOs` replaces the exported reserve when it is set before the adapter loads. */
export const adapterClient = { onRead: () => {}, reserveOs: null };

registerHooks({
  resolve(specifier, context, next) {
    const resolved = next(specifier, context);
    return specifier === '@kynesyslabs/dacs-client' && context.parentURL?.endsWith('/buyer/src/buyer-adapter.mjs') ? { ...resolved, url: `${resolved.url}?double=adapter` } : resolved;
  },
  load(url, context, next) {
    const [source, name] = url.split('?double=');
    if (name !== 'adapter') return next(url, context);
    return { format: 'module', shortCircuit: true, source: `
      import * as client from '${source}';
      import { adapterClient } from '${import.meta.url}';
      export * from '${source}';
      export const CREATE_STORAGE_RESERVE_OS = adapterClient.reserveOs ?? client.CREATE_STORAGE_RESERVE_OS;
      export const readAnchorReservedWriteId = operation => { adapterClient.onRead(); return client.readAnchorReservedWriteId(operation); };` };
  },
});
