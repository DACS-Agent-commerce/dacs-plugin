// Notes what the purchase factory builds and what the server asks of the factory, in a test process only. The real functions run: arguments,
// results, receivers and errors pass through. Import this before runtime.mjs builds and before server.mjs asks for its first purchase.
import { registerHooks } from 'node:module';

if (process.env.NODE_ENV !== 'test') throw new Error('test process required');

/**
 * `calls` has every watched call in the order they began, as `{name, args, value, error, done}`, where `done` comes with the end of an asynchronous
 * call. The one of `buildPurchaseService` also has `readers`, a copy of its four readers from before the factory went on. `run` is the
 * reconciliation's own. `gets` has every `get()` of a factory that the server made, as `{error, done}`.
 */
export const construction = { calls: [], gets: [], clear() { this.calls.length = 0; this.gets.length = 0; }, named: name => construction.calls.filter(call => call.name === name) };

const WATCHED = {
  'src/runtime.mjs': {
    './purchase-store.mjs': ['openPurchaseStore', 'buildPurchaseService'], './buyer-adapter.mjs': ['createAnchorPermitPort', 'createBuyerAdapter'],
    './reconcile.mjs': ['createReconciliation'], './keystore-address.mjs': ['readKeystoreAddress'], './wallet-for.mjs': ['createWalletFor'],
    './enrollment-source.mjs': ['openStdioEnrollmentSource'],
  },
  'src/server.mjs': { './runtime.mjs': ['createPurchaseFactory'] },
};
const observed = new URL('../fixtures/construction-observed.mjs', import.meta.url);

registerHooks({ resolve(specifier, context, next) {
  const resolved = next(specifier, context), importer = Object.keys(WATCHED).find(file => context.parentURL === new URL(`../../${file}`, import.meta.url).href);
  return importer && Object.hasOwn(WATCHED[importer], specifier) ? { ...resolved, url: `${observed.href}?of=${specifier.slice('./'.length)}` } : resolved;
} });

const note = (call, value) => {
  if (value instanceof Promise) value.then(result => { call.value = result; call.done = true; }, error => { call.error = error; call.done = true; });
  else Object.assign(call, { value, done: true });
  return value;
};
function watch(name, real, change = value => value) {
  return function watchedCall(...args) {
    const call = { name, args, value: undefined, error: undefined, done: false };
    construction.calls.push(call);
    try { return note(call, change(Reflect.apply(real, this, args), call)); } catch (error) { Object.assign(call, { error, done: true }); throw error; }
  };
}
/** What the result of a watched call is given back as. Every member is the real one, but for the one that is watched in turn. */
const RESULTS = {
  buildPurchaseService(built, call) { call.readers = { ...built.readers }; return built; },
  createReconciliation: made => Object.freeze({ ...made, run: watch('run', made.run) }),
  createPurchaseFactory: factory => Object.freeze({ ...factory, get() {
    const seen = { error: undefined, done: false };
    construction.gets.push(seen);
    return note(seen, factory.get());
  }, heldStep: id => factory.heldStep(id) }),
};

/** The exports of the module `of`, with the watched ones noted. An export that is gone throws by its name. */
export function observedExports(of, real) {
  const names = Object.values(WATCHED).flatMap(modules => modules[`./${of}`] ?? []);
  return { ...real, ...Object.fromEntries(names.map(name => {
    if (typeof real[name] !== 'function') throw new Error(`${of} has no export ${name}`);
    return [name, watch(name, real[name], RESULTS[name])];
  })) };
}
