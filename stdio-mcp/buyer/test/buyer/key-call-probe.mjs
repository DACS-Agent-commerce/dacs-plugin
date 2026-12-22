// Counts real key calls of the installed wallet SDK. Preload it with --import and the query members
// `origin`, `counts` and `integrity`. It never signs by itself and never changes a signature.
import {AsyncLocalStorage} from 'node:async_hooks';
import {readFileSync, renameSync, writeFileSync} from 'node:fs';
import {registerHooks} from 'node:module';
import {routeToFixture} from './fixture-node.mjs';

const STATE = Symbol.for('dacs.test.key-call-probe');
const BARE_HASH = /^[0-9a-f]{64}$/;
/** The modules whose key entries are wrapped, by path under the SDK's build folder, with the class each one exports. */
const TARGETS = {'websdk/demosclass.js': 'Demos', 'encryption/Cryptography.js': 'Cryptography'};
const lockfile = new URL('../../node_modules/.package-lock.json', import.meta.url);

/** Return the key calls counted so far. Throws when no probe was installed for this path. */
export function readKeyCallCounts(countsPath) {
  return JSON.parse(readFileSync(countsPath + '.key', 'utf8'));
}

/** Throw unless this process loaded the probe and both key entries of the wallet SDK went through it. */
export function requireKeyCallProbe() {
  const wrapped = globalThis[STATE]?.wrapped ?? [];
  if (Object.values(TARGETS).some(name => !wrapped.includes(name))) throw new Error('the key probe did not wrap the wallet SDK');
}

function wrapDemos({prototype}, context) {
  const {sign, signMessage} = prototype;
  prototype.sign = function countedSign(...args) {
    return context.run('transactionSignatures', () => Reflect.apply(sign, this, args));
  };
  prototype.signMessage = function countedSignMessage(message, options) {
    const kind = options?.raw === true && BARE_HASH.test(message) ? 'rpcSignatures' : 'artifactSignatures';
    return context.run(kind, () => Reflect.apply(signMessage, this, [message, options]));
  };
}

function wrapCryptography(Cryptography, context, count) {
  const {sign} = Cryptography;
  Cryptography.sign = function countedKeyCall(message, privateKey) {
    // The SDK also signs request headers without signMessage. Those messages are bare hashes.
    const text = typeof message === 'string' ? message : Buffer.from(message).toString('utf8');
    count(context.getStore() ?? (BARE_HASH.test(text) ? 'rpcSignatures' : 'artifactSignatures'));
    return Reflect.apply(sign, this, [message, privateKey]);
  };
}

/** Wrap the wallet SDK's key entries before it loads. Throws for another archive or a second install. */
export function installKeyCallProbe({countsPath, expectedArchiveIntegrity}) {
  if (globalThis[STATE]) throw new Error('the key probe is already installed');
  const installed = JSON.parse(readFileSync(lockfile, 'utf8')).packages['node_modules/@kynesyslabs/demosdk'];
  if (installed.integrity !== expectedArchiveIntegrity) throw new Error('the installed wallet SDK is not the expected archive');
  const counts = {artifactSignatures: 0, transactionSignatures: 0, rpcSignatures: 0}, context = new AsyncLocalStorage();
  const save = () => {
    const temporary = `${countsPath}.key.${process.pid}`;
    writeFileSync(temporary, JSON.stringify(counts));
    renameSync(temporary, countsPath + '.key');
  };
  const count = kind => { counts[kind]++; save(); };
  const wrapped = [];
  globalThis[STATE] = {wrapped, wrap(name, value) {
    if (name === 'Demos') wrapDemos(value, context);
    else wrapCryptography(value, context, count);
    wrapped.push(name);
  }};
  registerHooks({load(url, loadContext, next) {
    const result = next(url, loadContext);
    const target = Object.keys(TARGETS).find(path => url.endsWith('/@kynesyslabs/demosdk/build/' + path));
    if (!target) return result;
    const name = TARGETS[target];
    return {...result, source: `${Buffer.from(result.source).toString('utf8')}
globalThis[Symbol.for('dacs.test.key-call-probe')].wrap('${name}', ${name});`};
  }});
  save();
}

const {search, searchParams} = new URL(import.meta.url);
if (search) {
  const names = [...searchParams.keys()].sort();
  if (names.join() !== 'counts,integrity,origin' || [...searchParams.values()].includes('')) throw new Error('key probe query refused');
  globalThis.fetch = routeToFixture(searchParams.get('origin'));
  installKeyCallProbe({countsPath: searchParams.get('counts'), expectedArchiveIntegrity: searchParams.get('integrity')});
}
