import test from 'node:test';
import assert from 'node:assert/strict';
import { SWITCHES, loadConfig, ConfigError } from '../src/config.mjs';
import { runtimeNames, switchView } from './helpers/env-contract-view.mjs';

test('switch default, strict off/on, env names and switch file entry', () => {
  const base = { DACS_PUBLIC_ORIGIN: 'https://plugin.example', DACS_OAUTH_COOKIE_KEYS: 'TEST'.repeat(16) };
  assert.equal(loadConfig(base).showcaseReceipt, 'off');
  for (const value of ['off','on']) assert.equal(loadConfig({ ...base, DACS_SHOWCASE_RECEIPT: value }).showcaseReceipt, value);
  for (const value of ['', 'ON', 'true', '1', 0, false]) assert.throws(() => loadConfig({ ...base, DACS_SHOWCASE_RECEIPT: value }), ConfigError);
  const view = switchView(), names = Object.keys(view).sort();
  assert.deepEqual(names, SWITCHES.map(s => s.env).sort());
  assert.deepEqual(runtimeNames().filter(name => names.includes(name)), names);
  assert.deepEqual(view.DACS_SHOWCASE_RECEIPT, { kind: 'enum', values: ['off','on'], default: 'off', deployValue: 'off', operator: true });
});
