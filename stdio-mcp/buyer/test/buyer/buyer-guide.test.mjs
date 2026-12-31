import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const BUYER_MD = path.join(import.meta.dirname, '../../../BUYER.md');

test('BUYER.md puts set the daily limit first and explains how to fund the wallet with test DEM', () => {
  const doc = fs.readFileSync(BUYER_MD, 'utf8');
  const start = doc.indexOf('## Before your first purchase');
  assert.ok(start > 0, 'BUYER.md is missing "Before your first purchase"');
  const nextHeading = doc.indexOf('\n## ', start + 1);
  const section = doc.slice(start, nextHeading === -1 ? undefined : nextHeading);

  // Step 1 is setting the daily limit, keeping the 10 DEM default.
  assert.match(section, /1\.\s+\*\*Set the daily limit\.\*\*/);
  assert.match(section, /default `DEMOS_DAILY_CAP_DEM` of `10` DEM stays/i);
  assert.match(section, /\(#set-the-daily-limit\)/);
  assert.ok(doc.includes('### Set the daily limit'));

  // Step 2 covers seeing the address, required amount (price + held fee), and where test DEM comes from.
  assert.match(section, /2\.\s+\*\*Fund the purchase wallet with test DEM\.\*\*/);
  assert.match(section, /keystore create/);
  assert.match(section, /address:/);
  assert.match(section, /`address` field/);
  assert.match(section, /price plus up to about 39 DEM held/i);
  assert.match(section, /\(#limits-and-cost\)/);
  assert.ok(doc.includes('## Limits and cost'));
  assert.match(section, /does not ship or confirm a faucet URL/i);
  assert.match(section, /network coordinator/i);

  // No invented faucet host or URL in the funding section.
  assert.doesNotMatch(section, /https?:\/\//i);
  assert.doesNotMatch(section, /faucet\./i);
  assert.doesNotMatch(section, /0x[0-9a-f]{40,}/i);
});

test('BUYER.md says that the approval link is only in the terminal, and what happens when the app paints over it', () => {
  const doc = fs.readFileSync(BUYER_MD, 'utf8');
  assert.match(doc, /\/dev\/tty/);
  assert.match(doc, /repaint/i);
  assert.match(doc, /The link is kept nowhere else/);
  assert.match(doc, /nothing is paid without your approval/);
  assert.match(doc, /The plugin does not put the link in a tool result, so the assistant cannot\s+approve for you through tool output/);
  assert.doesNotMatch(doc, /approval-link/);
});
