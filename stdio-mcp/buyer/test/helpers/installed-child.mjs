// One step of an unpacked buyer in a process of its own: node installed-child.mjs <step> [argument]. A copy of this file lies in the unpacked
// package, so its relative imports are the packed files. Prints the step's answer as JSON.
import { readdirSync, readFileSync } from 'node:fs';

const PURCHASE = { purchaseId: 'test', terms: { listingId: 'report', version: 1, seller: 'seller', payee: 'payee', price: { amount: '1' } }, request: '<\'&',
  feeCeiling: '18', capRemaining: '40', termsHash: 'a'.repeat(64), evidenceMode: 'simulated-fixture', intent: { writes: [{ kind: 'delegation', payloadHash: 'd' },
    { kind: 'identity-presentation', messageHash: 'i' }, { kind: 'agreement-signature', agreementHash: 'g' },
    { kind: 'agreement-anchor', createPayloadHash: 'b'.repeat(64), maxFeeOs: '500000000' }] } };

/**
 * Every charge in the daily limit with its settlements, and the sent transactions that its saved write names: for an order the transaction in the
 * purchase's receipt, and for a payment the one with the sender and the nonce of the write.
 */
async function chargesOf(w) {
  const rows = w.reserved().sort((a, b) => a.stage < b.stage ? -1 : 1);
  if (!rows.length) return [];
  const { purchasesOf } = await import('./order-saved-world.mjs'), read = name => JSON.parse(readFileSync(`${w.keystorePath}.${name}.json`, 'utf8'));
  const journal = read('purchases'), moved = journal.approvalArchive ? Object.values(read('purchase-approvals').moved) : [];
  const writes = [journal, ...moved.map(({ accounting }) => accounting ?? {})].flatMap(({ reservations = [] }) => reservations);
  const orders = purchasesOf(w).map(({ state: { protocol } }) => [protocol.anchorWrite?.reservedWriteId, protocol.agreement?.anchorReceipt?.transactionRef?.value]);
  const isNamed = (id, { hash, content }) => orders.some(([write, sent]) => write === id && sent === hash) || id === `dem-transfer:${content.from}:${content.nonce}`;
  const amounts = parts => Object.fromEntries(Object.entries(parts).map(([name, os]) => [name, String(os)]));
  return rows.map(({ key, purchaseId, stage, released, parts, remaining, settlements }) => ({ stage, purchaseId, released, parts: amounts(parts), remaining: amounts(remaining),
    settlements: settlements.map(({ id, retained }) => ({ how: id.split(':').at(-1), retained: amounts(retained) })),
    sent: writes.filter(row => row.key === key && row.state === 'linked').flatMap(({ binding }) => w.saved().blocks.filter(({ signed }) => isNamed(binding?.reservedWriteId, signed)))
      .map(({ signed: { hash, content } }) => ({ hash, type: content.type, amount: String(content.amount) })) }));
}

const steps = {
  async load(path) { await import(new URL('../../' + path, import.meta.url)); return 'loaded'; },

  /** The page shows one approval, and a press on "Deny" answers it. */
  async page() {
    const { approvalCard, createPageApproval, pageAnswer } = await import('../../src/page.mjs');
    const { createApprovalTerminal } = await import('../../src/approval-terminal.mjs');
    const [wallet, seam] = [await import('../../src/wallet.mjs'), await import('../../src/wallet-seam.mjs')];
    const written = [], page = createPageApproval({ now: () => 1_000_000 });
    const lease = createApprovalTerminal({ openSync: () => 9, closeSync() {}, writeSync: (_fd, text) => { written.push(text); return Buffer.byteLength(text); } }).acquire();
    try {
      const link = await page.prepare({ card: approvalCard(1, PURCHASE), stopped: () => false, expiresAt: 1_060_000 }), decision = pageAnswer(link.decision);
      lease.write(link.url);
      link.activate();
      const shown = await fetch(link.url), html = await shown.text();
      const pressed = await fetch(`${link.url}/deny`, { method: 'POST', headers: { origin: new URL(link.url).origin } }), answer = await decision;
      link.cancel();
      return { isOneWallet: typeof wallet.createKeystoreWalletActions === 'function' && wallet.createKeystoreWalletActions === seam.createKeystoreWalletActions,
        isWritten: written.length === 1 && written[0].includes(link.url), status: [shown.status, pressed.status], html, answer };
    } finally { lease.close(); await page.close(); }
  },

  /** The server buys with the state folder it takes by itself, under this daily limit: an amount, 'empty' or 'unset'. */
  async buy(limit) {
    const { mock } = await import('node:test'), done = [];
    const { createFactoryWorld, observed } = await import('./factory-world.mjs');
    const settings = { DEMOS_STATE_DIR: undefined, DEMOS_DAILY_CAP_DEM: { empty: '', unset: undefined }[limit] };
    if (!['empty', 'unset'].includes(limit)) settings.DEMOS_DAILY_CAP_DEM = limit;
    try {
      const w = await createFactoryWorld({ mock, after: work => done.push(work) }, { usesDefaultState: true, settings });
      const files = () => readdirSync(w.dir, { recursive: true }).sort(), before = files(), { reads } = w.node, call = await w.serverTools();
      const { isError = false, content } = await call('dacs_buy', w.request), { code, status, purchaseId } = JSON.parse(content[0].text);
      await Promise.allSettled(w.visits);
      const isOpen = ({ released }) => !released;
      return { isError, code, status, purchaseId, isNamed: typeof purchaseId === 'string', stateDir: w.purchaseConfig.stateDir.replace(w.dir, '<home>'), links: w.links.length, effects: w.effects(),
        reads: w.node.reads - reads, parts: Object.keys(observed.calls), added: files().filter(name => !before.includes(name)), reserved: w.reserved().filter(isOpen).map(({ stage }) => stage).sort(), charges: await chargesOf(w) };
    } finally { for (const work of done) await work(); }
  },
};

const [step, argument] = process.argv.slice(2);
console.log(JSON.stringify(await steps[step](argument)));
