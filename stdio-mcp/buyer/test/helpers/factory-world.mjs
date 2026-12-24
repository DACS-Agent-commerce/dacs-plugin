// The real purchase factory over a scripted node, Directory and seller, with a real keystore and the real approval page. Nothing of the purchase
// is stood in for but the network. This module loads no activation hook and sets no environment: a test file that needs them loads them first.
import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { doubles } from './purchase-doubles.mjs';

// The hooks above have to be in place before the client is loaded.
const { fixedPriceAgreementLogicalAddress, sha256Hex } = await import('@kynesyslabs/dacs');
const { PAID_WRITE_FEE_CEILING_OS } = await import('@kynesyslabs/dacs-client');
const { composeNodeWalletSession, createNodeTransportOwner } = await import('@kynesyslabs/dacs-client/node-wallet');
const { openDurableWalletJournal } = await import('@kynesyslabs/dacs-client/wallet/durable-journal');
const { TP1_APPROVED_IDENTITY_RECORD } = await import('@kynesyslabs/dacs/wire');
const { entropyToMnemonic } = await import('@scure/bip39');
const { wordlist } = await import('@scure/bip39/wordlists/english.js');
const { encryptMnemonic, writeKeystore } = await import('../../../dist/keystore.js');
const { SpendLedger } = await import('../../dist/spend.js');
const { DEC16_BLOCK_ONE_HASH } = await import('../../src/admission.mjs');
const { stepFeeCeilings } = await import('../../src/fee-ceilings.mjs');
const { createPurchaseFactory, createPurchaseRuntime, listingPortFor } = await import('../../src/runtime.mjs');
const { createBuyerServerFromEnv, stopWithClient } = await import('../../src/server.mjs');
const { createApprovalTerminal } = await import('../../src/approval-terminal.mjs');
const { signEnrollmentAnswer, trustedNode } = await import('./enrollment-proof-fixture.mjs');
const { createStartSeller, signedListing } = await import('./start-seller.mjs');
const { connectTools } = await import('./tool-client.mjs');
const { party } = await import('../buyer/purchase-world.mjs');
const { row: listingRow } = await import('../buyer/fixtures/listing.mjs');

export const RPC_URL = 'https://rpc.example.invalid/';
export const DIRECTORY_ORIGIN = 'https://directory.example.invalid';
export const APPROVAL_ORIGIN = 'https://buyer.example.invalid';
export const SELLER_ORIGIN = 'https://seller.example.com';
export const LISTING_ID = 'fixture-report';
export const PASSPHRASE = 'TEST-factory-passphrase';
const BLOCK_TWO_HASH = 'ee41ad17448a9723b1040b41a4d375ab9071f5a9bcdd363bc22dba150faf1bd5';
const ENROLL_BLOCK = { height: 1200, blockHash: 'c'.repeat(64) };
const FIRST_BLOCK = 10;
export const DEM = 1_000_000_000n;
export const START = 1_793_102_400_000;
export const SELLER = party('factory start seller');
export const nativeFetch = globalThis.fetch;

export const accepted = response => ({ result: 200, response, require_reply: false, extra: '' });
export const reply = (url, body, status = 200) => Object.defineProperty(Response.json(body, { status }), 'url', { value: String(url) });
export const settle = promise => Promise.resolve(promise).then(value => ({ code: null, value }), error => ({ code: error?.code ?? error?.name, message: error?.message, error }));

/** Derive a deterministic buyer keystore through the client's own wallet loader (never preloading demosdk). */
async function createBuyerKeystore(dir, fetchImpl, clock, keystorePath) {
  const phrase = entropyToMnemonic(new Uint8Array(32).fill(5), wordlist);
  const key = new TextEncoder().encode(phrase);
  const bootDir = join(dir, 'boot');
  mkdirSync(bootDir, { recursive: true, mode: 0o700 });
  const owner = createNodeTransportOwner({ endpoint: RPC_URL, transportAuthority: 'dacs-stdio-buyer', fetchImpl });
  const journal = openDurableWalletJournal({ path: join(bootDir, 'boot.sqlite'), mode: 'create' });
  let bootstrap;
  try {
    bootstrap = await composeNodeWalletSession({
      owner, journal, key, identityRecord: TP1_APPROVED_IDENTITY_RECORD, clock,
      stopped: () => false, feeCeilingOs: PAID_WRITE_FEE_CEILING_OS,
      listings: { isRegistered: () => false }, purchases: { findByJobId: () => null },
      participantImplementations: { entriesFor: () => [] }, approve: async () => false,
    });
    const address = bootstrap.wallet.getPublicAccount().address;
    writeKeystore(keystorePath, encryptMnemonic(phrase, PASSPHRASE, { N: 2 ** 14, address }));
    return { keystorePath, address };
  } finally {
    key.fill(0);
    await bootstrap?.close();
    journal.close();
    await owner.close();
    rmSync(bootDir, { recursive: true, force: true });
  }
}

