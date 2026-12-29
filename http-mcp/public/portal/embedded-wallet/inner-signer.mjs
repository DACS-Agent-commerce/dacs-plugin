import { checkKeyNow, ebSign } from './effect-boundary.mjs';
import { refuse } from './wallet-fence.mjs';

const utf8 = new TextEncoder();
const RUNTIME_AUTH_PLACEHOLDER_BYTES = 64; // An ed25519 signature's length. The placeholder is all zero bytes.
const matches = (bytes, expected) => expected instanceof Uint8Array && bytes instanceof Uint8Array
  && expected.length === bytes.length && expected.every((byte, i) => byte === bytes[i]);

// A nested signature also passes its final `check`, called after the callback test: true or a refusal code.
function requireCallback(spec, check) {
  if (typeof spec.inCallback !== 'function' || spec.inCallback() !== true) throw refuse('eb_inner_unarmed');
  const allowed = check ? check() : true;
  if (allowed !== true) throw refuse(typeof allowed === 'string' && allowed ? allowed : 'eb_check_invalid');
}
/** Creates one-use signer controls for a wallet instance. Throws TypeError without a profile or primitive. */
export function createInnerSigner({ profile }) {
  if (typeof profile !== 'string' || !profile) throw new TypeError('expected a wallet profile');
  const counts = { step: 0, exempt: 0, nested: 0 };
  let armed;
  function arm(mode, spec) {
    if (armed) throw refuse('eb_inner_unarmed');
    armed = { mode, spec };
  }
  // While a send step is live, the runtime's own authentication digest (replaced by the transport) gets a placeholder.
  function install(demos, { sendStepLive = () => false } = {}) {
    const sign = demos.crypto.sign.bind(demos.crypto);
    demos.crypto.sign = async (algorithm, bytes) => {
      if (!armed && profile === 'testnet-tp1' && sendStepLive() && bytes instanceof Uint8Array && /^[0-9a-f]{64}$/.test(new TextDecoder().decode(bytes))) {
        return { algorithm: 'ed25519', signature: new Uint8Array(RUNTIME_AUTH_PLACEHOLDER_BYTES) };
      }
      if (!armed) throw refuse('eb_inner_unarmed');
      const { mode, spec } = armed;
      armed = null;
      let began = false;
      const invoke = () => {
        if (demos.dual_sign || algorithm !== 'ed25519') throw refuse('eb_inner_unsupported');
        counts[mode]++;
        began = true;
        return sign(algorithm, bytes);
      };
      if (mode !== 'step') {
        if (!matches(bytes, spec.bytes)) throw refuse('eb_inner_bytes_mismatch');
        if (mode === 'nested') requireCallback(spec, spec.check);
        else { await spec.finalReads(); spec.finalNow(); }
        return invoke();
      }
      const { kind, tx } = spec;
      const content = spec.beforeKey && JSON.stringify(tx.content);
      const hash = spec.beforeKey && tx.hash;
      const checkInput = () => {
        if (kind === 'transaction') {
          if (spec.beforeKey && (tx.hash !== hash || JSON.stringify(tx.content) !== content)) throw refuse('eb_inner_content_mismatch');
          const text = spec.signatureText();
          if (!text || !matches(bytes, utf8.encode(text))) throw refuse('eb_inner_bytes_mismatch');
          const allowed = spec.check(tx.content);
          if (allowed !== true) throw refuse(typeof allowed === 'string' ? allowed : 'eb_inner_content_mismatch');
        } else if (kind !== 'message' || !matches(bytes, spec.bytes)) throw refuse('eb_inner_bytes_mismatch');
      };
      if (spec.beforeKey) checkInput();
      let result;
      await ebSign(async () => {
        checkInput();
        const restore = spec.beforeKey && await spec.beforeKey(hash, content);
        try {
          if (spec.beforeKey) {
            checkInput();
            checkKeyNow(spec.handle);
            if (spec.keyCurrent() !== true) throw refuse('approval_consumed');
          }
          result = await invoke();
        } catch (error) {
          if (!began && restore) await restore();
          throw error;
        }
        const signature = result?.signature;
        if (!(signature instanceof Uint8Array) || signature.length !== 64) throw refuse('eb_signed_bytes_invalid');
        if (kind === 'message') return Uint8Array.from(signature);
        const data = '0x' + Array.from(signature, (byte) => byte.toString(16).padStart(2, '0')).join('');
        return utf8.encode(JSON.stringify({ ...tx, signature: { type: algorithm, data } }));
      }, spec.handle)();
      return result;
    };
  }
  return { install, armStep: (spec) => arm('step', spec), armExempt: (spec) => arm('exempt', spec),
    armNested(spec) { if (typeof spec.check !== 'function') throw refuse('eb_inner_unarmed'); requireCallback(spec); arm('nested', spec); },
    disarm() { armed = null; }, counts: () => ({ ...counts }) };
}
