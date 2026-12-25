// Puts scripted sellers below the installed client's own HTTPS connector, in a test process only. The connector is the real one with its checks of
// origin, route, headers, DNS answers, sizes, deadline and the phase of a failure. Only the network under it is scripted: the TLS handshake itself
// is not run here. Import this before purchase-doubles.mjs, whose own connector then stays out, and before the client.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { registerHooks } from 'node:module';
import { Readable } from 'node:stream';
import { SELLER_ADDRESS } from '../../../../http-mcp/test/helpers/seller-connection.mjs';

if (process.env.NODE_ENV !== 'test') throw new Error('test process required');

/** The open sellers by origin, in the shape of `doubles.sellers`: `routes['METHOD path']` answers one request. */
export const sellers = new Map();
/** Every request in order, as `{origin, method, path, bodyHash, sent, cancelled}`. `sent` says that its bytes left, `cancelled` that the client let go of it. */
export const requests = [];
/** What a test did not script: a host that it did not name, or a seller that failed while it answered. A test ends with none. */
export const faults = [];

const connector = new URL('./dacs/seller-https-connector.mjs', import.meta.resolve('@kynesyslabs/dacs-client')).href, ADDRESS = SELLER_ADDRESS, PAUSE_MS = 10;
registerHooks({ resolve(specifier, context, next) {
  const resolved = next(specifier, context);
  return resolved.url === connector ? { ...resolved, url: import.meta.url } : resolved;
} });
const real = await import(`${connector}?real`);

async function resolveHost(hostname) {
  if ([...sellers.keys()].some(origin => new URL(origin).hostname === hostname)) return [ADDRESS];
  const fault = new Error(`this test names no seller at ${hostname}`);
  faults.push(fault);
  throw fault;
}

/** The answer as Node's own response. `rest` is what follows the body: the end, nothing at all (`stall`), or the body again and again (`repeat`). */
function responseOf({ status, headers = {}, body = new Uint8Array(), rest = 'end' }, seen) {
  const response = new Readable({
    read() {},
    destroy(error, done) { clearInterval(again); if (!response.readableEnded) seen.cancelled = true; done(error); },
  });
  const again = rest === 'repeat' ? setInterval(() => response.push(Buffer.from(body)), PAUSE_MS) : undefined;
  response.push(Buffer.from(body));
  if (rest === 'end') response.push(null);
  return Object.assign(response, { statusCode: status, headers, complete: rest === 'end' });
}

/** Node's `https.request` with one scripted connection. A route may answer `{hold: true}` and stay silent, or `{close: true}` and hang up. */
function request({ hostname, port, method, path, headers, maxHeaderSize }, onResponse) {
  const { origin } = new URL(`https://${hostname}:${port}`), seen = { origin, method, path, bodyHash: null, sent: false, cancelled: false };
  const req = new EventEmitter(), socket = Object.assign(new EventEmitter(), { destroy() {} });
  let isAnswered = false;
  requests.push(seen);
  async function answer(body) {
    const route = `${method} ${path}`, seller = sellers.get(origin);
    assert.equal(typeof seller?.routes[route], 'function', `the seller double has no answer for ${route}`);
    const given = await seller.routes[route]({ origin, method, path, headers, body });
    if (given.hold) return;
    isAnswered = true;
    if (given.close) req.emit('error', Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }));
    else if (Object.entries(given.headers ?? {}).flat().join('').length > maxHeaderSize) req.emit('error', Object.assign(new Error('header overflow'), { code: 'HPE_HEADER_OVERFLOW' }));
    else onResponse(responseOf(given, seen));
  }
  Object.assign(req, {
    destroy() { if (!isAnswered) seen.cancelled = true; },
    end(body) {
      Object.assign(seen, { sent: true, bodyHash: body ? createHash('sha256').update(body).digest('hex') : null });
      answer(body).catch(error => { faults.push(error); req.emit('error', error); });
    },
  });
  // The connector adds its listeners in the turn of this call.
  setImmediate(() => { req.emit('socket', socket); socket.emit('connect'); socket.emit('secureConnect'); });
  return req;
}

export const { SellerHttpsConnectorError } = real;
/** The client's own connector over the scripted network. */
export const createSellerHttpsConnector = () => real.createSellerHttpsConnector({ resolveHost, request });
