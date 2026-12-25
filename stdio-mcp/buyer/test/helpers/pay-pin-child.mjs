// Child process for the payment identity-pin check over a real stdio server restarted on an already-anchored purchase.
// Reads the substituted network record named by DACS_TEST_PIN_RECORD via the existing pin-record-hook.mjs.
import './pin-record-hook.mjs';
import { chmodSync, cpSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mock } from 'node:test';

const { createFactoryWorld, forget, observed } = await import('./factory-world.mjs');
const { DEC16_BLOCK_ONE_FALLBACK, DEC16_TESTNET } = await import('../../src/admission.mjs');

const [savedFile, purchaseId] = process.argv.slice(2);
const saved = JSON.parse(readFileSync(savedFile, 'utf8'));

function chmodTree(root) {
  chmodSync(root, 0o700);
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (entry.isDirectory()) chmodTree(join(root, entry.name));
  }
}

function cloneSaved(base) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'pay-pin-clone-')));
  cpSync(base.dir, dir, { recursive: true, filter: src => !/(?:^|\/)holders(?:\/|$)|(\.lock|lease|\.wal|\.shm)$/i.test(src) });
  chmodTree(dir);
  return { ...base, dir };
}

async function ask(chain) {
  const done = [];
  const copy = cloneSaved(saved);
  forget();
  try {
    const w = await createFactoryWorld({ mock, after: work => done.push(work) }, { from: copy });
    const baseConfirms = w.node.confirms;
    const baseBroadcasts = w.node.broadcasts;
    if (chain) w.node.chain = chain;
    const call = await w.serverTools();
    const buyReply = await call('dacs_buy', w.request);
    const statusReply = await call('dacs_purchase_status', { purchaseId });
    const buyJson = JSON.parse(buyReply.content[0].text);
    const statusJson = JSON.parse(statusReply.content[0].text);
    const rawEffects = w.effects();
    return {
      isError: Boolean(buyReply.isError),
      code: buyJson.code ?? null,
      buyStatus: buyJson.status ?? null,
      statusRead: { isError: Boolean(statusReply.isError), purchaseId: statusJson.purchaseId ?? null, status: statusJson.status ?? null },
      parts: Object.keys(observed.calls),
      links: w.links.length,
      effects: {
        messages: rawEffects.messages,
        transactions: rawEffects.transactions,
        confirms: rawEffects.confirms - baseConfirms,
        broadcasts: rawEffects.broadcasts - baseBroadcasts,
        requests: rawEffects.requests,
      },
    };
  } finally {
    for (const work of done) await work();
    mock.restoreAll();
  }
}

const answers = {
  approved: await ask(null),
  own: await ask(DEC16_TESTNET.chainIdentity),
};
console.log(JSON.stringify({ values: { ...DEC16_TESTNET, ...DEC16_BLOCK_ONE_FALLBACK }, answers }));
