import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

test('the buyer guide keeps the purchase records together when moving a wallet', () => {
  const guide = readFileSync(new URL('../../BUYER.md', import.meta.url), 'utf8').replace(/\s+/g, ' ');
  assert.ok(guide.includes(
    'Move or copy `<keystore>.purchases.json`, `<keystore>.purchase-initialized` and `<keystore>.purchases.sqlite` together with ' +
    '`<keystore>.purchases.sqlite-wal`, `<keystore>.purchases.sqlite-shm` and `<keystore>.purchase-approvals.json` whenever present. ' +
    'No program may have any of these files open during the move or copy.',
  ));
});
