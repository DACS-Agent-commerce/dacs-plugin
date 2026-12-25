// Local servers that take a connection and give no whole answer, for tests of a time limit and of a close.
import { once } from 'node:events';
import { createServer as createHttpServer } from 'node:http';
import https from 'node:https';
import { createServer } from 'node:net';
import { SELLER_ADDRESS } from '../../../../http-mcp/test/helpers/seller-connection.mjs';

// A key that both sides have takes the place of a certificate. The connection is a real TLS connection.
const TLS = { ciphers: 'PSK-AES128-GCM-SHA256', minVersion: 'TLSv1.2', maxVersion: 'TLSv1.2' }, SHARED_KEY = Buffer.alloc(16, 7);

/** Listens on this machine alone. `asked(n)` resolves once `n` requests or connections are there, `ended()` once every connection has ended.
 * `drop()` cuts every connection, also each later one. */
async function listen(t, server, askedBy) {
  const sockets = new Set(), waiting = [];
  let count = 0, isDropped = false;
  const noteAsked = () => { count++; for (const { n, resolve } of waiting) if (count >= n) resolve(); };
  server.on('connection', socket => {
    sockets.add(socket);
    socket.on('error', () => {}).on('close', () => sockets.delete(socket));
    // A connection that nobody reads never notices its end.
    if (askedBy === 'connection') { socket.resume(); noteAsked(); }
    if (isDropped) socket.destroy();
  });
  if (askedBy === 'request') server.on('request', noteAsked);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const drop = () => { isDropped = true; for (const socket of sockets) socket.destroy(); };
  t.after(() => { drop(); server.close(); });
  return {
    port: server.address().port, drop, count: () => count, open: () => sockets.size,
    asked: n => new Promise(resolve => { if (count >= n) resolve(); else waiting.push({ n, resolve }); }),
    ended: async () => { while (sockets.size) await once([...sockets][0], 'close'); },
  };
}

/** The two silent sellers: one accepts the connection and never answers, the other sends the head of its answer and then stops. */
export const SILENT_SELLERS = {
  'accepts the connection and never answers': t => listen(t, createServer(), 'connection'),
  'sends the head of its answer and then stops': t => listen(t, https.createServer({ ...TLS, pskCallback: () => SHARED_KEY }, (request, response) => {
    request.resume();
    response.writeHead(200, { 'content-type': 'application/json' });
    response.flushHeaders();
  }), 'request'),
};
/** A node that takes each request and never answers. */
export const silentNode = t => listen(t, createHttpServer(), 'request');

/**
 * The installed client's own connector for its requests to a seller, with a connection to `port` on this machine. Its checks, its time limit
 * and the way it ends a request are the shipped ones.
 */
export async function connectorTo(port) {
  // The query gives this module beside the double that the other tests put in its place.
  const { createSellerHttpsConnector } = await import('../../node_modules/@kynesyslabs/dacs-client/src/dacs/seller-https-connector.mjs?own');
  return createSellerHttpsConnector({ resolveHost: async () => [SELLER_ADDRESS], request: (options, onResponse) => https.request({ ...options, ...TLS, port,
    lookup: (_host, { all }, done) => all ? done(null, [{ address: '127.0.0.1', family: 4 }]) : done(null, '127.0.0.1', 4),
    pskCallback: () => ({ psk: SHARED_KEY, identity: 'test' }), checkServerIdentity: () => undefined }, onResponse) });
}
