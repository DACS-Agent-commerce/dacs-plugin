// Loader functions for the test on the oldest Node, which has no synchronous hooks. They run in a thread of their own. Three imports of the
// server's own files get a module that notes calls and runs the real one, and every address that is resolved goes to the test's port.
let port;
export function initialize(data) { ({ port } = data); }

const NOTED = [
  { importer: '/src/runtime.mjs', specifier: '@kynesyslabs/dacs-client', file: '../fixtures/noted-client.mjs' },
  { importer: '/src/server.mjs', specifier: './tools-discovery.mjs', file: '../fixtures/noted-discovery.mjs' },
  { importer: '/src/server.mjs', specifier: './runtime.mjs', file: '../fixtures/noted-runtime.mjs' },
];

export async function resolve(specifier, context, next) {
  const resolved = await next(specifier, context), noted = NOTED.find(row => row.specifier === specifier && context.parentURL?.endsWith(`/buyer${row.importer}`));
  port.postMessage(resolved.url);
  return noted ? { ...resolved, url: new URL(noted.file, import.meta.url).href } : resolved;
}
