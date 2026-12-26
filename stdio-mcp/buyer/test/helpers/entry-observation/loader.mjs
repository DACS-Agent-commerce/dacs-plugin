// Gives the shipped entry an observed module for seven of its own imports, and counts permit entries in the pinned client module.
// Terminal scenarios also observe step registration and hold the clock at the start of each wallet pass. Each observed module runs the real one.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';

const entry = new URL('../../../src/server.mjs', import.meta.url).href;
const runtime = new URL('../../../src/runtime.mjs', import.meta.url).href;
const paidApproval = new URL('./wallet/paid-approval.mjs', import.meta.resolve('@kynesyslabs/dacs-client')).href;
const PAID_APPROVAL_SHA256 = '92ea30fb7f48d2d224c3ac82100cbe3e823da805aa076a9ab2ca1bd114e77a96';
const PERMIT_LINE = "record.state = 'inFlight';";
const stateUrl = new URL('./state.mjs', import.meta.url).href;
const observed = {
  './runtime.mjs': './observed-runtime.mjs',
  './entry-events.mjs': './observed-events.mjs',
  './buyer-adapter.mjs': './observed-tools.mjs',
  './fee-ceilings.mjs': './observed-fees.mjs',
  './approval-terminal.mjs': './observed-terminal.mjs',
  '@modelcontextprotocol/sdk/server/stdio.js': './observed-stdio.mjs',
  '@modelcontextprotocol/sdk/server/mcp.js': './observed-mcp.mjs',
};

function splitPaidApproval(bytes) {
  if (createHash('sha256').update(bytes).digest('hex') !== PAID_APPROVAL_SHA256) throw new Error('paid-approval digest mismatch');
  const parts = bytes.toString('utf8').split(PERMIT_LINE);
  if (parts.length !== 2) throw new Error('paid-approval permit entry is not unique');
  return parts;
}
splitPaidApproval(readFileSync(new URL(paidApproval)));

registerHooks({
  resolve(specifier, context, next) {
    if (process.env.DACS_TEST_ENTRY_PURCHASE_CONFIG && context.parentURL === runtime && specifier === './step-wallet.mjs') {
      return { url: new URL('./observed-step.mjs', import.meta.url).href, shortCircuit: true };
    }
    if (context.parentURL !== entry || !Object.hasOwn(observed, specifier)) return next(specifier, context);
    return { url: new URL(observed[specifier], import.meta.url).href, shortCircuit: true };
  },
  load(url, context, next) {
    const loaded = next(url, context);
    if (url !== paidApproval) return loaded;
    if (loaded.format !== 'module') throw new Error('paid-approval is not an ES module');
    const [before, after] = splitPaidApproval(Buffer.from(loaded.source));
    return { ...loaded, source: `import { notePermitEntry } from '${stateUrl}';\n${before}notePermitEntry();\n    ${PERMIT_LINE}${after}` };
  },
});
