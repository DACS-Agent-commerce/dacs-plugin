// A scripted TP-1 node over real HTTPS for the enabled server bin. It listens on 127.0.0.2, a loopback address the
// configuration's https rule does not count as a loopback host, with a one-day certificate for that address that the
// child trusts through NODE_EXTRA_CA_CERTS. Requests are answered by the tp1Node script of switch-on-world.mjs. The
// address alias satisfies the literal-host rule only; it proves the bin's HTTPS transport and binding, not a remote node.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { writeFileSync } from 'node:fs';
import { createServer } from 'node:https';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { CALLBACK_ORIGIN } from './harness.mjs';
import { createLoopbackTestTlsMaterial } from './loopback-test-tls.mjs';
import { tp1Node } from './switch-on-world.mjs';

const NODE_HOST = '127.0.0.2';

/**
 * Spawns `node ...execArgv binPath` with exactly `env`, killed after BIN_DEADLINE_MS. Returns `{ child, lines, closed,
 * listening }`: `lines` collects its stderr lines (at most MAX_STDERR_LINES), `closed` resolves `[status, signal]` once
 * its output has ended, and `listening` resolves true at its listening log line, or false if it exits first.
 */
export function spawnBin({ binPath, env, execArgv = [] }) {
  const child = spawn(process.execPath, [...execArgv, binPath], { env, stdio: ['ignore', 'ignore', 'pipe'], timeout: BIN_DEADLINE_MS });
  const lines = [];
  let heard;
  const listening = new Promise((resolve) => { heard = resolve; });
  createInterface({ input: child.stderr }).on('line', (line) => {
    if (lines.length < MAX_STDERR_LINES) lines.push(line);
    if (line.includes('"event":"listening"')) heard(true);
  });
  const closed = once(child, 'close');
  closed.then(() => heard(false));
  return { child, lines, closed, listening };
}

/**
 * The environment of an enabled server bin on 127.0.0.1:`port` with its data in `dataDir`: only PATH, the local listener
 * settings, SDK purchases on over `node` with the testnet network, a valid transport authority and the held testnet wallet
 * profile, and trust in the node's certificate. `settings` overrides or adds variables; an undefined value removes one.
 */
export function enabledBinEnv({ node, dataDir, port, settings = {} }) {
  const env = { PATH: process.env.PATH, DACS_OAUTH_COOKIE_KEYS: 'k'.repeat(64), DACS_DATA_DIR: dataDir, HOST: '127.0.0.1', PORT: String(port),
    DACS_PUBLIC_ORIGIN: `http://127.0.0.1:${port}`, DACS_ALLOW_INSECURE_LOCALHOST: '1', DACS_ALLOWED_REDIRECT_ORIGINS: CALLBACK_ORIGIN,
    DACS_SDK_PURCHASES: 'on', DACS_INTENT_APPROVAL: 'on', DACS_CHAIN_RPC_URL: node.origin, DACS_CHAIN_NETWORK: 'demos-testnet', DACS_TP1_TRANSPORT_AUTHORITY: 'tp1-node',
    DACS_EMBEDDED_WALLET_WRITES: 'testnet-held', NODE_EXTRA_CA_CERTS: node.certPath, ...settings };
  for (const [name, value] of Object.entries(env)) if (value === undefined) delete env[name];
  return env;
}
// A node request is a small JSON message; anything larger is refused unread.
const MAX_REQUEST_BYTES = 64 * 1024;
// Each bin child is killed after this long, and keeps at most this many stderr lines.
const BIN_DEADLINE_MS = 60_000;
const MAX_STDERR_LINES = 5000;

async function requestBody(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_REQUEST_BYTES) throw new Error('the node request is too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * Starts the node in `mode` (`answer`, `silent`, `gated` or `unreachable`, as tp1Node) and writes its certificate into
 * `directory`. Resolves `{ origin, certPath, requests, unexpected, requested, release(), close() }`: `requests` lists the
 * node message of every request, `unexpected` those that are not a block read, and `requested` resolves at the first
 * request. An unreachable node resets each connection.
 */
export async function startEnabledHttpsNode({ mode = 'answer', directory }) {
  const { key, cert } = createLoopbackTestTlsMaterial({ san: `IP:${NODE_HOST}` });
  const certPath = join(directory, 'node-cert.pem');
  writeFileSync(certPath, cert, { mode: 0o600 });
  const script = tp1Node({ mode });
  const unexpected = [];
  const server = createServer({ key, cert }, async (request, response) => {
    try {
      const body = await requestBody(request);
      const message = JSON.parse(body).params?.[0]?.message;
      if (message !== 'getBlockByNumber') unexpected.push(message);
      const answer = await script.fetch(null, { body });
      response.writeHead(answer.status, { 'content-type': 'application/json' });
      response.end(await answer.text());
    } catch {
      request.socket.destroy();
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, NODE_HOST, resolve);
  });
  return {
    origin: `https://${NODE_HOST}:${server.address().port}/`,
    certPath,
    requests: script.reads,
    unexpected,
    get requested() { return script.requested; },
    // A gated node answers the held requests and every later one.
    release: () => {
      script.mode = 'answer';
      script.release();
    },
    close: async () => {
      script.release();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