/** Count wallet key signatures (both message signs and transaction signs) without weakening anything. `onMessageSigned(count)` runs right after each message signature. */
async function countWalletSignatures(t, onMessageSigned) {
  const { Demos } = await import('@kynesyslabs/demosdk/websdk');
  const proto = Object.getPrototypeOf(new Demos().crypto);
  const origTxSign = Demos.prototype.sign;
  const origMsgSign = Demos.prototype.signMessage;
  const origKeySign = proto.sign;
  const txScope = new AsyncLocalStorage();
  const counts = { messages: 0, transactions: 0 };
  t.mock.method(Demos.prototype, 'sign', function countedTx(...args) {
    return txScope.run(true, () => Reflect.apply(origTxSign, this, args));
  });
  t.mock.method(Demos.prototype, 'signMessage', function countedMsg(...args) {
    const count = ++counts.messages, signing = Reflect.apply(origMsgSign, this, args);
    return onMessageSigned ? signing.then(signed => { onMessageSigned(count); return signed; }) : signing;
  });
  t.mock.method(proto, 'sign', function countedKey(...args) {
    if (txScope.getStore()) counts.transactions++;
    return Reflect.apply(origKeySign, this, args);
  });
  return counts;
}

/** The signed transaction in what a wallet sent, as `node.applied` has it. */
const broadcastOf = data => data?.response?.data?.transaction ?? data;

/**
 * Stand up a real purchase factory with a scripted node, Directory and seller.
 * Every member of `dacsProtocol` is built by `createPurchaseFactory` itself.
 * `password({dir, stateDir})` returns the settings that say where the keystore's password is. With `isDefaultKeystore` the keystore lies where
 * the server looks for it when `DEMOS_KEYSTORE` is unset.
 * - purchaseConfig is merged into the test input of the server and so into the settings of the direct factory, and env into the environment of both.
 *   savedLimitDem is the daily limit saved in the state folder, and startAt the first time of the clock and of the Listing.
 * - directory(url) and chain(message, data, init) may answer one request in place of the world, with a `Response`. A read of a stored program by its
 *   address has the message `storage-program`, and the two parts of a send are `confirmTx` and `broadcastTx`.
 * - With `connector: 'real'` the client keeps its own seller connector. The file has imported seller-connector-hook.mjs first, and the test ends
 *   with none of its faults.
 * `moveClock(ms)` may only run while no page, approval or wallet pass is open, because the approval guard compares two clocks. `start(changes)`
 * makes another factory over the same files with a copy of the settings: close the one before it first. Its third argument may be the
 * `createPurchaseFactory` of another copy of the runtime.
 */
