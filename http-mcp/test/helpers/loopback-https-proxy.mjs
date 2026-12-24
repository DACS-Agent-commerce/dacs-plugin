// Ephemeral loopback HTTPS reverse proxy in front of an HTTP test harness, and the requests of a signed-in page behind it.
// Uses createLoopbackTestTlsMaterial() and forwards requests with x-forwarded-proto/host.
import http from 'node:http';
import https from 'node:https';
import { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { createLoopbackTestTlsMaterial } from './loopback-test-tls.mjs';

/**
 * Starts an HTTPS server on 127.0.0.1 that proxies every request to `target` (HTTP)
 * with `x-forwarded-proto: https` and `x-forwarded-host` set to the proxy's host.
 * `target` is an origin, or a function that returns it for an app that starts after the proxy.
 * `exchange(request, forward)`, when given, sees each request (`{ method, path, headers, body }`) and returns its answer
 * (`{ status, headers, body }`); `forward()` asks the target. Bodies are bytes. Without it every answer is the target's.
 * Returns `{ origin, cert, close() }`.
 */
export async function startLoopbackHttpsProxy(target, { exchange = (_request, forward) => forward() } = {}) {
  const targetOrigin = typeof target === 'function' ? target : () => target;
  const { key, cert } = createLoopbackTestTlsMaterial({ san: 'IP:127.0.0.1' });
  async function ask({ method, path, headers, body }) {
    const { hostname, port } = new URL(targetOrigin());
    const answer = await new Promise((resolve, reject) => {
      http.request({ hostname, port, path, method, headers: { ...headers, 'x-forwarded-proto': 'https', 'x-forwarded-host': headers.host } }, resolve)
        .on('error', reject).end(body);
    });
    return { status: answer.statusCode, headers: answer.headers, body: await buffer(answer) };
  }
  const server = https.createServer({ key, cert }, async (req, res) => {
    try {
      const request = { method: req.method, path: req.url, headers: req.headers, body: await buffer(req) };
      const { status, headers, body } = await exchange(request, () => ask(request));
      const sent = { ...headers, 'content-length': req.method === 'HEAD' && headers['content-length'] !== undefined ? headers['content-length'] : Buffer.byteLength(body) };
      delete sent['transfer-encoding'];
      delete sent.connection;
      res.writeHead(status, sent);
      res.end(body);
    } catch (error) {
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'bad_gateway', message: error.message }));
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    origin: `https://127.0.0.1:${server.address().port}`,
    cert,
    close: () => new Promise((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}

/**
 * The fetch of a page at `origin`, an HTTPS origin whose certificate is `cert`: a path or a URL of that origin goes there over
 * TLS, trusting that certificate alone, with the page's Origin header and the cookies of `jar`. Every other URL goes to `other`.
 */
export function pageFetch({ origin, cert }, jar, other = globalThis.fetch) {
  return async (input, init = {}) => {
    const url = new URL(input instanceof Request ? input.url : String(input), origin);
    if (url.origin !== origin) return other(input, init);
    const request = new Request(input instanceof Request ? input : url, init);
    const headers = { ...Object.fromEntries(request.headers), origin }, cookie = jar.header(url);
    if (cookie) headers.cookie = cookie;
    const body = Buffer.from(await request.arrayBuffer());
    const answer = await new Promise((resolve, reject) => {
      https.request(url, { method: request.method, headers: { ...headers, 'content-length': body.length }, ca: cert, agent: false, signal: request.signal }, resolve)
        .on('error', reject).end(body);
    });
    const received = new Headers();
    for (const [name, value] of Object.entries(answer.headers)) for (const one of [value].flat()) received.append(name, one);
    const response = new Response([204, 205, 304].includes(answer.statusCode) ? null : Readable.toWeb(answer), { status: answer.statusCode, headers: received });
    jar.store(response);
    return response;
  };
}
