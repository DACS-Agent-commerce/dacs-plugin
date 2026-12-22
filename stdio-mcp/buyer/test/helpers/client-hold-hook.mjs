import {readFileSync} from 'node:fs';
import {registerHooks} from 'node:module';
import {pathToFileURL} from 'node:url';

/** Opens only the installed client's known purchase switch in an isolated test process. */
export function registerClientHoldFixture() {
  if (process.env.NODE_ENV !== 'test') throw new Error('test process required');
  const state = pathToFileURL(process.env.DACS_TEST_CLIENT_STATE_FILE);
  const line = readFileSync(state, 'utf8').replace(/^\/\/.*$/gm, '').trim();
  if (line === "export const PURCHASE_ADMISSION = 'testnet-tp1';") return;
  if (line !== "export const PURCHASE_ADMISSION = 'held';") throw new Error('unknown purchase switch');
  const fixture = new URL('../fixtures/client-hold-open.mjs', import.meta.url).href;
  registerHooks({resolve(specifier, context, next) {
    const resolved = next(specifier, context);
    return resolved.url === state.href ? {...resolved, url: fixture} : resolved;
  }});
}
registerClientHoldFixture();
