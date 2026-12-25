// Test-only pass-through hook for `./engine-pay.mjs` in `buyer-adapter.mjs`.
// Hands the adapter's exact argument object by identity to the real `createPayDriver`, keeps the returned driver for the test,
// and returns it unchanged. Refuses outside NODE_ENV=test.
import { registerHooks } from 'node:module';

const KEY = Symbol.for('dacs.buyer.test.payDriverHook');

export function registerPayDriverHook() {
  if (process.env.NODE_ENV !== 'test') throw new Error('test process required');
  if (globalThis[KEY]) return globalThis[KEY];
  const state = { drivers: [], args: [], onCreate: null };
  globalThis[KEY] = state;
  const target = new URL('../../src/engine-pay.mjs', import.meta.url).href;
  const adapter = new URL('../../src/buyer-adapter.mjs', import.meta.url).href;
  const wrapperUrl = `${target}?pay-driver-hook=1`;
  registerHooks({
    resolve(specifier, context, next) {
      if (specifier === './engine-pay.mjs' && context.parentURL === adapter) {
        return { url: wrapperUrl, shortCircuit: true };
      }
      return next(specifier, context);
    },
    load(url, context, next) {
      if (url === wrapperUrl) {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
import { createPayDriver as realCreatePayDriver } from ${JSON.stringify(target)};
const state = globalThis[Symbol.for('dacs.buyer.test.payDriverHook')];
export function createPayDriver(ports) {
  state.args.push(ports);
  const driver = realCreatePayDriver(ports);
  state.drivers.push(driver);
  state.onCreate?.(driver, ports);
  return driver;
}
`,
        };
      }
      return next(url, context);
    },
  });
  return state;
}

export const payDriverHook = registerPayDriverHook();
