import assert from 'node:assert/strict';
import './tp1-messages.mjs';
import { createDevnetAgreementWalletTransport, createSdkWalletSession } from '../../public/portal/embedded-wallet/sdk-provider.mjs';
import { canonicalValue } from '../../public/portal/embedded-wallet/canonical-value.mjs';
import { anchorRequest, memoryAnchorJournal, FIXTURE_IDENTITY, digest } from './dacs-storage-anchor-wallet-fixture.mjs';
import { createFakeIndexedDb } from './indexeddb-double.mjs';
import { authority, payment, transport } from './portal-tp1.mjs';
import { createFakeClock, createFakeLocks } from './wallet-fence-doubles.mjs';

const { Demos, validateMnemonic } = await import('../../public/portal/embedded-wallet/demos-runtime.mjs');

async function agreement(buyer, binding) {
  const seller = new Demos();
  await seller.connectWallet(seller.newMnemonic(), { algorithm: 'ed25519' });
  const parties = [buyer, seller].map((wallet, i) => ({
    role: i ? 'seller' : 'buyer', primaryClaim: 'did:demos:agent:' + wallet.getAddress().slice(2),
  }));
  const artifact = { payeeBoundAgreementVersion: '1', derivedFromPattern: 'fixed-price', jobId: '0'.repeat(26), parties,
    terms: { price: { currency: 'DEM', amount: '2.5' }, rail: { railId: 'demos-native:DEM', railVersion: 1 },
      payoutBindings: [{ payeeAddress: seller.getAddress(), phaseIndex: 2, railId: 'demos-native:DEM' }] } };
  const message = 'dacs-payee-bound-agreement:v1:' + digest(canonicalValue(artifact));
  artifact.signatures = await Promise.all([buyer, seller].map(async (wallet, i) => ({
    party: parties[i].primaryClaim, algorithm: 'ed25519',
    value: Buffer.from((await wallet.signMessage(message)).data.replace(/^0x/, ''), 'hex').toString('base64url'),
  })));
  const request = anchorRequest(buyer.getAddress(), binding.network, { artifact, artifactKind: 'Agreement', logicalAddress: 'dacs3:agreement:' + artifact.jobId });
  request.kind = 'devnet-agreement-storage-create';
  request.profile = 'devnet-agreement';
  request.transaction.content.chainIdentity = binding.chainIdentity;
  request.transaction.content.data[1].metadata.networkBinding = binding;
  return request;
}

/**
 * Opens a wallet session over the real runtime for a `pay` or `create` request. The page's fetch answers the
 * authority, stop and binding routes, and the relay's RPC route for confirmTx and broadcastTx, which the runtime posts
 * through the installed effect transport. `reply(extra, answer)` replaces the relay's answer to one of them,
 * `phase(name)` the binding answer, and `onStop(count)` runs before each stop read. `events` lists what was reached.
 */
