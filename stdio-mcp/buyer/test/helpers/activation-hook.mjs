import {registerHooks} from 'node:module';
import {STDIO_PURCHASE_ACTIVATION as heldConstant} from '../../src/activation.mjs';

/** Selects a test activation for this process and rejects non-test or unknown selections. */
export function registerActivationFixture() {
  const selector = process.env.DACS_TEST_ACTIVATION_FIXTURE;
  if (process.env.NODE_ENV !== 'test' || !['held', 'testnet-tp1'].includes(selector)) {
    throw new Error('test activation refused');
  }
  const activation = new URL('../../src/activation.mjs', import.meta.url).href;
  const fixture = new URL(`../fixtures/activation-${selector}.mjs`, import.meta.url).href;
  registerHooks({resolve(specifier, context, next) {
    const resolved = next(specifier, context);
    return resolved.url === activation ? {...resolved, url: fixture} : resolved;
  }});
}

registerActivationFixture();
if (process.send) {
  const {STDIO_PURCHASE_ACTIVATION: activationValue} = await import('../../src/activation.mjs');
  process.send({kind: 'dacs-test-activation', heldConstant, activationValue});
}
