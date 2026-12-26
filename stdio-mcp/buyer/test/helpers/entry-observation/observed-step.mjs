// The pass clock stands still during each wallet pass. The real step bridge registers each session and snapshots show only its lock state.
import { AsyncLocalStorage } from 'node:async_hooks';
import { createStepSessionOpener as opener, stepBridgeFor as bridge } from '../../../src/step-wallet.mjs';
import { live } from './state.mjs';

export * from '../../../src/step-wallet.mjs';

/** Give each manual wallet pass its own start time. Reads outside the pass use the supplied clock. */
export function createStepSessionOpener(options) {
  const passTime = new AsyncLocalStorage();
  const clock = { now: () => passTime.getStore() ?? options.clock.now() };
  const open = opener({ ...options, clock });
  return async (...args) => {
    const session = await open(...args);
    return Object.freeze({ ...session, runStep: (...inputs) => passTime.run(options.clock.now(), () => session.runStep(...inputs)) });
  };
}

export function stepBridgeFor(router) {
  const track = router.trackStep;
  router.trackStep = function (composition) {
    const release = track.call(this, composition);
    live.walletLocks.push(() => composition.wallet.isLocked());
    return release;
  };
  return bridge(router);
}
