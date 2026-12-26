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

/** Loaded before the purchase server or purchase wallet worker: answers admission reads without a network. */
async function admitWithoutNetwork() {
  const {DEC16_TESTNET} = await import('../../src/admission.mjs'), {BLOCK_ONE_HASH} = await import('../helpers/block-one.mjs');
  const BLOCK_TWO_HASH = 'ee41ad17448a9723b1040b41a4d375ab9071f5a9bcdd363bc22dba150faf1bd5';
  globalThis.fetch = async (url, {body}) => {
    const {message, data} = JSON.parse(body).params[0];
    let payload;
    if (message === 'getBlockByNumber') {
      const n = data.blockNumber, hashes = [DEC16_TESTNET.chainIdentity, BLOCK_ONE_HASH, BLOCK_TWO_HASH];
      payload = n === 0 ? {result: 400, response: 'error', extra: 'Block number not provided', require_reply: false}
        : n === '0' ? {result: 200, require_reply: false, extra: '', response: {number: 0, hash: DEC16_TESTNET.chainIdentity}}
        : {result: 200, require_reply: false, extra: '', response: {id: n + 1, number: n, hash: hashes[n], status: 'confirmed', proposer: '', next_proposer: '',
          validation_data: {}, attrs: {}, content: {previousHash: hashes[n - 1], timestamp: 1_792_496_197, ordered_transactions: [], encrypted_transactions_hashes: {},
            per_address_transactions: {}, web2data: {}, peerlist: [], l2ps_partecipating_nodes: {}, l2ps_banned_nodes: {}, native_tables_hashes: {}}}};
    } else payload = {result: 200, response: 2, require_reply: false, extra: ''};
    const answer = new Response(JSON.stringify(payload), {status: 200, headers: {'content-type': 'application/json'}});
    return Object.defineProperty(answer, 'url', {value: String(url)});
  };
}

/** Opens the purchase wallet in a child process and prints the same operator-facing refusals as server startup. */
async function purchaseWallet() {
  const [{createPurchaseRuntime}, {createKeystoreWalletActions}] = await Promise.all([
    import('../../src/runtime.mjs'), import('../../src/wallet-seam.mjs'),
  ]);
  const shown = error => ['journal_locked', 'journal_folder_not_writable', 'keystore_hard_linked'].includes(error?.code) || error?.earlierVersion;
  try {
    const runtime = await createPurchaseRuntime(process.env);
    await runtime.admission.admit();
    await createKeystoreWalletActions({stateDir: runtime.config.stateDir, config: runtime.config,
      admitTestnet: () => runtime.admission.admit(), bindTestnet: () => runtime.admission.bind(), fences: runtime.admission.fences});
  } catch (error) {
    console.error('Buyer startup refused' + (shown(error) ? ': ' + error.message : ''));
    process.exitCode = 1;
  }
}

const main = process.argv[1];
if (main === fileURLToPath(import.meta.url)) {
  if (!globalThis.__admitReady) {
    globalThis.__admitReady = true;
    if (process.argv[2] === 'purchaseWallet') await admitWithoutNetwork();
    await ({older, heldPurchaseStart, purchaseWallet})[process.argv[2]](...process.argv.slice(3));
  }
} else if (main === fileURLToPath(new URL('../../src/server.mjs', import.meta.url))) await admitWithoutNetwork();
