// A new process with the purchase switch back at 'held', over the files that another process left. It looks one purchase up, tries to buy, and
// runs the repair command of the buyer guide with the answers of a person. Prints what it saw as JSON.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mock } from 'node:test';
import { deserialize } from 'node:v8';
import { createFactoryWorld } from './factory-world.mjs';

const { STDIO_PURCHASE_ACTIVATION } = await import('../../src/activation.mjs');
const { createColdStatus } = await import('../../src/cold-status.mjs');
const { resolvePurchase } = await import('../../src/resolve-purchase.mjs');
const { resolutionPortsOf } = await import('../../src/runtime.mjs');
const { from, purchaseId } = deserialize(readFileSync(process.argv[2]));
assert.equal(STDIO_PURCHASE_ACTIVATION, 'held');
const world = await createFactoryWorld({ mock, after() {} }, { from, openInitial: false }), before = world.effects();
const call = await world.serverTools(), tool = async (name, args) => JSON.parse((await call(name, args)).content[0].text);
const seen = { status: await tool('dacs_purchase_status', { purchaseId }), refused: [await tool('dacs_buy', { purchaseId }), await tool('dacs_buy', { ...world.request, new_purchase: true })] };
await call.close();

const shown = [], waiting = ['Test Operator', purchaseId];
seen.repair = await resolvePurchase({
  args: [purchaseId], clock: world.clock, createColdStatus, loadSettings: async () => world.purchaseConfig,
  terminal: { acquire: () => ({ write: text => shown.push(text), close() {} }), discardTerminalInput() {}, readTerminalLine: () => waiting.shift() ?? null },
  async openPorts() {
    const { factory } = world.openFactory({ seams: { recordsOnly: true } });
    try { return Object.freeze({ ...resolutionPortsOf(await factory.get()), heldStep: factory.heldStep, close: factory.close }); } catch (error) { await factory.close().catch(() => {}); throw error; }
  },
});
seen.shown = shown.join('');
const again = await world.serverTools();
seen.after = JSON.parse((await again('dacs_purchase_status', { purchaseId })).content[0].text);
await again.close();
seen.links = world.links.length;
seen.isUnchanged = JSON.stringify(world.effects()) === JSON.stringify(before);
seen.reserved = world.reserved().map(({ stage, released, settlements }) => [stage, released, settlements.length]);
console.log(JSON.stringify(seen));
