// Gives one public seller address a server that the test owns. Only `net.Socket.prototype.connect` is replaced: the TCP connect
// to SELLER_ADDRESS:443 goes to a TLS server on loopback, and every other connect that leaves this machine is refused. The
// installed client still resolves and checks the address, checks the certificate for that address and applies its header rules.
// The flows call `assertSellerRedirected` before each client call that may contact the seller: without the redirect a test fails and sends nothing.
import assert from 'node:assert/strict';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import { once } from 'node:events';
import { createLoopbackTestTlsMaterial } from './loopback-test-tls.mjs';

/**
 * The public address that stands for the seller. No test packet reaches it. A private, loopback or documentation address does not
 * work here: the client refuses each of them as not public before it opens a connection, so no seller answer could be tested.
 */
export const SELLER_ADDRESS = '8.8.8.8';
export const SELLER_ENDPOINT = `https://${SELLER_ADDRESS}/`;
const HTTPS_PORT = 443;
const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);
let redirect = null;

// Node calls connect with its own normalized [options, callback] list, with an options object, or with a port and a host.
function connectTarget(args) {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  const options = first !== null && typeof first === 'object' ? first : { port: first, host: typeof args[1] === 'string' ? args[1] : undefined };
  return { options, callback: (Array.isArray(args[0]) ? args[0] : args).find(value => typeof value === 'function') };
}

function replaceConnect(port) {
  const { connect } = net.Socket.prototype, connects = [], refused = [];
  redirect = net.Socket.prototype.connect = function (...args) {
    const { options, callback } = connectTarget(args), { host = 'localhost' } = options;
    if (options.path || LOOPBACK.has(host)) return connect.apply(this, args);
    const target = `${host}:${options.port}`;
    if (host === SELLER_ADDRESS && Number(options.port) === HTTPS_PORT) {
      connects.push(target);
      return connect.call(this, { ...options, host: '127.0.0.1', port }, callback);
    }
    refused.push(target);
    // A connect fails after its caller has added its listeners.
    setImmediate(() => this.destroy(new Error(`the test refuses a connection to ${target}`)));
    return this;
  };
  return { connects, refused, restore() { net.Socket.prototype.connect = connect; redirect = null; } };
}

/** Throws unless every connect of this process goes through the redirect of `serveSeller`. */
export function assertSellerRedirected() {
  assert.ok(redirect !== null && net.Socket.prototype.connect === redirect, 'the seller address is not redirected to this machine, so nothing may contact it');
}

/**
 * Serves `answer` as the seller at SELLER_ENDPOINT until the test ends. `answer({method, path, headers, body})` returns
 * `{status, headers, body}`. `connects` lists each connect the client made to the seller address, `refused` each other
 * connect that would have left this machine, and `requests` each request the server received. `certificateAddress` is the
 * address the seller's certificate names; this process trusts that certificate until the test ends.
 */
export async function serveSeller(t, answer, { certificateAddress = SELLER_ADDRESS } = {}) {
  const material = createLoopbackTestTlsMaterial({ san: `IP:${certificateAddress}` }), requests = [];
  const server = https.createServer(material, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const request = { method: req.method, path: req.url, headers: req.headers, body: Buffer.concat(chunks) };
    requests.push(request);
    try {
      const { status, headers, body } = await answer(request);
      res.writeHead(status, headers).end(body);
    } catch (error) {
      t.diagnostic(`the test seller failed: ${error.stack}`);
      res.destroy();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const trusted = tls.getCACertificates('default');
  tls.setDefaultCACertificates([...trusted, material.cert]);
  const { connects, refused, restore } = replaceConnect(server.address().port);
  t.after(async () => {
    restore();
    tls.setDefaultCACertificates(trusted);
    server.close();
    server.closeAllConnections();
    await once(server, 'close');
  });
  return { connects, refused, requests };
}
