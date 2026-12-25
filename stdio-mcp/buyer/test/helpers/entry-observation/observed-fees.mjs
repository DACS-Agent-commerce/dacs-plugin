// The entry loads this module inside its first purchase call, so holding it here holds exactly that moment.
import { armed, held, observation, send } from './state.mjs';

observation.redirects.fees = true;
if (armed.holdImport) {
  const released = held('releaseImport');
  send('entry-observation-import-held');
  await released;
}
export * from '../../../src/fee-ceilings.mjs';
