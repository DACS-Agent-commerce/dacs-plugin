import { linkFromWrite } from './approval-link.mjs';
import assert from 'node:assert/strict';
import { createApprovalTerminal } from '../../src/approval-terminal.mjs';

/** Drive the real approval page as the person at the terminal would. `readLink` resolves the next link shown there.
 * With `unavailableAt` 1 or 2, `terminal` refuses that approval and passes earlier links to this driver. */
export function createPageDouble({ readLink, unavailableAt = null } = {}) {
  const shown = [], waiting = [];
  let opened = 0, cards = 0, latch = Promise.withResolvers();
  latch.resolve();
  const terminal = unavailableAt === null ? undefined : createApprovalTerminal({
    openSync() { if (++opened === unavailableAt) throw Error('no terminal'); return 1; },
    writeSync(_, text) {
      const link = linkFromWrite(text), next = waiting.shift();
      if (next) next(link); else shown.push(link);
      return Buffer.byteLength(text);
    },
    closeSync() {},
  });
  const nextLink = terminal ? () => new Promise(resolve => { if (shown.length) resolve(shown.shift()); else waiting.push(resolve); }) : readLink;
  async function decide(action) {
    const link = await nextLink();
    const card = await fetch(link, { redirect: 'error' });
    assert.equal(card.status, 200);
    assert.match(await card.text(), /<form/);
    cards++;
    await latch.promise;
    const reply = await fetch(link + action, { method: 'POST', headers: { origin: new URL(link).origin }, redirect: 'error' });
    assert.equal(reply.status, 200);
  }
  return {
    approve: () => decide('/approve'),
    deny: () => decide('/deny'),
    /** Keep the next decision back until `release`. */
    hold() { latch = Promise.withResolvers(); },
    release() { latch.resolve(); },
    cardsShown: () => cards,
    terminal,
  };
}
