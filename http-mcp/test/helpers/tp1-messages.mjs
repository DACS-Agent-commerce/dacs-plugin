import { walletEffect } from './wallet-check.mjs';
import { createHash } from 'node:crypto';
import { createSdkWalletSession } from '../../public/portal/embedded-wallet/sdk-provider.mjs';
import { createFakeIndexedDb } from './indexeddb-double.mjs';
import { createFakeClock, createFakeLocks } from './wallet-fence-doubles.mjs';
import { authority, transport } from './portal-tp1.mjs';
import { portalAuthChallenge } from './portal-auth-challenges.mjs';

globalThis.window ??= globalThis;
globalThis.document ??= { baseURI: 'http://127.0.0.1/portal/assets/embedded-wallet/', currentScript: null };
globalThis.location ??= new URL('http://127.0.0.1/');
const { Demos, validateMnemonic } = await import('../../public/portal/embedded-wallet/demos-runtime.mjs');

/** Opens a real runtime session with controlled storage, timers, consent and response boundaries. */
export async function messages(t, purpose = 'approval') {
  const profile = transport(location.origin), mnemonic = new Demos().newMnemonic();
  const state = { profile, indexedDB: createFakeIndexedDb(), locks: createFakeLocks(), clock: createFakeClock(),
    signatures: [], requests: [], consents: [], sent: [], stops: 0, reads: 0 };
  t.mock.method(globalThis, 'fetch', async (url) => {
    state.requests.push(url);
    if (url === '/portal/api/stop-state') return state.stop?.(++state.stops) ?? Response.json({ stopped: false });
    if (String(url) !== profile.authorityUrl) throw Error('unexpected request');
    return state.authority?.(++state.reads) ?? Response.json(authority());
  });
  class Observed extends Demos {
    async connectWallet(...args) {
      await super.connectWallet(...args);
      state.demos = this;
      const primitive = this.crypto.sign.bind(this.crypto);
      this.crypto.sign = async (...input) => {
        state.signatures.push(input);
        state.result = state.badResult ?? await primitive(...input);
        state.afterSign?.();
        return state.result;
      };
    }
  }
  state.open = async () => {
    state.session = createSdkWalletSession({ DemosCtor: Observed, validateMnemonic, transactionTransport: profile,
      approve: (request) => { state.consents.push(request); return true; },
      indexedDB: state.indexedDB, locks: state.locks, clock: state.clock });
    state.address = (await state.session.importMnemonic(mnemonic)).address;
    const wrapped = state.demos.crypto.sign.bind(state.demos.crypto);
    state.demos.crypto.sign = async (...args) => state.received = await wrapped(...args);
  };
  await state.open();
  state.reload = async () => {
    state.session.lock();
    state.indexedDB = state.indexedDB.restart();
    state.locks = createFakeLocks();
    await state.open();
  };
  const message = 'approve the displayed terms';
  const hash = createHash('sha256').update(message).digest('hex');
  state.lane = JSON.stringify(['msg', 'purchase', purpose, hash]);
  state.walletCheck = id => ({ id, ready: state.session.getPublicAccount()?.address === state.address });
  const check = id => walletEffect(id, purpose, key => state.walletCheck(key));
  state.effect = { ...check('purchase'), approvalRevision: 'revision', approval: () => true,
    submit: async (signature) => { state.sent.push(signature); return 'accepted'; } };
  state.challenge = (name) => portalAuthChallenge({ purpose: name, origin: location.origin, address: state.address });
  state.call = (method, param, effect) => state.session.request({ method, params: [param], effect });
  const effectFor = changes => {
    const id = changes?.operationId ?? state.effect.operationId;
    return { ...state.effect, ...check(id), ...changes };
  };
  state.sign = (changes, text = message) => state.call('sign', text, effectFor(changes));
  state.resume = (changes, lane = state.lane) => state.call('resumeEffect', { lane }, effectFor(changes));
  state.history = (lane = state.lane) => state.call('readEffectHistory', { lane });
  state.rows = () => state.indexedDB.committedRecords(state.lane);
  return state;
}
