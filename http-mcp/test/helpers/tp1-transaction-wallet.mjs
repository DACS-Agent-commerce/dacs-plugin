import { walletEffect } from './wallet-check.mjs';
import assert from 'node:assert/strict';
import { createPublicKey, verify } from 'node:crypto';
import './tp1-messages.mjs';
import { RPC_AUTH_CLOCK_DB_NAME } from '../../public/portal/embedded-wallet/rpc-auth-clock.mjs';
import { createDevnetAgreementWalletTransport, createSdkWalletSession } from '../../public/portal/embedded-wallet/sdk-provider.mjs';
import { canonicalValue } from '../../public/portal/embedded-wallet/canonical-value.mjs';
import { anchorRequest, memoryAnchorJournal, FIXTURE_IDENTITY, digest } from './dacs-storage-anchor-wallet-fixture.mjs';
import { createFakeIndexedDb } from './indexeddb-double.mjs';
import { nodeTook } from './node-broadcast-answer.mjs';
import { authority, payment, transport } from './portal-tp1.mjs';
import { createFakeClock, createFakeLocks } from './wallet-fence-doubles.mjs';
import { TEST_FEE_LIMIT } from './fee-limits.mjs';
import { NODE2_REVIEWED_NODE_VERSION } from './node2-reviewed-build.mjs';

const { Demos, validateMnemonic } = await import('../../public/portal/embedded-wallet/demos-runtime.mjs');

const encodedBytes = (value) => Buffer.byteLength(JSON.stringify(value));
// Two bytes per quote in JSON, so that every copy of the value inside another JSON string grows most.
const fill = (object, key, remaining) => { object[key] = '"'.repeat(Math.floor(remaining / 2)) + 'x'.repeat(remaining % 2); };

/**
 * The request to CREATE an Agreement that `buyer` (a connected runtime) and a new seller signed, under `binding`.
 * `largest` fills the artifact to the wallet's 24 KiB and the binding's label to the portal's 64 KiB handoff.
 */
export async function agreement(buyer, binding, largest = false) {
  const seller = new Demos();
  await seller.connectWallet(seller.newMnemonic(), { algorithm: 'ed25519' });
  const parties = [buyer, seller].map((wallet, i) => ({
    role: i ? 'seller' : 'buyer', primaryClaim: 'did:demos:agent:' + wallet.getAddress().slice(2),
  }));
  const artifact = { payeeBoundAgreementVersion: '1', derivedFromPattern: 'fixed-price', jobId: '0'.repeat(26), parties,
    terms: { price: { currency: 'DEM', amount: '2.5' }, rail: { railId: 'demos-native:DEM', railVersion: 1 },
      payoutBindings: [{ payeeAddress: seller.getAddress(), phaseIndex: 2, railId: 'demos-native:DEM' }] } };
  if (largest) {
    const signatures = parties.map(({ primaryClaim }) => ({ party: primaryClaim, algorithm: 'ed25519', value: 'x'.repeat(86) }));
    fill(artifact, '', 24 * 1024 - encodedBytes({ ...artifact, '': '', signatures }));
  }
  const message = 'dacs-payee-bound-agreement:v1:' + digest(canonicalValue(artifact));
  artifact.signatures = await Promise.all([buyer, seller].map(async (wallet, i) => ({
    party: parties[i].primaryClaim, algorithm: 'ed25519',
    value: Buffer.from((await wallet.signMessage(message, { algorithm: 'ed25519', raw: true })).data.replace(/^0x/, ''), 'hex').toString('base64url'),
  })));
  const request = anchorRequest(buyer.getAddress(), binding.network, { artifact, artifactKind: 'Agreement', logicalAddress: 'dacs3:agreement:' + artifact.jobId });
  request.kind = 'devnet-agreement-storage-create';
  request.profile = 'devnet-agreement';
  request.transaction.content.chainIdentity = binding.chainIdentity;
  request.transaction.content.data[1].metadata.networkBinding = binding;
  if (largest) {
    binding.settlementPublication = { authority: '' };
    fill(binding.settlementPublication, 'authority', 64 * 1024 - encodedBytes(request));
    assert.deepEqual([encodedBytes(artifact), encodedBytes(request)], [24 * 1024, 64 * 1024]);
  }
  return request;
}

/** A testnet node's getNetworkInfo answer. It has these four members and names no chain identity. */
const nodeNetworkInfo = () => ({
  forks: { osDenomination: { activationHeight: 0, activated: true, currentHeight: 41 }, signatureDomain: { activationHeight: null, activated: false, currentHeight: 41 } },
  forkScheduleDigest: 'f0'.repeat(32), chainId: 7, nodeVersion: structuredClone(NODE2_REVIEWED_NODE_VERSION),
});

/** The committed row of each wallet in the RPC-authentication clock's database, or an empty map before the first one. */
export const clockRows = (w) => w.indexedDB.data.get(RPC_AUTH_CLOCK_DB_NAME)?.stores.get('timestamps').rows ?? new Map();

