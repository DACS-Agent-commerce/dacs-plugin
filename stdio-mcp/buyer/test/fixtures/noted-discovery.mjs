// tools-discovery.mjs as server.mjs imports it, in tests of a shown Listing. The real registration and the real projection run.
import { registerDiscoveryTools as real } from '../../src/tools-discovery.mjs';

export * from '../../src/tools-discovery.mjs';
/** Every call of the projection, as `{row, error}`: the reader's own row, as it was before the call, and what the projection threw. */
export const projections = [];
export const registerDiscoveryTools = (server, parts) => real(server, { ...parts, async projectListing(row, request) {
  const seen = { row: structuredClone(row), error: undefined };
  projections.push(seen);
  try { return await parts.projectListing(row, request); } catch (error) { seen.error = error; throw error; }
} });
