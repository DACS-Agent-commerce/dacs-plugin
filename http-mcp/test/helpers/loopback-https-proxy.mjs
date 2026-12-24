// Ephemeral loopback HTTPS reverse proxy in front of an HTTP test harness.
// Uses createLoopbackTestTlsMaterial() and forwards requests with x-forwarded-proto/host.
import http from 'node:http';
import https from 'node:https';
import { createLoopbackTestTlsMaterial } from './loopback-test-tls.mjs';

/**
 * Starts an HTTPS server on 127.0.0.1 that proxies every request to `targetOrigin` (HTTP)
 * with `x-forwarded-proto: https` and `x-forwarded-host` set to the proxy's host.
 * Returns `{ origin, cert, close() }`.
 */
export async function startLoopbackHttpsProxy(targetOrigin) {
  const target = new URL(targetOrigin);
  const { key, cert } = createLoopbackTestTlsMaterial({ san: 'IP:127.0.0.1' });
  const server = https.createServer({ key, cert }, (req, res) => {
    const proxyOrigin = `127.0.0.1:${server.address().port}`;
    const headers = { ...req.headers, 'x-forwarded-proto': 'https', 'x-forwarded-host': proxyOrigin };
    const upstream = http.request({
      hostname: target.hostname,
      port: target.port,
      path: req.url,
      method: req.method,
      headers,
    }, (upRes) => {
      res.writeHead(upRes.statusCode ?? 502, upRes.headers);
      upRes.pipe(res);
    });
    upstream.on('error', () => {
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' });
      res.end('{"error":"bad_gateway"}');
    });
    req.pipe(upstream);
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
