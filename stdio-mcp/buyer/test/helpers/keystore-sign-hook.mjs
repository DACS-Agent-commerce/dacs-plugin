// Counts the ordinary messages that the installed client's signing gate hands to a signer. It puts one call into the loaded copy of that module.
// The installed file, every other module and everything that is signed stay as they are.
import {readFileSync} from 'node:fs';
import {registerHooks} from 'node:module';
import {openBuyerTestCounts} from './test-counts.mjs';

if (process.env.NODE_ENV !== 'test') throw refusal();
function refusal() { return new Error('test signature count refused'); }

const LINE = 'signature = await signer.sign(bytes, { signal });';
const counts = new URL('./test-counts.mjs', import.meta.url).href;
const target = new URL('./effect-boundary.mjs', import.meta.resolve('@kynesyslabs/dacs-client/node-wallet')).href;

/** Returns the text before and after the line. Any other module than one that holds it exactly once is refused. */
function around(source) {
  const parts = source.split(LINE);
  if (parts.length !== 2) throw refusal();
  return parts;
}
around(readFileSync(new URL(target), 'utf8'));

/** The registration, so that a control can take the hook off again. */
export const signHook = registerHooks({load(url, context, nextLoad) {
  const loaded = nextLoad(url, context);
  if (url !== target) return loaded;
  if (loaded.format !== 'module') throw refusal();
  const [before, after] = around(Buffer.from(loaded.source).toString('utf8'));
  return {...loaded, source: `import {countOrdinaryMessage} from "${counts}";
${before}if (operation.kind === 'signature' && operation.paidWrite === false && operation.lane === operation.operationId
              && operation.operationId.startsWith('wallet-message:')) countOrdinaryMessage();
            ${LINE}${after}`};
}});
openBuyerTestCounts();
