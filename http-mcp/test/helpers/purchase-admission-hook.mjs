import { registerHooks } from 'node:module';
import { afterEach, beforeEach } from 'node:test';
import { setAdmission } from './purchase-admission-double.mjs';

const state = new URL('./dacs/purchase-admission-state.mjs', import.meta.resolve('@kynesyslabs/dacs-client')).href;
const replacement = new URL('./purchase-admission-double.mjs', import.meta.url).href;
registerHooks({
  resolve(specifier, context, next) {
    const resolved = next(specifier, context);
    return resolved.url === state ? { ...resolved, url: replacement } : resolved;
  },
});
beforeEach(() => setAdmission('testnet-tp1'));
afterEach(() => setAdmission('held'));
