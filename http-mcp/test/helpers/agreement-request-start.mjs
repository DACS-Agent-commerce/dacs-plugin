// Helpers for Agreement request Start tests over the hooked purchase page, real Start flow, real gate and real stage.
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { portalHarness } from './portal-auto-harness.mjs';

/** A promise whose settlement is controlled by the caller. */
export function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

/**
 * Mounts the hooked purchase page for one purchase and wires its embedded wallet and Start module to `session` and `startIntent`.
 * `fetchImpl` handles every page `api()` call (by default forwarding relative URLs through `globalThis.fetch` and `globalThis.location`).
 */
export async function mountHookedPurchasePage({ id, token, address, session, startIntent, fetchImpl } = {}) {
  const transport = fetchImpl ?? ((url, init) => globalThis.fetch(new URL(url, globalThis.location), init));
  const h = portalHarness(null, async () => ({ ok: true, data: {} }), { page: 'hooked', pageSdk: true, token, transport, fixture: { id, address } });
  h.context.realProvider = {
    isDacsEmbeddedWallet: true,
    isLocked: () => session.isLocked(),
    writeProfile: () => session.getWriteProfile?.() ?? null,
    request: (args, opts) => session.request(args, opts),
    setRelayAccess: (capability) => session.setRelayAccess(capability),
  };
  h.context.realStartIntent = startIntent;
  vm.runInContext('provider = realProvider; walletSource = "embedded"; startIntent = realStartIntent;', h.context);
  await h.start(id);
  const flow = h.document.getElementById('flow');
  const logNode = h.document.getElementById('log');
  const button = (buttonId) => flow.querySelectorAll('button').find((node) => node.attributes.id === buttonId) ?? null;
  const clickButton = (buttonId) => {
    const target = button(buttonId);
    assert.ok(target, `button ${buttonId} is present on the purchase page`);
    return target.fire('click');
  };
  return {
    h,
    flow,
    log: () => logNode.text,
    nodes: () => [...flow.children],
    button,
    clickStart: () => clickButton('dacs-sign-agreement'),
    clickRecheck: () => clickButton('dacs-recheck'),
  };
}

/**
 * Wraps a real intent gate with a pass-through observer that records `beginStart` and `finish` calls and their tokens
 * without altering any gate method or return value.
 */
export function observeGate(rawGate, events = []) {
  const finishes = [];
  const begins = [];
  const gate = Object.freeze({
    ...rawGate,
    get active() { return rawGate.active; },
    get lastRefusal() { return rawGate.lastRefusal; },
    get fencesSdk() { return rawGate.fencesSdk; },
    beginStart(wallet) {
      const fence = rawGate.beginStart(wallet);
      begins.push(fence);
      events.push(['gate:begin', fence]);
      return fence;
    },
    finish(fence) {
      finishes.push(fence);
      events.push(['gate:finish', fence]);
      return rawGate.finish(fence);
    },
  });
  return { gate, begins, finishes, events };
}

/**
 * Wraps a real stage5 function with a pass-through observer that records each invocation, holds its resolved result until
 * `hold()` (if returned) settles, and returns the exact object that `rawStage5` returned.
 */
export function observeStage5(rawStage5, { events = [], onResult = null } = {}) {
  const calls = [];
  const stage5 = async (args) => {
    const entry = { args, keys: Object.keys(args).sort(), result: undefined, error: undefined };
    calls.push(entry);
    events.push(['stage5:enter', entry]);
    try {
      const result = await rawStage5(args);
      entry.result = result;
      events.push(['stage5:raw', result]);
      if (onResult) await onResult(result, entry);
      events.push(['stage5:resolved', result]);
      return result;
    } catch (error) {
      entry.error = error;
      events.push(['stage5:rejected', error]);
      throw error;
    }
  };
  return { stage5, calls, events };
}
