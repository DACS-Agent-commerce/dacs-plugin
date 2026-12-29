import assert from 'node:assert/strict';
import {writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {open, purchase} from '../issued-order.mjs';

const [mode, dir] = process.argv.slice(2), state = {...purchase(), dir};
if (mode === 'locked') {
  await assert.rejects(open(state, assert.fail), {code: 'journal_locked'});
} else {
  assert.equal(mode, 'retire');
  let confirmed = false;
  Object.defineProperty(state, 'stop', {get() {
    if (confirmed) process.exit(23);
    return false;
  }});
  const w = await open(state, ask => {
    assert.equal(ask().delivery.state, 'own-wallet');
    writeFileSync(join(dir, 'retired'), state.requestHash, {flag: 'wx', mode: 0o600});
    confirmed = true;
    return {retired: true};
  });
  await w.start();
  assert.fail('expected a stop before the local save');
}