/** Asserts that `headers` authenticate `address`: its own signature over the sent timestamp. Returns the timestamp. */
export function checkAuthentication(address, { identity, timestamp, signature }) {
  assert.equal(identity, 'ed25519:' + address);
  const key = createPublicKey({ key: Buffer.from('302a300506032b6570032100' + address.slice(2), 'hex'), format: 'der', type: 'spki' });
  assert.ok(verify(null, Buffer.from(digest(`${identity}:${timestamp}`)), key, Buffer.from(signature, 'hex')), 'the signature is not over the sent timestamp');
  return Number(timestamp);
}

/**
 * Opens a wallet session over the real runtime for a `pay` or `create` request. The page's fetch answers the
 * authority, stop and binding routes, and the relay's RPC route for confirmTx and broadcastTx, which the runtime posts
 * through the installed effect transport. `receive(init)` answers a request to the RPC route in the relay's place,
 * `reply(extra, answer)` replaces the relay's answer to a confirmTx or broadcastTx, `phase(name)` the binding answer,
 * and `onStop(count)` runs before each stop read. `events` lists what was reached. `open(options)` creates the session.
 * `largest` makes the Agreement CREATE the largest one the wallet and the portal accept. A CREATE is sent with the fee limit in `limits`.
 */
export async function transactionWallet(t, kind, { profile = 'testnet-tp1', extend = (Runtime) => Runtime, open = createSdkWalletSession, largest = false } = {}) {
  const tp = profile === 'testnet-tp1', simulated = profile === 'simulated-loopback';
  const pin = transport(location.origin), network = tp ? pin.network : 'devnet-test';
  const binding = { source: 'devnet-agreement-transport/v1', bindingVersion: 'dacs-demos-network-binding/v1',
    network, chainIdentity: tp ? pin.chainIdentity : FIXTURE_IDENTITY, pinVersion: pin.pinVersion,
    endpoint: 'https://node.invalid/', bindingId: 'b'.repeat(64), transportAuthority: 'TEST-authority' };
  const transactionTransport = tp ? pin : simulated ? { profile, network, rpcUrl: location.origin + '/portal/api/wallet-rpc' }
    : createDevnetAgreementWalletTransport({ profile, network, rpcUrl: pin.rpcUrl, bindingUrl: pin.bindingUrl, transportBinding: binding });
  const buyer = new Demos(), mnemonic = buyer.newMnemonic();
  await buyer.connectWallet(mnemonic, { algorithm: 'ed25519' });
  const address = buyer.getAddress(), create = kind === 'create';
  const request = simulated ? anchorRequest(address, network) : create ? await agreement(buyer, binding, largest) : payment(address);
  const lane = JSON.stringify(create ? [kind, 'purchase'] : [kind, 'purchase', 1]);
  const journal = memoryAnchorJournal(), nonceLane = JSON.stringify([network, binding.chainIdentity, address]);
  const w = { binding, request, journal, lane, nonceLane, rpcUrl: transactionTransport.rpcUrl, events: [], prompts: [], inputs: [], auths: [], confirms: [], posts: [], bindingHeaders: [], reads: 0, feeReads: 0, heights: 0, height: 41, stopReads: 0, clock: createFakeClock(),
    indexedDB: createFakeIndexedDb(), fee: { networkFee: 2, rpcFee: 3 },
    network: tp ? nodeNetworkInfo()
      : { chainId: 7, simulated, chainIdentity: binding.chainIdentity, forks: { osDenomination: { activated: true, activationHeight: 0 }, signatureDomain: { activated: false } } } };
  w.rows = () => w.indexedDB.committedRecords(lane);
  // The relay looks at the chain again for every answer, so only the members of `binding` and the connection repeat.
  let observedAt = 1_800_000_000_000;
  w.observe = () => ({ ...binding, connectionId: 'connection', source: { kind: 'stabilised-genesis', blockNumber: 0, blockHash: binding.chainIdentity },
    observedAt: ++observedAt, expiresAt: observedAt + 30_000 });
  const fetch = t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url === '/portal/api/stop-state') {
      w.stopReads++;
      w.onStop?.(w.stopReads);
      return Response.json({ stopped: Boolean(w.stopped) });
    }
    if (String(url) === pin.authorityUrl) {
      w.reads++;
      w.onRead?.(w.reads);
      return Response.json(authority(w.changed ? { network: 'changed' } : w.genesis ? { chainIdentity: w.genesis } : {}));
    }
    if (String(url) === transactionTransport.rpcUrl) {
      const body = JSON.parse(init.body);
      if (body.method === 'saveKey') {
        if (w.saveKey) return w.saveKey(init);
        const { hash, referenceBlock, lane, leaseId, content } = body;
        assert.equal(hash, digest(JSON.stringify(content)));
        assert.equal(referenceBlock, content.reference_block);
        return Response.json({ saved: true, hash, content, referenceBlock, lane, leaseHash: digest(leaseId), validForMs: 30_000 });
      }
      return w.receive?.(init) ?? relayRpc(body, init);
    }
    assert.equal(String(url), pin.bindingUrl);
    const { phase } = JSON.parse(init.body);
    w.events.push(phase);
    w.bindingHeaders.push(init.headers);
    const answer = await w.phase?.(phase, init) ?? { binding: w.observe(), leaseId: 'lease' };
    return answer instanceof Response ? answer : Response.json(answer);
  });
  // The relay's answers to the runtime's own confirmTx and broadcastTx.
  function relayRpc(body, { headers, signal, body: text } = {}) {
    const { extra, data } = body.params[0];
    w.posts.push({ extra, headers, signal, body: text, rows: w.rows(), issued: new Map(w.journal.snapshot()).get(nonceLane) });
    if (extra === 'confirmTx') {
      w.events.push('confirm');
      w.confirms.push({ tx: JSON.stringify(data), rows: w.rows() });
      const confirmed = { valid: true, transaction: structuredClone(data) };
      w.confirm?.(confirmed.transaction, confirmed);
      const answer = { result: 200, response: { data: confirmed } };
      return w.reply?.(extra, answer) ?? Response.json(answer);
    }
    w.events.push('send');
    w.sent = data.response.data.transaction;
    if (w.lost) throw new TypeError('connection reset');
    const answer = { ...nodeTook(w.sent), result: w.nodeAnswer ?? 200 };
    return w.reply?.(extra, answer) ?? Response.json(answer);
  }
  w.restore = () => fetch.mock.restore();
  class Recorded extends Demos {
    async connectWallet(...args) {
      await super.connectWallet(...args);
      w.demos = this;
      const primitive = this.crypto.sign.bind(this.crypto);
      this.crypto.sign = (...args) => { (w.authing ? w.auths : w.inputs).push(Buffer.from(args[1]).toString()); return primitive(...args); };
    }
    // Only an RPC authentication signs the raw digest; a page's message goes to the primitive as an ordinary input.
    async signMessage(message, options) {
      if (options.raw !== true) return super.signMessage(message, options);
      w.authing = true;
      try { return await super.signMessage(message, options); } finally { w.authing = false; }
    }
    async connect(url) { this.rpc_url = url; }
    async nodeCall(name) {
      if (name === 'getAddressNonce') return w.nonce ?? 0;
      if (name === 'getNetworkParameters') { w.feeReads++; return w.fee; }
      if (name === 'getLastBlockNumber') {
        // The SDK reads the height while it signs, never between a confirmation and its broadcast.
        assert.ok(w.events.lastIndexOf('sign') > w.events.lastIndexOf('confirm'));
        w.heights++;
        return w.height;
      }
      assert.equal(name, 'getNetworkInfo');
      w.events.push('network');
      return structuredClone(w.network);
    }
    async getNetworkInfo() { return w.answer ? w.answer() : this.nodeCall('getNetworkInfo'); }
    async sign(tx, options) {
      w.events.push('sign');
      w.tx = w.unsigned = tx;
      const signed = await super.sign(tx, options);
      w.signed = structuredClone(signed);
      await w.afterSign?.(signed);
      return signed;
    }
    // Other profiles post through the runtime's own client, so they keep the same answers as doubles.
    async confirm(tx) {
      return tp ? super.confirm(tx) : (await relayRpc({ params: [{ extra: 'confirmTx', data: tx }] })).json();
    }
    async broadcast(validity) {
      if (tp) return super.broadcast(validity);
      try {
        return await (await relayRpc({ params: [{ extra: 'broadcastTx', data: validity }] })).json();
      } catch { return null; }
    }
  }
  w.Runtime = extend(Recorded);
  // Another tab of the same page: its own session over the same stores and locks. `w.demos` is the newest one's.
  w.tab = async () => {
    const session = open({ DemosCtor: w.Runtime, validateMnemonic, transactionTransport,
      approve(prompt) { w.prompts.push(prompt); w.onConsent?.(); return !w.declined; }, anchorJournal: w.journal,
      indexedDB: w.indexedDB, locks: w.locks, clock: w.clock });
    await session.importMnemonic(mnemonic);
    const sign = w.demos.crypto.sign.bind(w.demos.crypto);
    // The change runs once, at the transaction's own primitive call; RPC-authentication signatures are skipped.
    w.demos.crypto.sign = (...args) => {
      const tx = !w.authing && w.unsigned;
      if (tx) { w.unsigned = null; w.atInner?.(tx); }
      return sign(...args);
    };
    return session;
  };
  w.reload = async () => {
    w.session?.lock();
    w.indexedDB = w.indexedDB.restart();
    w.locks = createFakeLocks();
    w.session = await w.tab();
  };
  await w.reload();
  w.walletCheck = id => ({ id, ready: !w.declined });
  w.effectFor = id => ({ ...walletEffect(id, create ? 'agreementCreate' : 'payment', key => w.walletCheck(key)), approval: () => false });
  const effect = w.effect = w.effectFor('purchase');
  if (create) w.limits = TEST_FEE_LIMIT;
  w.send = (options = effect, session = w.session) => session.request({ method: 'sendTransaction', params: [request], effect: options }, w.limits);
  w.resume = () => w.session.request({ method: 'resumeEffect', params: [{ lane }], effect: { ...effect, approval: () => true } });
  return w;
}
