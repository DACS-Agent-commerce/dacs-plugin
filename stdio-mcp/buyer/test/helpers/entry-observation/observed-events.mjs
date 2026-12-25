import * as real from '../../../src/entry-events.mjs';
import { armed, held, live, note, observation, send } from './state.mjs';

observation.redirects.entryEvents = true;

/** Runs the real wiring and notes the given close and `onDone`. With NO_WIRING it wires nothing, so whatever closes then is not the entry. */
export function wireEntryShutdown(options) {
  if (process.env.DACS_TEST_ENTRY_OBSERVATION_NO_WIRING === '1') {
    send('entry-observation-wired');
    return { shutdown: async () => {} };
  }
  const seen = { transportIsObserved: options.transport === live.transport, closeCalls: 0, closeGavePromise: null, closeIsFactoryClose: null, doneCalls: 0 };
  observation.wiring.push(seen);
  function close() {
    seen.closeCalls++;
    const closing = options.close(), factory = observation.factories.at(-1);
    seen.closeGavePromise = closing instanceof Promise;
    if (factory) {
      const calls = factory.closeCalls;
      // The wrapped close gives one promise on each call, so asking once more shows whether this is that promise.
      seen.closeIsFactoryClose = calls === 1 && live.factoryClose() === closing;
      factory.closeCalls = calls;
    }
    note('factory-close-start');
    // First in line on that promise, so the note comes before the entry goes on.
    const settled = () => { note('factory-close-settled'); };
    if (seen.closeGavePromise) closing.then(settled, settled); else settled();
    return closing;
  }
  async function onDone() {
    seen.doneCalls++;
    note('done');
    if (armed.holdDone) await held('releaseDone');
    options.onDone();
  }
  const wired = real.wireEntryShutdown({ ...options, close, onDone });
  send('entry-observation-wired');
  return wired;
}