export async function createFactoryWorld(t, {
  password = () => ({ DEMOS_KEYSTORE_PASSPHRASE: PASSPHRASE }),
  isDefaultKeystore = false,
  answer = () => 'approve',
  onPagePrepared = null,
  onBroadcast = null,
  onMessageSigned = null,
  wrapStopWithClient = null,
  nodeMode = 'answer',
  purchaseConfig: moreConfig = {},
  env: moreEnv = {},
  savedLimitDem = 1_000n,
  startAt = START,
  directory = () => undefined,
  chain = () => undefined,
  connector = 'double',
} = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'factory-start-')));
  chmodSync(dir, 0o700);
  const stateDir = join(dir, 'state');
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const began = performance.now();
  let offset = 0;
  // Clock moves at real pace with performance.now() so the approval guard's two-clock check stays aligned.
  const clock = { now: () => Math.floor(startAt + (performance.now() - began) + offset) };
  t.mock.method(Date, 'now', clock.now);
  new SpendLedger(stateDir, 10_000n * DEM, () => new Date(clock.now())).setUserLimit(savedLimitDem * DEM);

  const listing = signedListing(SELLER, { listingId: LISTING_ID, origin: SELLER_ORIGIN, now: startAt });
  const locator = `stor-${sha256Hex(`${SELLER.claim} ${LISTING_ID} factory`).slice(0, 40)}`;
  const listingAnchor = { kind: 'storage-program', locator };
  const listings = new Map([[LISTING_ID, listing]]);
  const blocks = [];
  const node = {
    nonce: 7,
    height: FIRST_BLOCK,
    networkFee: 1,
    rpcFee: 0,
    mode: nodeMode,
    confirms: 0,
    broadcasts: 0,
    applied: [],
    proofs: [],
    /** Put a transaction that the node took into the next block. The node does this itself, except while `mode` is `lost`. */
    include(data = node.applied.at(-1)) {
      node.height = Math.max(node.height + 1, FIRST_BLOCK);
      blocks.push({ signed: structuredClone(broadcastOf(data)), number: node.height, timestamp: Math.floor(clock.now() / 1000) });
    },
  };

  const programOf = ({ signed: { hash, content } }) => {
    const { data, metadata, programName, storageAddress } = content.data[1];
    return { success: true, storageAddress, programName, owner: content.from, data, metadata, createdByTx: hash, interactionTxs: [hash] };
  };
  let statusReads = 0;

  const at = (response, url) => Object.defineProperty(response, 'url', { value: String(url) });
  async function nodeFetch(input, init) {
    const url = new URL(input?.url ?? input);
    const progLocator = url.pathname.split('/storage-program/')[1];
    if (progLocator) {
      const other = await chain('storage-program', { storageAddress: progLocator }, init);
      if (other) return at(other, url);
      if (progLocator === locator) return reply(url, { success: true, storageAddress: locator, owner: SELLER.address, data: listing });
      const prog = blocks.map(programOf).find(({ storageAddress }) => storageAddress === progLocator);
      return reply(url, prog ?? { success: false }, prog ? 200 : 404);
    }
    const { method, params: [{ message, extra, data }] } = JSON.parse(init.body);
    const other = await chain(method === 'execute' ? extra : message, data, init);
    if (other) return at(other, url);
    if (method === 'execute') {
      if (extra === 'confirmTx') node.confirms++;
      if (extra === 'broadcastTx') {
        node.broadcasts++;
        node.applied.push(data);
        node.nonce++;
        if (node.mode !== 'lost') node.include(data);
        onBroadcast?.(node);
        if (node.mode === 'lost') throw new TypeError('fetch failed');
      }
      return reply(url, accepted({ data: { valid: true, message: 'fixture', gas_operation: null, transaction: data } }));
    }
    if (method !== 'nodeCall') return reply(url, { result: 400, response: 'error', require_reply: false, extra: '' });
    if (message === 'getBlockByNumber') {
      const n = data.blockNumber;
      // The pinned enrollment reader observes block 0 without reviewed Node2 fallback, while admission requires the
      // literal-error fallback or id: 1. Serve the Node2 400 fallback to admission and the plain block-0 record to SDK readers.
      if (n === 0) {
        return Object.keys(init?.headers ?? {})[0] === 'content-type'
          ? reply(url, { result: 400, response: 'error', extra: 'Block number not provided', require_reply: false })
          : reply(url, accepted({ number: 0, status: 'confirmed', hash: TP1_APPROVED_IDENTITY_RECORD.chainIdentity }));
      }
      if (n === '0') return reply(url, accepted({ number: 0, hash: TP1_APPROVED_IDENTITY_RECORD.chainIdentity }));
      if (n === 1 || n === 2) {
        const hashes = [TP1_APPROVED_IDENTITY_RECORD.chainIdentity, DEC16_BLOCK_ONE_HASH, BLOCK_TWO_HASH];
        return reply(url, accepted({
          id: n + 1, number: n, hash: hashes[n], status: 'confirmed', proposer: '', next_proposer: '', validation_data: {}, attrs: {},
          content: {
            previousHash: hashes[n - 1], timestamp: 1_792_496_197, ordered_transactions: [], encrypted_transactions_hashes: {},
            per_address_transactions: {}, web2data: {}, peerlist: [], l2ps_partecipating_nodes: {}, l2ps_banned_nodes: {}, native_tables_hashes: {},
          },
        }));
      }
      if (n === ENROLL_BLOCK.height) return reply(url, accepted({ number: ENROLL_BLOCK.height, hash: ENROLL_BLOCK.blockHash }));
      const blk = blocks.find(({ number }) => number === n);
      if (blk) {
        return reply(url, accepted({
          number: blk.number, status: 'confirmed', hash: sha256Hex('block-' + blk.number),
          content: { timestamp: blk.timestamp, ordered_transactions: [blk.signed.hash] },
          validation_data: { chainIdentity: blk.signed.content.chainIdentity },
        }));
      }
      return reply(url, { result: 400, response: 'error', require_reply: false, extra: 'unknown block' });
    }
    if (message === 'getLastBlockNumber') return reply(url, accepted(node.height));
    if (message === 'getAddressNonce') return reply(url, accepted(node.nonce));
    if (message === 'getAddressInfo') return reply(url, accepted({ balance: String(10n ** 20n) }));
    if (message === 'getNetworkParameters') return reply(url, accepted({ networkFee: node.networkFee, rpcFee: node.rpcFee, additionalFee: 0 }));
    if (message === 'getNetworkInfo') return reply(url, accepted({ chainId: 1, forks: { osDenomination: { activated: true }, signatureDomain: { activated: false } } }));
    if (message === 'getStorageProgram') {
      if (data?.storageAddress === locator) return reply(url, accepted({ storageAddress: locator, owner: SELLER.address, data: listing }));
      return reply(url, accepted(null));
    }
    if (message === 'getParticipantEnrollmentProof') {
      const { version, ...request } = data;
      assert.equal(version, 1);
      node.proofs.push(request);
      return reply(url, signEnrollmentAnswer({ request, block: ENROLL_BLOCK }));
    }
    if (message === 'searchStoragePrograms') {
      const found = blocks.map(programOf).filter(({ programName }) => programName === data.query)
        .map(({ storageAddress, programName }) => ({ storageAddress, programName }));
      return reply(url, accepted(found));
    }
    if (message === 'getTransactionStatus') {
      const found = blocks.find(({ signed }) => signed.hash === data.hash);
      if (found) return reply(url, accepted({ state: 'included', blockNumber: found.number }));
      if (++statusReads >= 3) throw new TypeError('fetch failed');
      return reply(url, accepted({ state: 'unknown' }));
    }
    if (message === 'getTxByHash') {
      const found = blocks.find(({ signed }) => signed.hash === data.hash);
      return reply(url, accepted(found ? { ...found.signed, blockNumber: found.number, status: 'confirmed' } : null));
    }
    throw new Error(`unexpected node message: ${message}`);
  }

  async function directoryFetch(input) {
    const url = new URL(input?.url ?? input), other = await directory(url);
    if (other) return at(other, url);
    if (url.pathname === `/api/dacs/sellers/${encodeURIComponent(SELLER.claim)}`) {
      const summary = listingRow(listing, {
        anchor: listingAnchor,
        catalogObservedAt: startAt - 3_600_000,
        offering: { title: listing.offering.title },
        pricing: { kind: 'fixed' },
      });
      return reply(url, { identity: listing.seller.identity, reputation: {}, deals: [], listings: [summary] });
    }
    if (url.pathname === `/api/dacs/listings/${LISTING_ID}/1` && url.searchParams.get('seller') === SELLER.claim) {
      return reply(url, listing);
    }
    if (url.pathname === '/api/dacs/listings') {
      const summary = listingRow(listing, {
        anchor: listingAnchor,
        catalogObservedAt: startAt - 3_600_000,
        offering: { title: listing.offering.title },
        pricing: { kind: 'fixed' },
      });
      return reply(url, { listings: [summary] });
    }
    return reply(url, { error: 'not_found' }, 404);
  }

  t.mock.method(globalThis, 'fetch', (input, init) => {
    const origin = new URL(input?.url ?? input).origin;
    if (origin === new URL(RPC_URL).origin) return nodeFetch(input, init);
    return nativeFetch(input, init);
  });

  const { keystorePath, address } = await createBuyerKeystore(dir, nodeFetch, clock, isDefaultKeystore ? join(stateDir, 'wallet.keystore.json') : join(dir, 'buyer.keystore'));
  const sigs = await countWalletSignatures(t, onMessageSigned);
  const disconnect = new AbortController();
  const links = [], visits = [];
  const terminal = createApprovalTerminal({
    openSync: () => 9,
    writeSync(_fd, link) {
      links.push(link);
      const kind = links.length === 1 ? 'start' : 'anchor';
      // Visit once the link is active on the next tick.
      const visit = Promise.resolve().then(async () => {
        const html = await (await nativeFetch(link)).text();
        const action = await answer({ kind, number: links.length, link, html, disconnect, node });
        if (action === 'approve' || action === 'deny') {
          await nativeFetch(`${link}/${action}`, { method: 'POST', headers: { origin: new URL(link).origin } });
        }
      }).catch(() => {});
      visits.push(visit);
      return Buffer.byteLength(link);
    },
    closeSync() {},
  });

  const env = {
    DACS_BUYER_WALLET_MODE: 'keystore',
    DEMOS_NETWORK: 'testnet',
    DEMOS_WALLET_MODE: 'purchase-only',
    DEMOS_MCP_ENABLE_WRITES: '1',
    DEMOS_DAILY_CAP_DEM: '1000',
    DEMOS_STATE_DIR: stateDir,
    ...(!isDefaultKeystore && { DEMOS_KEYSTORE: keystorePath }),
    ...password({ dir, stateDir }),
    DEMOS_RPC_URL: RPC_URL,
    DACS_DIRECTORY_ORIGIN: DIRECTORY_ORIGIN,
    ...moreEnv,
  };
  const runtimeDeps = {
    fetchImpl: nodeFetch,
    now: clock.now,
    purchaseConfig: { trustedNode, approvalOrigin: APPROVAL_ORIGIN, ...moreConfig },
  };
  const { purchaseConfig } = await createPurchaseRuntime(env, runtimeDeps);
  /** The tools of the real server over the same files, node and Directory. `more` is merged into its test input. Its `close()` ends the server. */
  const serverTools = async (more = {}) => {
    const server = await createBuyerServerFromEnv(env, { terminal, clock: clock.now, runtimeDeps: { ...runtimeDeps, purchaseConfig: { ...runtimeDeps.purchaseConfig, ...more },
      fetchImpl: (input, init) => new URL(input?.url ?? input).origin === DIRECTORY_ORIGIN ? directoryFetch(input) : nodeFetch(input, init) } });
    return Object.assign(await connectTools(t, server), { close: () => server.close() });
  };

  const stopFn = wrapStopWithClient
    ? (page, signal) => wrapStopWithClient(stopWithClient(page, signal), page, signal)
    : onPagePrepared
      ? (page, signal) => {
          const wrapped = stopWithClient(page, signal);
          return {
            ...wrapped,
            async prepare(input) {
              const handle = await wrapped.prepare(input);
              onPagePrepared(handle, input, disconnect);
              return handle;
            },
          };
        }
      : stopWithClient;

  const seams = {
    fetchImpl: nodeFetch,
    directoryFetchImpl: directoryFetch,
    chainFetchImpl: nodeFetch,
    clock,
    stepFeeCeilings,
    terminal,
    disconnect,
    stopWithClient: stopFn,
    exit: () => assert.fail('unexpected exit'),
  };
  const factory = createPurchaseFactory(purchaseConfig, seams);
  t.after(() => factory.close());
  const start = (changes = {}, moreSeams = {}, create = createPurchaseFactory) => {
    const next = create({ ...purchaseConfig, ...changes }, { ...seams, ...moreSeams });
    t.after(() => next.close());
    return next;
  };

  const port = listingPortFor(purchaseConfig, { fetchImpl: nodeFetch, directoryFetchImpl: directoryFetch, chainFetchImpl: nodeFetch, clock });
  const { binding, owner: transportOwner } = await port.ready();

  const seller = createStartSeller({
    party: SELLER,
    listings,
    binding,
    currentLocal: transportOwner.currentLocal,
    clock,
    origin: SELLER_ORIGIN,
    committed(jobId, anchored) {
      const { data, storageAddress, metadata } = anchored.content.data[1];
      const saved = {
        hash: metadata.contentHash,
        nativeAddress: storageAddress,
        createHash: anchored.hash,
        calls: {},
        unread: false,
        commitment: {
          address: `dacs2:commitment:${jobId}`,
          contentHash: sha256Hex(`commitment ${data.jobId}`),
          signer: SELLER.claim,
          committedAt: new Date(clock.now()).toISOString(),
          anchored: { jobId, by: SELLER.claim },
        },
      };
      doubles.agreements.set(jobId, saved).set(fixedPriceAgreementLogicalAddress(jobId), saved);
    },
  });
  const network = connector === 'real' ? await import('./seller-connector-hook.mjs') : null, sellers = network?.sellers ?? doubles.sellers;
  if (network) for (const list of [network.requests, network.faults]) list.length = 0;
  sellers.set(SELLER_ORIGIN, seller);
  t.after(() => {
    sellers.clear();
    doubles.agreements.clear();
    assert.deepEqual(network?.faults ?? [], []);
  });

  const request = { listingId: LISTING_ID, version: 1, seller: SELLER.claim };
  const budgetLedger = () => new SpendLedger(`${keystorePath}.purchase-budget`, 10_000n * DEM, () => new Date(clock.now()), stateDir);
  return { dir, stateDir, keystorePath, address, clock, node, sigs, seller, factory, port, disconnect, links, visits, request, purchaseConfig, budgetLedger, serverTools,
    listing, listingAnchor, start, moveClock(ms) { offset += ms; } };
}
