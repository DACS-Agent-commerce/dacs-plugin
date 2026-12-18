import { ebSign } from './effect-boundary.mjs';
import { refuse } from './wallet-fence.mjs';

const utf8 = new TextEncoder();
const matches = (bytes, expected) => expected instanceof Uint8Array && bytes instanceof Uint8Array
  && expected.length === bytes.length && expected.every((byte, i) => byte === bytes[i]);

function requireCallback(spec) {
  if (typeof spec.inCallback !== 'function' || spec.inCallback() !== true) throw refuse('eb_inner_unarmed');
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
  function install(demos) {
    const sign = demos.crypto.sign.bind(demos.crypto);
    demos.crypto.sign = async (algorithm, bytes) => {
      if (!armed) throw refuse('eb_inner_unarmed');
      const { mode, spec } = armed;
      armed = null;
      const invoke = () => {
        if (demos.dual_sign || algorithm !== 'ed25519') throw refuse('eb_inner_unsupported');
        counts[mode]++;
        return sign(algorithm, bytes);
      };
      if (mode !== 'step') {
        if (!matches(bytes, spec.bytes)) throw refuse('eb_inner_bytes_mismatch');
        if (mode === 'nested') requireCallback(spec);
        else { await spec.finalReads(); spec.finalNow(); }
        return invoke();
      }
      let result;
      await ebSign(async () => {
        const { kind, tx } = spec;
        if (kind === 'transaction') {
          const text = spec.signatureText();
          if (!text || !matches(bytes, utf8.encode(text))) throw refuse('eb_inner_bytes_mismatch');
          const allowed = spec.check(tx.content);
          if (allowed !== true) throw refuse(typeof allowed === 'string' ? allowed : 'eb_inner_content_mismatch');
        } else if (kind !== 'message' || !matches(bytes, spec.bytes)) throw refuse('eb_inner_bytes_mismatch');
        result = await invoke();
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
    armNested(spec) { requireCallback(spec); arm('nested', spec); },
    disarm() { armed = null; }, counts: () => ({ ...counts }) };
}
