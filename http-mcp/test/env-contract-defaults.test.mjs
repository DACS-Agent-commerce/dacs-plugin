// The defaults and values the shipped files state agree with loadConfig: the
// switch files (src/switches/) and the settings .env.example lists. Setting a
// variable to its stated default changes nothing against leaving it unset,
// another value does change the result (so the comparison can see it), every
// stated value is accepted and any other is refused. This is the drift check
// for src/config.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ConfigError, SWITCHES, loadConfig } from '../src/config.mjs';
import { switchView } from './helpers/env-contract-view.mjs';

const BASE = { DACS_PUBLIC_ORIGIN: 'https://plugin.example', DACS_OAUTH_COOKIE_KEYS: 'k'.repeat(32) };
const chain = { DACS_CHAIN_RPC_URL: 'https://rpc.example' };
// The settings a variable is read under, when it is not read by default.
const CONTEXT = {
  DACS_AUTH_MODE: { DACS_OAUTH_ISSUER: 'https://issuer.example' },
  DACS_OAUTH_SCOPE_CLAIM: { DACS_AUTH_MODE: 'external', DACS_OAUTH_ISSUER: 'https://issuer.example' },
  DACS_CHAIN_NETWORK: chain,
};
// Values accepted only together with other settings.
const VALUE_CONTEXT = {
  'DACS_EMBEDDED_WALLET_WRITES=simulated-loopback': { DACS_CHAIN_RPC_URL: 'http://127.0.0.1:9', DACS_ALLOW_INSECURE_LOCALHOST: '1' },
  'DACS_EMBEDDED_WALLET_WRITES=testnet-held': { ...chain, DACS_CHAIN_NETWORK: 'demos-testnet' },
};
// The .env.example lines that state no default: required settings, placeholders for the operator's own
// origins, and the container's own host and data folder.
const NOT_DEFAULTS = ['DACS_PUBLIC_ORIGIN', 'HOST', 'DACS_DATA_DIR', 'DACS_OAUTH_COOKIE_KEYS', 'DACS_OAUTH_ISSUER', 'DACS_OAUTH_JWKS_URI',
  'DACS_OAUTH_REQUIRE_AT_JWT', 'DACS_DIRECTORY_ORIGIN', 'DACS_CHAIN_RPC_URL', 'DACS_EMBEDDED_WALLET_GITHUB_API_ORIGIN'];
// The settings that take one of a fixed set of values.
const VALUES = {
  DACS_AUTH_MODE: ['builtin', 'external'],
  DACS_DEM_AMOUNT_ENCODING: ['os-string', 'dem-number'],
  DACS_IDENTITY_WRITES: ['held', 'simulated-fixture-only'],
  DACS_EMBEDDED_WALLET_WRITES: ['off', 'simulated-loopback', 'testnet-held', 'testnet-tp1'],
};
// Values that another setting's rule refuses here, with that rule's message; the name itself is accepted.
const REFUSED_BY_RULE = { 'DACS_EMBEDDED_WALLET_WRITES=testnet-tp1': 'DACS_EMBEDDED_WALLET_WRITES=testnet-tp1 requires DACS_SDK_PURCHASES=on' };

function otherValue(name, value) {
  if (VALUES[name]) return VALUES[name].find((v) => v !== value);
  if (value === '0') return '1';
  if (/^\d+$/.test(value)) return String(Number(value) + 1);
  if (value.startsWith('https://')) return `${value},https://other.example`;
  return `${value}-other`;
}

/** What loadConfig does with env: its result, or its refusal's message. Any other error is a failure. */
function outcome(env) {
  try { return loadConfig(env); } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    return error.message;
  }
}

