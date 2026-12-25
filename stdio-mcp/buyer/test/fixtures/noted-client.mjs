// The installed client as runtime.mjs imports it, in the test on the oldest Node. The real verifier factory runs.
import { createListingVerifier as real } from '@kynesyslabs/dacs-client';

export * from '@kynesyslabs/dacs-client';
/** Every call of the verifier factory, as `{options, error}`. */
export const verifiers = [];
export function createListingVerifier(options) {
  const seen = { options, error: undefined };
  verifiers.push(seen);
  try { return real(options); } catch (error) { seen.error = error; throw error; }
}