export async function transactionWallet(t, kind, { profile = 'testnet-tp1', extend = (Runtime) => Runtime } = {}) {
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
  const request = simulated ? anchorRequest(address, network) : create ? await agreement(buyer, binding) : payment(address);
  const lane = JSON.stringify(create ? [kind, 'purchase'] : [kind, 'purchase', 1]);
  const journal = memoryAnchorJournal(), nonceLane = JSON.stringify([network, binding.chainIdentity, address]);
  const w = { binding, request, journal, lane, nonceLane, events: [], prompts: [], inputs: [], auths: [], confirms: [], posts: [], bindingHeaders: [], reads: 0, stopReads: 0, clock: createFakeClock(),
    indexedDB: createFakeIndexedDb(), fee: { networkFee: 2, rpcFee: 3 },
    network: { chainId: 7, simulated, chainIdentity: binding.chainIdentity, forks: { osDenomination: { activated: true }, signatureDomain: { activated: false } } } };
  w.rows = () => w.indexedDB.committedRecords(lane);
  const fetch = t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url === '/portal/api/stop-state') {
      w.stopReads++;
      w.onStop?.(w.stopReads);
      return Response.json({ stopped: Boolean(w.stopped) });
    }
    if (String(url) === pin.authorityUrl) {
      w.reads++;
      w.onRead?.(w.reads);
      return Response.json(authority(w.changed ? { network: 'changed' } : {}));
    }
    if (String(url) === transactionTransport.rpcUrl) return relayRpc(JSON.parse(init.body), init);
    assert.equal(String(url), pin.bindingUrl);
    const { phase } = JSON.parse(init.body);
    w.events.push(phase);
    w.bindingHeaders.push(init.headers);
    const answer = await w.phase?.(phase, JSON.parse(init.body)) ?? { binding, leaseId: 'lease' };
    return answer instanceof Response ? answer : Response.json(answer);
  });
  // The relay's answers to the runtime's own confirmTx and broadcastTx.
  function relayRpc(body, { headers, signal, body: text } = {}) {
    const { extra, data } = body.params[0];
    w.posts.push({ extra, headers, signal, body: text, rows: w.rows(), issued: new Map(w.journal.snapshot()).get(nonceLane) });
    if (extra === 'confirmTx') {
      w.events.push('confirm');
      w.confirms.push({ tx: JSON.stringify(data), rows: w.rows() });
      const transaction = structuredClone(data);
      w.confirm?.(transaction);
      const answer = { result: 200, response: { data: { valid: true, transaction } } };
      return w.reply?.(extra, answer) ?? Response.json(answer);
    }
    w.events.push('send');
    w.sent = data.response.data.transaction;
    if (w.lost) throw new TypeError('connection reset');
    const answer = { result: w.nodeAnswer ?? 200, response: JSON.stringify({ message: 'accepted' }) };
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
    async signMessage(message, options) {
      assert.equal(options.raw, true);
      w.authing = true;
      try { return await super.signMessage(message, options); } finally { w.authing = false; }
    }
    async connect(url) { this.rpc_url = url; }
    async nodeCall(name) {
      if (name === 'getAddressNonce') return w.nonce ?? 0;
      if (name === 'getNetworkParameters') return w.fee;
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
      w.afterSign?.(signed);
      return signed;
    }
    // Other profiles post through the runtime's own client, so they keep the same answers as doubles.
    async confirm(tx) {
      return tp ? super.confirm(tx) : (await relayRpc({ params: [{ extra: 'confirmTx', data: tx }] })).json();
    }
    async broadcast(validity) {
      if (tp) return super.broadcast(validity);
      try {
        const answer = await (await relayRpc({ params: [{ extra: 'broadcastTx', data: validity }] })).json();
        return { ...answer, response: JSON.parse(answer.response) };
      } catch { return null; }
    }
  }
  w.Runtime = extend(Recorded);
  w.reload = async () => {
    w.session?.lock();
    w.indexedDB = w.indexedDB.restart();
    w.locks = createFakeLocks();
    w.session = createSdkWalletSession({ DemosCtor: w.Runtime, validateMnemonic, transactionTransport,
      approve(prompt) { w.prompts.push(prompt); w.onConsent?.(); return true; }, anchorJournal: w.journal,
      indexedDB: w.indexedDB, locks: w.locks, clock: w.clock });
    await w.session.importMnemonic(mnemonic);
    const sign = w.demos.crypto.sign.bind(w.demos.crypto);
    // The change runs once, at the transaction's own primitive call; RPC-authentication signatures are skipped.
    w.demos.crypto.sign = (...args) => {
      const tx = !w.authing && w.unsigned;
      if (tx) { w.unsigned = null; w.atInner?.(tx); }
      return sign(...args);
    };
  };
  await w.reload();
  const effect = { operationId: 'purchase', approval: () => false };
  w.send = (options = effect) => w.session.request({ method: 'sendTransaction', params: [request], effect: options });
  w.resume = () => w.session.request({ method: 'resumeEffect', params: [{ lane }], effect: { ...effect, approval: () => true } });
  return w;
}
