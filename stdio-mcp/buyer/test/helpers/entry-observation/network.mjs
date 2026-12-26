// Sends the two reserved addresses of the entry's settings to the local doubles. Any other request throws and is counted.
import * as util from 'node:util';
import { observation } from './state.mjs';

if (process.env.NODE_ENV !== 'test' || process.env.DACS_TEST_ENTRY_OBSERVATION !== '1') throw new Error('test process required');
if (typeof util.getCallSites !== 'function') throw new Error('Entry observation requires Node 22 or later with util.getCallSites.');
const real = globalThis.fetch;
const doubles = new Map([['https://rpc.invalid', process.env.DACS_TEST_NODE_DOUBLE], ['https://directory.invalid', process.env.DACS_TEST_DIRECTORY_DOUBLE]]);

globalThis.fetch = async (input, init) => {
  const asked = new URL(input?.url ?? input), double = doubles.get(asked.origin);
  if (!double) {
    observation.foreignRequests++;
    throw new Error('unexpected address');
  }
  const headers = new Headers(init?.headers);
  if (init?.method === 'POST' || init?.body !== undefined) {
    // The verified enrollment reader opens its own node owner over the entry owner's fetch.
    // Other observers use the entry owner directly, including the display reader after publication.
    const calls = util.getCallSites(16);
    const isEnrollment = calls.some(({ functionName, scriptName }, i) => functionName === 'fetchImpl'
      && scriptName.endsWith('/wallet/node-wallet-session.mjs') && calls[i + 1]?.scriptName === scriptName && calls[i + 1].functionName === 'fetchImpl');
    const reader = Object.keys(init?.headers ?? {})[0] === 'content-type' ? 'admission' : isEnrollment ? 'enrollment' : 'authority';
    headers.set('x-dacs-test-reader', reader);
  }
  const response = await real(double + asked.pathname + asked.search, { ...init, headers });
  return Object.defineProperty(response, 'url', { value: asked.href });
};

if (process.env.DACS_TEST_SELLER_DOUBLE && process.env.DACS_TEST_SELLER_ORIGIN) {
  const { sellers } = await import('../seller-connector-hook.mjs');
  const sellerDouble = process.env.DACS_TEST_SELLER_DOUBLE;
  const routes = new Proxy({}, {
    get(_target, route) {
      if (typeof route !== 'string') return undefined;
      return async ({ origin, method, path, headers, body }) => {
        const response = await real(sellerDouble, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ origin, method, path, headers, body: body ? Buffer.from(body).toString('base64') : null }),
        });
        const answer = await response.json();
        if (answer.hold || answer.close) return answer;
        return { ...answer, body: answer.body ? Buffer.from(answer.body, 'base64') : new Uint8Array() };
      };
    },
  });
  sellers.set(process.env.DACS_TEST_SELLER_ORIGIN, { routes });
}
