// Records each call the installed client's keyless signed relay receives, in place: a wrapper would not be the
// registered transport. Import this file before anything that loads the client, the purchase hold lift included.
import { registerHooks } from 'node:module';

/** `calls` holds the phase or execute stage of every walletBinding and rpc call, in order; a set `gate(stage)` is awaited before the call goes on. */
export const transport = globalThis.signedTransportCalls = { calls: [], gate: null };

const observe = name => `$& globalThis.signedTransportCalls.calls.push(${name}); await globalThis.signedTransportCalls.gate?.(${name});`;
registerHooks({
  load(url, context, next) {
    const loaded = next(url, context);
    if (!url.endsWith('/wallet/keyless-signed-relay.mjs')) return loaded;
    const source = String(loaded.source)
      .replace(/async walletBinding\(request, headers(?:, options)?\) \{/, observe('request?.phase'))
      .replace('async rpc(body, headers, ...relay) {', observe('body?.params?.[0]?.extra ?? body?.params?.[0]?.message'));
    return { ...loaded, source };
  },
});

/** Holds the next transport call: `reached` settles when it arrives, `open()` lets it go on. */
export function holdNext() {
  let open, arrive;
  const opened = new Promise(resolve => { open = resolve; }), reached = new Promise(resolve => { arrive = resolve; });
  transport.gate = async () => { transport.gate = null; arrive(); await opened; };
  return { reached, open };
}
