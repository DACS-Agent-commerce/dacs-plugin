import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

test('the buyer guide keeps the purchase records together when moving a wallet', () => {
  const guide = readFileSync(new URL('../../BUYER.md', import.meta.url), 'utf8').replace(/\s+/g, ' ');
  assert.ok(guide.includes(
    'To move a wallet, move its whole folder. Keep `<keystore>.purchases.json`, `<keystore>.purchase-initialized` and `<keystore>.purchases.sqlite` together. ' +
    'Keep `<keystore>.purchases.sqlite-wal` and `<keystore>.purchases.sqlite-shm` with the database whenever they are present, also after a hard stop. ' +
    'Include `<keystore>.purchase-approvals.json` whenever it exists. ' +
    'Include `<keystore>.wallet-journal.sqlite`, `<keystore>.wallet-journal.sqlite-wal` and `<keystore>.wallet-journal.sqlite-shm` whenever present. ' +
    'No program may have any of these files open during the move or copy.',
  ));
});
