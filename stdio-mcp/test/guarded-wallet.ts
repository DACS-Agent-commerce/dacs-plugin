/**
 * The tools over a real connected ed25519 wallet: the shipped wallet opener, the installed SDK and its installed write
 * guard, against a scripted node on this machine. A test can hold the wallet right before one signature or one request,
 * add a marker meanwhile, and count what the key signed and what reached the node.
 */
import { once } from 'node:events';
import { writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { Cryptography } from '@kynesyslabs/demosdk/encryption';
import { Demos } from '@kynesyslabs/demosdk/websdk';
import { DemosChain, type Wallet } from '../src/chain.js';
import { createLegacyWalletOpener } from '../src/wallet-policy.js';
import { ADDR_B, harness, MNEMONIC, type Harness } from './helpers.js';

/** Where the wallet can be held: before the transaction signature, before either request, or between two attempts of the first one. */
export type Cut = 'signature' | 'confirmTx' | 'retry' | 'broadcastTx';

const BLOCK = 1001;

export async function guardedWallet(t: TestContext) {
  /** Requests of a write in the order in which they reached the node. */
  const sent: string[] = [];
  let signatures = 0;
  let armed: { cut: Cut; reached: () => void; released: Promise<void> } | null = null;
  let isFirstConfirmLost = false;
  /** The transactions that were broadcast, by hash. */
  const included = new Map<string, object>();
  const before = async (cut: Cut) => {
    if (armed?.cut !== cut) return;
    const { reached, released } = armed;
    armed = null;
    reached();
    await released;
  };

  const reads: Record<string, (data: any) => unknown> = {
    getNetworkInfo: () => ({ chainId: 1, forks: { osDenomination: { activated: true }, signatureDomain: { activated: true } } }),
    getNetworkParameters: () => ({ networkFee: 1, rpcFee: 1, additionalFee: 0 }),
    getAddressNonce: () => 3,
    getLastBlockNumber: () => 1000,
    getTransactionStatus: ({ hash }) => (included.has(hash) ? { state: 'included', blockNumber: BLOCK } : { state: 'unknown' }),
    getTxByHash: ({ hash }) => (included.has(hash) ? { ...included.get(hash), blockNumber: BLOCK, status: 'confirmed' } : null),
  };
  const node = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    if (request.method !== 'POST') return void response.end('ok');
    const { method, params: [call] } = JSON.parse(body);
    let answer: unknown;
    if (method === 'nodeCall') answer = reads[call.message]?.(call.data) ?? null;
    else {
      sent.push(call.extra);
      if (call.extra === 'confirmTx' && isFirstConfirmLost) {
        isFirstConfirmLost = false;
        await before('retry');
        response.writeHead(503, { 'retry-after': '0' });
        return void response.end();
      }
      if (call.extra === 'confirmTx') answer = { data: { valid: true, message: 'ok', reference_block: 1000, transaction: call.data } };
      else included.set(call.data.response.data.transaction.hash, call.data.response.data.transaction);
    }
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ result: 200, response: answer ?? null, require_reply: false, extra: '' }));
  });
  node.listen(0, '127.0.0.1');
  await once(node, 'listening');
  t.after(() => {
    node.closeAllConnections();
    node.close();
  });

  // The guard takes these methods from the prototype when it is installed, so a hold here is inside the guarded call:
  // after the SDK's last wait and before the guard's own check.
  const sdk = Demos.prototype as any;
  const { _doPost: doPost, _isSignatureDomainActiveCached: lastReadBeforeSigning } = sdk;
  t.mock.method(sdk, '_isSignatureDomainActiveCached', async function (this: unknown) {
    const isActive = await lastReadBeforeSigning.call(this);
    await before('signature');
    return isActive;
  });
  t.mock.method(sdk, '_doPost', async function (this: unknown, ...args: any[]) {
    if (args[1]?.method !== 'nodeCall') await before(args[1]?.params?.[0]?.extra);
    return doPost.apply(this, args);
  });
  const sign = Cryptography.sign;
  t.mock.method(Cryptography, 'sign', (...args: Parameters<typeof sign>) => {
    signatures++;
    return sign.apply(Cryptography, args);
  });

  const { port } = node.address() as AddressInfo;
  /** The server on its own state folder, or on `stateDir` as after a restart. Its key comes from a file with a test phrase. */
  async function start(stateDir?: string) {
    let opened: Wallet | null = null;
    const h = await harness(stateDir ? { DEMOS_STATE_DIR: stateDir } : {}, { openWallet: () => open() });
    h.config.mnemonicFile = join(h.config.stateDir, 'mnemonic');
    writeFileSync(h.config.mnemonicFile, MNEMONIC, { mode: 0o600 });
    const opener = createLegacyWalletOpener(h.config, h.guard, new DemosChain(`http://127.0.0.1:${port}`, h.guard));
    const open = async () => (opened = await opener());
    const keystore = join(h.config.stateDir, 'wallet.keystore.json');
    return {
      ...h,
      open,
      opened: () => opened as any,
      /** Prepare a payment, and return the call that submits it with its approval code, here or on a server started later. */
      async prepare() {
        const prepared = await h.call('demos_tx_prepare', { to: ADDR_B, amount_dem: '1' });
        if (prepared.isError) throw new Error(prepared.text);
        const { code } = h.channel.last();
        // The open wallet keeps its key. From here on the marker beside this path counts.
        writeFileSync(keystore, 'synthetic placeholder');
        h.config.keystorePath = keystore;
        return (server: Pick<Harness, 'call'> = h) => server.call('demos_tx_submit', { prepared_id: prepared.json.prepared_id, confirmation_code: code });
      },
      fence: () => writeFileSync(`${keystore}.purchase-only`, ''),
    };
  }

  return {
    start,
    sent,
    signatures: () => signatures,
    /** Hold the wallet once at `cut`. `reached` settles when it is there, and `release` lets it go on. */
    hold(cut: Cut) {
      let reach!: () => void;
      let release!: () => void;
      const reached = new Promise<void>((resolve) => (reach = resolve));
      armed = { cut, reached: reach, released: new Promise<void>((resolve) => (release = resolve)) };
      isFirstConfirmLost = cut === 'retry';
      return { reached, release };
    },
  };
}
