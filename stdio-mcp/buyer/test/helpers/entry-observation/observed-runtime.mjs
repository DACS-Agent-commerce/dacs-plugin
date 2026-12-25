import { TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
import * as real from '../../../src/runtime.mjs';
import { armed, held, live, note, observation, send } from './state.mjs';

observation.redirects.runtime = true;
export * from '../../../src/runtime.mjs';

/**
 * One close for each part: the first call runs the real one, every call gets the same promise. `isArmed` rejects after the real close ended,
 * and `holdClose` keeps it open until the test lets it go. */
function closeOnce(part, seen, isArmed, label) {
  let closing = null;
  return () => {
    seen.closeCalls++;
    if (closing) return closing;
    const real = part.close();
    seen.closeState = 'pending';
    if (label) note(`${label}-start`);
    closing = isArmed() ? real.then(() => { throw new Error('test close refused'); }) : armed.holdClose ? real.then(() => { const released = held('releaseClose'); send('entry-observation-close-held'); return released; }) : real;
    const settled = state => () => { seen.closeState = state; if (label) note(`${label}-settled`); };
    closing.then(settled('resolved'), settled('rejected'));
    return closing;
  };
}

/** Lets the disconnect signal of the entry be aborted before anything listens to it. Only the first controller that server.mjs makes is meant. */
function abortFirstController() {
  const Real = globalThis.AbortController;
  globalThis.AbortController = class extends Real {
    constructor() {
      super();
      if (!new Error().stack.split('\n')[2].includes('/src/server.mjs')) return;
      globalThis.AbortController = Real;
      this.abort();
      observation.leftBeforeListener = true;
    }
  };
}

export async function createPurchaseRuntime(env, deps) {
  const configured = process.env.DACS_TEST_ENTRY_PURCHASE_CONFIG ? JSON.parse(process.env.DACS_TEST_ENTRY_PURCHASE_CONFIG) : null;
  const badPin = { trustedNode: { chainIdentity: TP1_APPROVED_IDENTITY_RECORD.chainIdentity, publicKey: '' }, approvalOrigin: 'https://buyer.invalid' };
  const overrides = configured ?? (process.env.DACS_TEST_ENTRY_BAD_PIN === '1' ? badPin : undefined);
  const runtime = await real.createPurchaseRuntime(env, overrides ? { ...deps, purchaseConfig: overrides } : deps);
  if (process.env.DACS_TEST_ENTRY_OBSERVATION_LEFT_EARLY === '1') abortFirstController();
  return runtime;
}

export function createPurchaseFactory(config, seams) {
  const factory = real.createPurchaseFactory(config, seams);
  const seen = { id: observation.factories.length, getCalls: 0, built: false, heldStepCalls: 0, closeCalls: 0, closeState: 'idle', badPinRefused: false };
  observation.factories.push(seen);
  const close = closeOnce(factory, seen, () => armed.factoryClose === 'reject');
  live.factoryClose = close;
  return Object.freeze({
    ...factory,
    async get() {
      seen.getCalls++;
      try { return await factory.get(); } catch (error) {
        seen.badPinRefused ||= error?.code === 'purchase_composition_invalid' && error.details?.field === 'trustedNode';
        throw error;
      } finally { seen.built = factory.built(); }
    },
    close,
    built: () => factory.built(),
    heldStep(purchaseId) { seen.heldStepCalls++; return factory.heldStep(purchaseId); },
  });
}

export function createDisplayListingVerifier(config, seams) {
  const port = real.createDisplayListingVerifier(config, seams), seen = { id: observation.ports.length, readyCalls: 0, closeCalls: 0, closeState: 'idle' };
  observation.ports.push(seen);
  return Object.freeze({ ...port, ready() { seen.readyCalls++; return port.ready(); }, close: closeOnce(port, seen, () => false, 'port-close') });
}
