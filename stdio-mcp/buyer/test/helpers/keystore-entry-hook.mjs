// Watches the client's keystore entry as the step wallet calls it. The real one runs. Import this before the step wallet.
import { registerHooks } from 'node:module';

/**
 * `calls` has the options of each opening, `compositions` what the client answered, `passes` the options of each effect pass and `closed` each
 * session that finished closing. A test may set `opened()` and `closing()`, which are awaited once the client has opened and before a session closes,
 * and `asking(phase)`, which runs right before a pass asks its authority for the signature or a send.
 */
export const entry = { calls: [], compositions: [], passes: [], closed: [], opened: null, closing: null, asking: null, wallet: null };

/** Calls the client's entry and answers its own composition, with the same wallet object, around which passes and closes are noted. */
export async function observed(open, options) {
  entry.calls.push(options);
  const composition = await open(options);
  entry.compositions.push(composition);
  await entry.opened?.();
  return Object.freeze({ ...composition,
    wallet: entry.wallet ? entry.wallet(composition.wallet) : composition.wallet,
    effectPass(pass) {
      entry.passes.push(pass);
      return composition.effectPass({ ...pass, refreshAuthority(asked) { entry.asking?.(asked.phase); return pass.refreshAuthority(asked); } });
    },
    async close() { await entry.closing?.(); await composition.close(); entry.closed.push(composition); } });
}

registerHooks({
  resolve(specifier, context, next) {
    const resolved = next(specifier, context);
    return specifier === '@kynesyslabs/dacs-client/node-wallet' && context.parentURL?.endsWith('/src/step-wallet.mjs') ? { ...resolved, url: `${resolved.url}?entry` } : resolved;
  },
  load(url, context, next) {
    if (!url.endsWith('?entry')) return next(url, context);
    const real = url.slice(0, -'?entry'.length);
    return { format: 'module', shortCircuit: true, source: `
      import {observed} from '${import.meta.url}';
      import {openKeystoreWalletSession as real} from '${real}';
      export * from '${real}';
      export const openKeystoreWalletSession = options => observed(real, options);` };
  },
});
