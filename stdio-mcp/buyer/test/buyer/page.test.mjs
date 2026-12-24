import test from 'node:test';
import assert from 'node:assert/strict';
import { paidWriteLines } from '../../src/page.mjs';
import { PAID_WRITE_FEE_CEILING_OS } from '@kynesyslabs/dacs-client';
import { PAGE, runRole, SEAM } from '../helpers/server-runs.mjs';

test('actual loopback Start card: zero wallet calls, the whole text to sign, a single-use link', async t => {
  const { answer, reply, again, policy, text, rows, message, price, payee, network, links, before, effects } = await runRole(t, 'browser');
  assert.deepEqual([answer, reply, links, before, effects], [SEAM, 200, 1, 0, 0]);
  assert.notEqual(again, 200);
  assert.equal(policy, 'same-origin');
  // Every row of the card is on the page, and the rows of the text to sign give the saved text.
  assert.ok(rows.length > 10);
  for (const [label, value] of rows) assert.ok(text.includes(label) && text.includes(value), label);
  const shown = Object.fromEntries(rows.toReversed());
  assert.deepEqual([shown.Price, shown.Payee, shown.Network, shown.Approval], [`${price} DEM`, payee, network, 'Start']);
  for (const line of paidWriteLines(PAID_WRITE_FEE_CEILING_OS)) assert.ok(text.includes(line), line);
  const facts = JSON.parse(message.slice(message.indexOf('{')));
  for (const part of [facts.seller, facts.listingPin.contentHash]) assert.ok(rows.map(([, value]) => value).join('').includes(part), part);
});
test('MCP default uses actual local page, with no elicitation or approval secret in tool results', async t => {
  const { bought, known, replies, events, elicited, effects } = await runRole(t, 'flow');
  assert.deepEqual([bought.answer, replies, events], [SEAM, [200], PAGE]);
  assert.doesNotMatch(JSON.stringify([bought, known]), /\/a\/|bearer/i);
  // The client would have accepted every question asked in the chat.
  assert.deepEqual([elicited, effects], [0, 0]);
});
