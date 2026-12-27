import { registerHooks } from 'node:module';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
const { env, coords, early, fails, display, trustedNode, approvalOrigin } = JSON.parse(process.argv[2]);
const at = name => new URL('../../../src/' + name, import.meta.url).href, loading = Promise.withResolvers(), gate = Promise.withResolvers();
const seen = { creates: 0, closes: 0 };
globalThis.__LEAVE__ = { gate: gate.promise, create() {
  seen.creates++;
  let closed = false;
  return { heldStep: () => null, built: () => !closed,
    async get() { if (closed) throw Object.assign(Error('closed'), { code: 'purchase_composition_closed' }); return { adapter: { async buy() { throw Object.assign(Error('stopped here'), { code: 'writes_stopped' }); }, async resume() {} } }; },
    async ready() { return { verifier: { async verify() { throw Object.assign(Error('profile_not_admitted'), { code: 'profile_not_admitted' }); } } }; },
    async close() { seen.closes++; closed = true; if (fails) throw Object.assign(Error('PRIVATE_MESSAGE', { cause: Error('PRIVATE_PATH /somewhere/buyer.keystore') }), { code: 'purchase_close_incomplete' }); } };
} };
const substitutes = new Map([
  ['./runtime.mjs', display ? './display.mjs' : './purchase.mjs'],
  ['./fee-ceilings.mjs', './loading.mjs'],
]);
if (display) substitutes.set('./listing.mjs', './listing.mjs');
registerHooks({
  resolve(spec, ctx, next) {
    if (ctx.parentURL !== at('server.mjs') || !substitutes.has(spec)) return next(spec, ctx);
    if (spec === './fee-ceilings.mjs') loading.resolve();
    return { url: new URL(substitutes.get(spec), import.meta.url).href, shortCircuit: true };
  },
});
const { createBuyerServerFromEnv } = await import('../../../src/server.mjs');
const server = await createBuyerServerFromEnv(env, { runtimeDeps: { fetchImpl: async () => { throw Error('unexpected fetch'); }, purchaseConfig: { trustedNode, approvalOrigin } } });
const [a, b] = InMemoryTransport.createLinkedPair(), client = new Client({ name: 't', version: '1' });
await server.connect(a); await client.connect(b);
const asked = client.callTool({ name: display ? 'dacs_get_listing' : 'dacs_buy', arguments: coords }).then(({ structuredContent }) => structuredContent.code ?? structuredContent.purchasable, () => 'gone');
if (!display) await loading.promise;
if (!early) { gate.resolve(); seen.answer = await asked; }
await client.close();
seen.before = seen.closes;
gate.resolve();
seen.answer = await asked;
for (let left = 200; left && !seen.closes; left--) await new Promise(resolve => setTimeout(resolve, 10));
await new Promise(resolve => setImmediate(resolve));
process.stdout.write(JSON.stringify(seen));
