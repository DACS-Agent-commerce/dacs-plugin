// Records what one test process tries to reach: each outgoing connection and name lookup, which it also refuses, each entry into the `stage` of
// the built wrapper, and each request to a seller. Load it last, so that it sees an import before the hooks loaded earlier do.
import dgram from 'node:dgram';
import dns from 'node:dns';
import {readFileSync} from 'node:fs';
import {registerHooks, syncBuiltinESMExports} from 'node:module';
import {isIP, Socket} from 'node:net';
import {armBuyerTestEvents, openBuyerTestCounts, recordBuyerTestEvent} from './test-counts.mjs';

if (process.env.NODE_ENV !== 'test') throw refusal();
function refusal() { return new Error('test observation refused'); }

/** Records the target and returns the error for the caller. */
function refused(target) {
  recordBuyerTestEvent({kind: 'network', target});
  return Object.assign(new Error('test network refused'), {code: 'test_network_refused'});
}
/** The path of a local socket or the host and port, as `connect` was given them. `net.connect` hands its arguments on as one list. */
function targetOf([first, second]) {
  const given = Array.isArray(first) ? first[0] : first;
  if (given !== null && typeof given === 'object') return given.path || `${given.host ?? 'localhost'}:${given.port}`;
  return Number.isNaN(Number(given)) ? given : `${typeof second === 'string' ? second : 'localhost'}:${given}`;
}
/** Fails as a real connection does: after the call has returned, so that the caller's listeners are in place, and with writes waiting until then. */
Socket.prototype.connect = function (...given) {
  const error = refused(targetOf(given));
  this.connecting = true;
  setImmediate(() => this.destroy(error));
  return this;
};
for (const [name, start] of [['connect', 0], ['send', 1]]) {
  dgram.Socket.prototype[name] = function (...given) {
    const rest = given.slice(start), host = rest.find(value => typeof value === 'string') ?? 'localhost';
    throw refused(`${host}:${rest.findLast(value => typeof value === 'number')}`);
  };
}
for (const [owner, isPromise] of [[dns, false], [dns.Resolver.prototype, false], [dns.promises, true], [dns.promises.Resolver.prototype, true]]) {
  for (const name of Object.getOwnPropertyNames(owner).filter(key => /^(?:lookup|lookupService|reverse|resolve\w*)$/.test(key))) {
    owner[name] = new Proxy(owner[name], {apply(query, self, given) {
      // An address needs no query. The page server's own `listen` asks for one.
      if (name === 'lookup' && isIP(given[0])) return Reflect.apply(query, self, given);
      const error = refused(String(given[0]));
      return isPromise ? Promise.reject(error) : process.nextTick(given.at(-1), error);
    }});
  }
}
syncBuiltinESMExports();

const STAGE = 'const stage = async (kind, card, lines, digestBody, spendOs, execute, extra, intent) => {';
const counts = new URL('./test-counts.mjs', import.meta.url).href, wrapper = new URL('../../../dist/server.js', import.meta.url).href;
/** Returns the text up to the start of the function's body and the rest. A wrapper that does not hold the line exactly once is refused. */
function atStage(source) {
  const [before, after, ...more] = source.split(STAGE);
  if (after === undefined || more.length) throw refusal();
  return [before + STAGE, after];
}
atStage(readFileSync(new URL(wrapper), 'utf8'));

/** Records an entry as the first statement of `stage`, before its stop check. `tool` is the kind that the wrapper names. */
export const stageHook = registerHooks({load(url, context, nextLoad) {
  const loaded = nextLoad(url, context);
  if (url !== wrapper) return loaded;
  if (loaded.format !== 'module') throw refusal();
  const [before, after] = atStage(Buffer.from(loaded.source).toString('utf8'));
  armBuyerTestEvents('staging');
  return {...loaded, source: `import {recordBuyerTestEvent} from "${counts}";
${before}
        recordBuyerTestEvent({kind: 'staging', tool: kind});${after}`};
}});

const MARK = '?observe=send', client = new URL('./dacs/', import.meta.resolve('@kynesyslabs/dacs-client')).href;
/** Wraps the seller connector that the installed client imports, whichever module another hook puts there, and records each `send` before it runs. */
export const sellerHook = registerHooks({
  resolve(specifier, context, nextResolve) {
    const resolved = nextResolve(specifier, context);
    return specifier === './seller-https-connector.mjs' && context.parentURL?.startsWith(client) ? {...resolved, url: resolved.url + MARK} : resolved;
  },
  load(url, context, nextLoad) {
    if (!url.endsWith(MARK)) return nextLoad(url, context);
    const source = url.slice(0, -MARK.length);
    armBuyerTestEvents('seller');
    return {format: 'module', shortCircuit: true, source: `
      import {recordBuyerTestEvent} from "${counts}";
      import {createSellerHttpsConnector as create} from "${source}";
      export * from "${source}";
      export function createSellerHttpsConnector(...given) {
        const connector = create(...given);
        return Object.freeze({...connector, send(options) {
          recordBuyerTestEvent({kind: 'request', channel: 'seller', name: options.method + ' ' + options.path.split('?')[0], authenticated: false});
          return connector.send(options);
        }});
      }`};
  },
});
openBuyerTestCounts();
armBuyerTestEvents('network');
