// A purchase limit that this server doesn't keep yet stops its start, so a limit that looks set is never ignored in silence.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ConfigError, loadConfig } from '../src/config.mjs';

const env = { DACS_PUBLIC_ORIGIN: 'https://plugin.test', DACS_OAUTH_COOKIE_KEYS: 'TEST-cookie-key-'.repeat(3) };

for (const [name, value] of [
  ['DEMOS_RECIPIENT_ALLOWLIST', '0x' + '1'.repeat(64)],
  ['DACS_MAX_PURCHASE_OS', '1000000000'],
  ['DACS_DAILY_SPEND_CAP_OS', '5000000000'],
  ['DACS_DAILY_SPEND_WINDOW_MS', '86400000'],
]) test(`${name} stops the start with its own name`, () => {
  assert.throws(() => loadConfig({ ...env, [name]: value }), error => error instanceof ConfigError
    && error.message === `${name} is not supported by this server yet and would limit nothing; remove it to start the server`);
  // An empty value sets no limit, so the server starts as before.
  for (const empty of ['', ' ']) assert.equal(Object.isFrozen(loadConfig({ ...env, [name]: empty })), Object.isFrozen(loadConfig(env)), JSON.stringify(empty));
});

test('without them the settings load and name none of these limits', () => {
  const config = loadConfig(env);
  for (const field of ['recipientAllowlist', 'maxPurchaseOs', 'dailySpendCapOs', 'dailySpendWindowMs']) assert.equal(Object.hasOwn(config, field), false);
});
