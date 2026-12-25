// Asks the real server for a purchase while the buyer reads another network record than the approved one, once over a node of the approved chain
// and once over a node of the record's own chain. Prints what the buyer took from the record, and what each request built, showed and sent.
import './pin-record-hook.mjs';
import { mock } from 'node:test';

const { createFactoryWorld, forget, observed } = await import('./factory-world.mjs');
const { DEC16_BLOCK_ONE_FALLBACK, DEC16_TESTNET } = await import('../../src/admission.mjs');

async function ask(chain) {
  const done = [];
  forget();
  try {
    const w = await createFactoryWorld({ mock, after: work => done.push(work) });
    if (chain) w.node.chain = chain;
    const call = await w.serverTools(), { isError, content } = await call('dacs_buy', w.request);
    return { isError, code: JSON.parse(content[0].text).code, parts: Object.keys(observed.calls), links: w.links.length, effects: w.effects(), reserved: w.reserved().length };
  } finally {
    for (const work of done) await work();
    mock.restoreAll();
  }
}

const answers = { approved: await ask(), own: await ask(DEC16_TESTNET.chainIdentity) };
console.log(JSON.stringify({ values: { ...DEC16_TESTNET, ...DEC16_BLOCK_ONE_FALLBACK }, answers }));