test('the defaults and values of the switch files and .env.example agree with loadConfig', async (t) => {
  await t.test('a switch file\'s default and deploy value are what loadConfig uses when the switch is unset', () => {
    const view = switchView(), unset = loadConfig(BASE);
    assert.equal(SWITCHES.length, Object.keys(view).length);
    assert.ok(SWITCHES.length >= 12);
    for (const { env: name, configKey, kind } of SWITCHES) {
      const spec = view[name], other = kind === 'flag' ? '1' : spec.values.find((v) => v !== spec.default);
      assert.equal(unset[configKey], kind === 'flag' ? false : spec.default, `${name}: the result when unset is not the file's default`);
      assert.deepEqual(outcome({ ...BASE, [name]: spec.default }), unset, `${name}: loadConfig's default is not the file's ${spec.default}`);
      if (spec.deployValue !== undefined) assert.deepEqual(outcome({ ...BASE, [name]: spec.deployValue }), unset, `${name}: a deployment that leaves it unset does not get ${spec.deployValue}`);
      // A held value, or one another setting's rule refuses, changes the result into that refusal.
      assert.notDeepEqual(outcome({ ...BASE, [name]: other }), unset, `${name}=${other} changes nothing`);
    }
  });

  await t.test('a switch file\'s values are exactly the values loadConfig accepts', () => {
    const view = switchView();
    for (const { env: name, configKey, kind, held } of SWITCHES) {
      if (kind === 'flag') {
        for (const value of ['', '0', 'true', 'on', '01']) assert.equal(loadConfig({ ...BASE, [name]: value })[configKey], false, `${name}=${value}`);
        assert.ok(Object.hasOwn(held, '1') || loadConfig({ ...BASE, [name]: '1' })[configKey] === true, `${name}=1`);
        continue;
      }
      const invalid = `${name} must be `;
      for (const value of view[name].values) {
        const result = outcome({ ...BASE, [name]: value });
        if (typeof result === 'string') assert.ok(!result.startsWith(invalid), `${name}=${value} is refused as an unknown value`);
        else assert.equal(result[configKey], value, `${name}=${value}`);
      }
      for (const value of ['not-a-listed-value', '']) {
        assert.throws(() => loadConfig({ ...BASE, [name]: value }), (error) => error instanceof ConfigError && error.message.startsWith(invalid), `${name} accepts a value the file does not list`);
      }
    }
  });

  const example = Object.fromEntries([...readFileSync(new URL('../.env.example', import.meta.url), 'utf8').matchAll(/^(?:# )?([A-Z][A-Z0-9_]*)=(.*)$/gm)].map(([, name, value]) => [name, value]));
  await t.test('the static defaults .env.example states are what loadConfig uses when the variable is unset', () => {
    for (const name of NOT_DEFAULTS) assert.ok(Object.hasOwn(example, name), `${name} is no longer in .env.example`);
    const stated = Object.entries(example).filter(([name]) => !NOT_DEFAULTS.includes(name));
    assert.ok(stated.length >= 15);
    for (const [name, value] of stated) {
      const context = { ...BASE, ...CONTEXT[name] };
      const unset = loadConfig(context);
      assert.deepEqual(loadConfig({ ...context, [name]: value }), unset, `${name}: loadConfig's default is not .env.example's ${value}`);
      const other = otherValue(name, value);
      assert.notDeepEqual(loadConfig({ ...context, ...VALUE_CONTEXT[`${name}=${other}`], [name]: other }), loadConfig({ ...context, ...VALUE_CONTEXT[`${name}=${other}`] }), `${name}=${other} changes nothing here; add the settings it is read under to CONTEXT`);
    }
  });

  await t.test('a static setting with a fixed set of values accepts exactly those, and its refusal names them', () => {
    for (const [name, values] of Object.entries(VALUES)) {
      assert.ok(values.includes(example[name]), name);
      const context = { ...BASE, ...CONTEXT[name] };
      for (const value of values) {
        const result = outcome({ ...context, ...VALUE_CONTEXT[`${name}=${value}`], [name]: value }), rule = REFUSED_BY_RULE[`${name}=${value}`];
        if (rule) assert.equal(result, rule);
        else assert.equal(typeof result, 'object', `${name}=${value}: ${result}`);
      }
      const refusal = outcome({ ...context, [name]: 'not-a-listed-value' });
      assert.equal(typeof refusal, 'string', `${name} accepts a value outside its set`);
      const named = refusal.replace(`${name} must be `, '').replace(/\([^)]*\)/g, '').split(/, | or /).map((value) => value.trim()).filter(Boolean);
      assert.deepEqual(named.sort(), [...values].sort(), name);
    }
  });
});
