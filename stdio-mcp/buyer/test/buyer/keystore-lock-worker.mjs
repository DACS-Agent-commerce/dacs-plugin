// The two servers of keystore-lock.test.mjs, each in its own process. Fixture keys and a loopback node only.
import {existsSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

export const PASSPHRASE = 'fixture passphrase';

/** The built older server over its real wallet and chain client. The parent sends tool calls and gets each answer with the last approval code. */
async function older(keystorePath, stateDir, rpcUrl) {
  const [{createServer}, {DemosChain}, {loadConfig}, {ConfirmationGate}, {SecretGuard}, {SpendLedger}, {createLegacyWalletOpener},
    {Client}, {InMemoryTransport}] = await Promise.all([...['server', 'chain', 'config', 'confirm', 'secrets', 'spend', 'wallet-policy']
    .map(name => import(`../../../dist/${name}.js`)), import('@modelcontextprotocol/sdk/client/index.js'), import('@modelcontextprotocol/sdk/inMemory.js')]);
  const config = loadConfig({DEMOS_MCP_ENABLE_WRITES: '1', DEMOS_STATE_DIR: stateDir, DEMOS_KEYSTORE: keystorePath,
    DEMOS_KEYSTORE_PASSPHRASE: PASSPHRASE, DEMOS_CONFIRM_CHANNELS: 'stderr', DEMOS_RPC_URL: rpcUrl, DACS_DIRECTORY_URL: 'http://127.0.0.1:9'});
  // The release knows no testnet node. The test's own node counts as one here.
  config.rpcIsKnownTestnet = true;
  const guard = new SecretGuard(), chain = new DemosChain(rpcUrl, guard);
  let code;
  const channel = {name: 'capture', deliver: async message => { code = message.code; return true; }};
  const server = createServer({config, guard, chain, gate: new ConfirmationGate([channel], config.confirmTtlMs, guard),
    ledger: new SpendLedger(stateDir, config.dailyCapOs), openWallet: createLegacyWalletOpener(config, guard, chain)});
  const [near, far] = InMemoryTransport.createLinkedPair(), client = new Client({name: 'test', version: '0'});
  await Promise.all([server.connect(far), client.connect(near)]);
  process.on('message', async ({id, name, args}) => {
    const answer = await client.callTool({name, arguments: args});
    process.send({id, isError: answer.isError === true, text: answer.content.map(part => part.text).join('\n'), code});
  });
  process.send({ready: true});
}

/** A purchase start that waits under its lock until the file `release` appears, and then fails before it writes its marker. */
async function heldPurchaseStart(keystorePath, stateDir) {
  const {createKeystoreWalletActions} = await import('../../src/wallet-seam.mjs');
  await createKeystoreWalletActions({stateDir, admitTestnet: () => true,
    config: {network: 'testnet', writesEnabled: true, stateDir, keystorePath, dailyCapOs: 1n},
    settlementEvidence: () => {
      process.send({ready: true});
      while (!existsSync(join(stateDir, 'release'))) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
      throw Error('the start fails here');
    }}).catch(() => process.disconnect());
}

/** Loaded before the purchase server itself: answers its two admission reads, so that it starts without a network. */
async function admitWithoutNetwork() {
  const {DEC16_TESTNET, DEC16_BLOCK_ONE_HASH} = await import('../../src/admission.mjs');
  globalThis.fetch = async (url, {body}) => {
    const {blockNumber} = JSON.parse(body).params[0].data;
    const answer = new Response(JSON.stringify(blockNumber === 0
      ? {result: 400, response: 'error', extra: 'Block number not provided', require_reply: false}
      : {result: 200, response: {id: 2, number: 1, hash: DEC16_BLOCK_ONE_HASH, status: 'confirmed', content: {previousHash: DEC16_TESTNET.chainIdentity}}}));
    return {url, status: 200, redirected: false, headers: answer.headers, body: answer.body};
  };
}

const main = process.argv[1];
if (main === fileURLToPath(import.meta.url)) await ({older, heldPurchaseStart})[process.argv[2]](...process.argv.slice(3));
else if (main === fileURLToPath(new URL('../../src/server.mjs', import.meta.url))) await admitWithoutNetwork();
