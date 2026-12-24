// The wallet of one approved step for tests: the installed keystore session over a scripted node, with every key signature and send counted.
// Nothing here changes or maps the purchase hold of the installed client, so it runs only on a client that admits purchases.
import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OperationError, PAID_WRITE_FEE_CEILING_OS } from '@kynesyslabs/dacs-client';
import { composeNodeWalletSession, createNodeTransportOwner, openKeystoreWalletSession, passContext } from '@kynesyslabs/dacs-client/node-wallet';
import { openDurableWalletJournal } from '@kynesyslabs/dacs-client/wallet/durable-journal';
import { assertTp1Binding, TESTNET_PROFILE_TP1, TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
import { entropyToMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import { encryptMnemonic, writeKeystore } from '../../../dist/keystore.js';
import { blockAt } from '../buyer/fixture-node.mjs';

export const JOB_ID = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
export const SELLER = 'did:demos:agent:' + '2'.repeat(64);
const ENDPOINT = 'https://rpc.example.invalid/', TRANSPORT_AUTHORITY = 'vector-authority';
const PASSPHRASE = 'TEST-keystore-passphrase';
/** The stages whose request body reaches the network as an effect. */
const SENDS = ['confirmTx', 'broadcastTx'];
/** The longest pass the wallet accepts, in milliseconds. */
const PASS_MS = 10_000;

const accepted = response => ({ result: 200, response, require_reply: false, extra: '' });
const frozen = value => {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) Object.values(Object.freeze(value)).forEach(frozen);
  return value;
};

/**
 * One node in this process. `calls` holds every request as `{method, message, extra, data}`, `confirms` and `broadcasts` count the two effect
 * stages and `applied` holds each broadcast transaction that the node took. A test may change `nonce`, `height` and `networkFee`, set `mode` to
 * 'lost', which takes a broadcast and then loses its answer, and set `intercept(call)`: what it returns is the node's answer, and
 * undefined leaves the call to the node. `intercept` is the place for a user of this rig to add routes.
 */
function createScriptedNode() {
  const node = { calls: [], confirms: 0, broadcasts: 0, applied: [], mode: 'answer', nonce: 7, height: 1, networkFee: 1, intercept: null };
  const reads = {
    getBlockByNumber: ({ blockNumber }) => blockAt(blockNumber, TP1_APPROVED_IDENTITY_RECORD.chainIdentity),
    getLastBlockNumber: () => accepted(node.height),
    getAddressNonce: () => accepted(node.nonce),
    getNetworkParameters: () => accepted({ networkFee: node.networkFee, rpcFee: 0, additionalFee: 0 }),
    getNetworkInfo: () => accepted({ chainId: 1, forks: { osDenomination: { activated: true }, signatureDomain: { activated: false } } }),
    searchStoragePrograms: () => accepted([]),
  };
  function answer(call) {
    if (call.method === 'nodeCall' && Object.hasOwn(reads, call.message)) return reads[call.message](call.data);
    if (call.method !== 'execute') return { result: 400, response: 'error', require_reply: false, extra: '' };
    if (call.extra === 'confirmTx') node.confirms++;
    if (call.extra === 'broadcastTx') {
      node.broadcasts++;
      node.applied.push(call.data);
      node.nonce++;
      if (node.mode === 'lost') throw new TypeError('fetch failed');
    }
    return accepted({ data: { valid: true, message: 'fixture', gas_operation: null, transaction: call.data } });
  }
  node.fetch = async (input, init) => {
    const { method, params: [{ message, extra, data }] } = JSON.parse(init.body), call = { method, message, extra, data };
    node.calls.push(call);
    const reply = await node.intercept?.(call) ?? answer(call);
    const response = new Response(JSON.stringify(reply), { status: 200, headers: { 'content-type': 'application/json' } });
    return Object.defineProperty(response, 'url', { value: String(input) });
  };
  return node;
}

/**
 * Create the rig. `clock` and `guards` are the caller's own objects.
 * - prepare() resolves, once per rig, `{keystorePath, expectedAddress, binding, currentLocal, purchase, jobId, seller, lookups, opening}`. `binding` and
 *   its live authority reader come from a wallet that was opened for this and closed again. `lookups` keeps what that reader asked for.
 * - openStepSession(lockOwner, step) opens the wallet of one step and resolves its five members. Without prepare() it prepares first.
 * - counts() is `{keystoreEntries, signatures, sends}`: steps opened, transaction signatures of the key, and effect requests at the node.
 * - lastView() is the installed wallet view of the last step. `passes` has the fee limit of each pass, and `fences` counts the connection
 *   fences. `closes` counts closed steps.
 */
export function createStepSessionRig(t, { clock, guards }) {
  const dir = mkdtempSync(join(tmpdir(), 'step-session-')), keystorePath = join(dir, 'wallet');
  const node = createScriptedNode(), lookups = { jobs: [], claims: [] }, open = new Set(), closers = [() => rmSync(dir, { recursive: true, force: true })];
  t.after(async () => {
    const failures = [];
    for (const close of [...[...open].map(composition => () => composition.close()), ...closers.reverse()]) try { await close(); } catch (error) { failures.push(error); }
    if (failures.length) throw failures[0];
  });
  const owner = createNodeTransportOwner({ endpoint: ENDPOINT, transportAuthority: TRANSPORT_AUTHORITY, fetchImpl: node.fetch });
  closers.push(() => owner.close());
  const durableJournal = openDurableWalletJournal({ path: join(dir, 'wallet.sqlite'), mode: 'create' });
  closers.push(() => durableJournal.close());

  let purchase = null, enrolled = null;
  const chain = {
    identityRecord: TP1_APPROVED_IDENTITY_RECORD,
    listings: { isRegistered: () => false },
    purchases: { findByJobId(jobId) { lookups.jobs.push(jobId); return jobId === JOB_ID ? purchase : null; } },
    participantImplementations: { entriesFor(claim) { lookups.claims.push(claim); return claim === SELLER && enrolled ? [enrolled] : []; } },
  };
  const shared = { owner, journal: durableJournal, clock, stopped: () => guards.effectsStopped(), feeCeilingOs: PAID_WRITE_FEE_CEILING_OS, ...chain };

  /** Learn the address and the network binding from a first wallet, which signs nothing and is closed again. */
  async function readWallet() {
    const phrase = entropyToMnemonic(new Uint8Array(32).fill(3), wordlist), key = new TextEncoder().encode(phrase);
    let bootstrap;
    try {
      bootstrap = await composeNodeWalletSession({ ...shared, key, approve: async () => false });
      const { binding } = bootstrap, expectedAddress = bootstrap.wallet.getPublicAccount().address;
      writeKeystore(keystorePath, encryptMnemonic(phrase, PASSPHRASE, { N: 2 ** 14, address: expectedAddress }));
      purchase = frozen({ terms: { protocol: { jobId: JOB_ID }, buyer: { wallet: expectedAddress } },
        state: { protocol: { listing: { seller: { identity: { presentedBy: SELLER } } }, challenge: { sessionNonce: 'c'.repeat(64) } } } });
      enrolled = { claim: SELLER, revoked: false, evidence: 'fixture-enrollment', profile: binding.profile, modules: TESTNET_PROFILE_TP1.tuple };
      return { binding, expectedAddress };
    } finally {
      key.fill(0);
      await bootstrap?.close();
    }
  }
  async function prepareOnce() {
    const { binding, expectedAddress } = await readWallet();
    await assertTp1Binding(binding, owner.currentLocal());
    assert.deepEqual(lookups, { jobs: [], claims: [] }, 'the connection alone was checked');
    return { keystorePath, expectedAddress, binding, currentLocal: owner.currentLocal, purchase, jobId: JOB_ID, seller: SELLER, lookups,
      opening: { owner, durableJournal, keystore: { path: keystorePath, passphrase: PASSPHRASE, address: expectedAddress }, chain, node } };
  }
  let prepared = null, counting = null, captured = null, signatures = 0, keystoreEntries = 0, lastView = null;
  const prepare = () => prepared ??= prepareOnce();
  const passes = [], tally = { fences: 0, closes: 0 };

  /** Open the keystore and require the same record, connection and authority as the first wallet had. */
  async function openKeystore(approve) {
    const { binding, expectedAddress } = await prepare();
    const composition = await openKeystoreWalletSession({ ...shared, keystorePath, passphrase: PASSPHRASE, expectedAddress, approve });
    open.add(composition);
    try { for (const digest of ['recordDigest', 'localDigest', 'authorityDigest']) assert.equal(composition.binding[digest], binding[digest], digest); } catch (error) {
      await close(composition);
      throw error;
    }
    return composition;
  }
  async function close(composition) {
    if (open.delete(composition)) await composition.close();
  }

  /** Load the wallet SDK's own class, which is allowed only after the client loaded it, and watch which instance connects. */
  async function startCounting() {
    await close(await openKeystore(async () => false));
    const { Demos } = await import('@kynesyslabs/demosdk/websdk'), { connectWallet } = Demos.prototype, signing = new AsyncLocalStorage(), watched = new WeakSet();
    t.mock.method(Demos.prototype, 'connectWallet', function connect(...args) { captured = this; return Reflect.apply(connectWallet, this, args); });
    const wrapSign = (prototype, wrap) => {
      if (watched.has(prototype)) return;
      watched.add(prototype);
      t.mock.method(prototype, 'sign', wrap(prototype.sign));
    };
    return function countSignatures() {
      if (!(captured instanceof Demos)) throw new Error('rig_signature_counter_unbound');
      wrapSign(Object.getPrototypeOf(captured.crypto), sign => function counted(...args) { if (signing.getStore()) signatures++; return Reflect.apply(sign, this, args); });
      wrapSign(Object.getPrototypeOf(captured), sign => function scoped(...args) { return signing.run(true, () => Reflect.apply(sign, this, args)); });
    };
  }

  const isPassLimit = value => typeof value === 'string' && /^[1-9][0-9]*$/.test(value) && BigInt(value) <= BigInt(PAID_WRITE_FEE_CEILING_OS);
  async function openStepSession(lockOwner, { approve, synchronousChecks }) {
    const countSignatures = await (counting ??= startCounting());
    captured = null;
    keystoreEntries++;
    const composition = await openKeystore(approve);
    try { countSignatures(); } catch (error) { await close(composition); throw error; }
    const { request, preparePaidWrite, authorizePaidWrite } = lastView = composition.wallet;
    return {
      request, preparePaidWrite, authorizePaidWrite,
      async runStep(work, { feeCeilingOs = PAID_WRITE_FEE_CEILING_OS } = {}) {
        if (!isPassLimit(feeCeilingOs)) throw new OperationError('purchase_composition_invalid', 'purchase_composition_invalid', Object.freeze({ field: 'feeCeilingOs' }));
        const fence = await owner.acquireConnectionFence();
        tally.fences++;
        try {
          const pass = composition.effectPass({
            fence, deadline: clock.now() + PASS_MS, synchronousChecks, feeCeilingOs, context: passContext(),
            refreshAuthority: () => assertTp1Binding(composition.binding, owner.currentLocal()),
            finalStop: () => { if (guards.effectsStopped()) throw new Error('stopped'); },
          });
          passes.push(feeCeilingOs);
          return await composition.runInEffectPass(pass, work);
        } finally { await fence.release(); }
      },
      async close() { tally.closes++; await close(composition); },
    };
  }

  return { prepare, openStepSession, passes, lastView: () => lastView, fences: () => tally.fences, closes: () => tally.closes,
    counts: () => ({ keystoreEntries, signatures, sends: node.calls.filter(({ method, extra }) => method === 'execute' && SENDS.includes(extra)).length }) };
}
