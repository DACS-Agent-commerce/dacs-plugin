import assert from 'node:assert/strict';
import { createPayWorld, settle } from './pay-world.mjs';

const { OperationError } = await import('@kynesyslabs/dacs-client');
const pages = (world, kind) => world.pages.filter(page => page.kind === kind);
export const resume = (world, purchaseId) => settle(world.payDriver.resume({ purchaseId }));
export const refused = code => new OperationError(code, 'private wallet detail');
export const counts = world => [world.effects().signatures, world.node.confirms, world.node.broadcasts];

// Supply both callback formats at the fixture boundary. The underlying wallet gets its own
// handle and exact callback only after the buyer has returned all the fields it was shown.
export function previews(world, port, numbered) {
  const handles = new WeakMap();
  world.on(port + '.preparePaidWrite', async (run, request, options) => {
    assert.deepEqual(Object.keys(options), ['feeCeilingOs']);
    const preview = await run(), content = structuredClone(preview.content);
    if (numbered()) content.content.referenceBlock = world.node.height;
    else delete content.content.referenceBlock;
    handles.set(preview.prepared, { shown: structuredClone(content), original: preview.content });
    return { ...preview, content };
  });
  world.on(port + '.authorizePaidWrite', (run, handle, approved) => {
    const { shown, original } = handles.get(handle);
    handles.delete(handle);
    assert.deepEqual(approved, shown);
    // A wallet that rechecks the fee at authorization reports a changed preview here.
    if (!Object.hasOwn(approved.content, 'referenceBlock') && approved.content.debit.networkFeeDem !== String(world.node.networkFee))
      throw refused('paid_approval_stale');
    return run(handle, original);
  });
}

export async function open(t, options) {
  const world = await createPayWorld(t, options);
  const { node } = world;
  node.onCall = call => {
    if (call.message === 'getNetworkInfo') return {
      result: 200, response: { chainId: 1, nodeVersion: { version: '0.9.8' },
        forks: { osDenomination: { activated: true }, signatureDomain: { activated: false } } }, require_reply: false, extra: '',
    };
    if (call.extra === 'broadcastTx') {
      node.broadcasts++;
      node.applied.push(call.data);
      node.nonce++;
      node.onApplied();
      return { result: 200, response: { data: { valid: true, transaction: call.data } },
        require_reply: false, extra: { hash: call.data.hash, disposition: 'mempool' } };
    }
  };
  return world;
}

export function checkPages(world, kind, expected) {
  const shown = pages(world, kind);
  assert.deepEqual(shown.map(page => page.number), expected.map((_, i) => i + 1));
  for (const [i, page] of shown.entries()) {
    assert.equal(page.card.headline.startsWith('New approval needed'), i > 0);
    assert.equal(page.card.rows.some(([name]) => name === 'Approved at block height'), expected[i]);
    if (!expected[i]) {
      const previewRows = page.card.rows.filter(([name]) => name !== 'Why this page opened again');
      assert.doesNotMatch(JSON.stringify(previewRows), /block height/i);
      assert.doesNotMatch(page.html, /undefined/i);
    }
    assert.doesNotMatch(JSON.stringify(page.card), /undefined/);
  }
}
