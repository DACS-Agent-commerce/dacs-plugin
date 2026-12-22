// For tests of what lies behind the purchase hold: importing this module makes every later import of
// src/sdk/purchase-hold.mjs in this process load it with the hold set to false. The hold is a constant with no option or
// setting, so the module's source is the only place a test can lift it. Import this file first and the modules under test
// with `await import(...)` after it, since a file's static imports load together.
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

const HELD = 'const PURCHASE_PATH_HELD = true;';
const MODULE = new URL('../../src/sdk/purchase-hold.mjs', import.meta.url).href;

registerHooks({
  load(url, context, nextLoad) {
    const loaded = nextLoad(url, context);
    if (url !== MODULE) return loaded;
    const source = String(loaded.source);
    assert.equal(source.split(HELD).length, 2, 'the hold is set once');
    return { ...loaded, source: source.replace(HELD, HELD.replace('true', 'false')) };
  },
});

const { purchasePathHeld } = await import(MODULE);
assert.equal(purchasePathHeld(), false, 'this file must be imported before the module it changes');
