// Sends the two reserved addresses of the entry's settings to the local doubles. Any other request throws and is counted.
import { observation } from './state.mjs';

if (process.env.NODE_ENV !== 'test' || process.env.DACS_TEST_ENTRY_OBSERVATION !== '1') throw new Error('test process required');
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
    // Admission sends content-type first; the display authority reader and enrollment observer both send accept first,
    // so distinguish the enrollment observer directly so the display reader still exercises its block-2 fallback.
    const isEnrollment = /verified-enrollment-reader/.test(new Error().stack ?? '');
    const reader = isEnrollment ? 'enrollment' : Object.keys(init?.headers ?? {})[0] === 'content-type' ? 'admission' : 'authority';
    headers.set('x-dacs-test-reader', reader);
  }
  const response = await real(double + asked.pathname + asked.search, { ...init, headers });
  return Object.defineProperty(response, 'url', { value: asked.href });
};
