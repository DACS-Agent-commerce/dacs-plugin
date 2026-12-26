import test from 'node:test';
import assert from 'node:assert/strict';
import { checkLine } from './helpers/log-call-scan.mjs';
import { createLogger } from '../src/util/log.mjs';
import { LOG_ENTRIES_MAX, LOG_NOT_LOGGED, LOG_VALUES_MAX, scrubFields } from '../src/util/log-scrub.mjs';

test('unreadable log inputs have a fixed marker and readable fields stay on one line', () => {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  const unavailable = () => { throw new Error('unavailable'); };
  const lines = [];
  const logger = createLogger({ sink: line => lines.push(line) });
  for (const message of [proxy, new Proxy([], { get: unavailable }), new Proxy(['value'], {
    getOwnPropertyDescriptor(target, key) { return key === 'length' ? Reflect.getOwnPropertyDescriptor(target, key) : unavailable(); },
  }), new Proxy([], { getOwnPropertyDescriptor: unavailable })]) {
    logger.error('tool_error', { tool: 'read', message });
  }
  assert.deepEqual(lines.map(line => JSON.parse(line).message), [LOG_NOT_LOGGED, [], [LOG_NOT_LOGGED], LOG_NOT_LOGGED]);
  for (const line of lines) {
    assert.equal(JSON.parse(line).tool, 'read');
    assert.doesNotMatch(line, /unavailable|[\r\n]/);
  }
  logger.error('tool_error', proxy);
  assert.equal(checkLine(lines.at(-1)), 'tool_error');
  assert.deepEqual(Object.keys(JSON.parse(lines.at(-1))).sort(), ['at', 'event', 'level']);
  assert.deepEqual(scrubFields(proxy, 'tool_error'), {});
  assert.deepEqual(scrubFields(new Proxy({}, { getOwnPropertyDescriptor: unavailable }), 'http'),
    { method: LOG_NOT_LOGGED, path: LOG_NOT_LOGGED, status: LOG_NOT_LOGGED, ms: LOG_NOT_LOGGED });
});

test('log lists use one numeric length and leave other values opaque', () => {
  let conversions = 0;
  const length = { valueOf() { conversions++; return 1; } };
  let gets = 0, lengths = 0;
  const scopes = new Proxy(['text'], { get() { gets++; return length; } });
  assert.deepEqual(scrubFields({ scopes }, 'mcp_tool'), { scopes: ['text'] });
  assert.equal(gets, 0);
  const unreadable = new Proxy(['text'], { getOwnPropertyDescriptor(target, key) {
    assert.equal(key, 'length');
    lengths++;
    return { ...Reflect.getOwnPropertyDescriptor(target, key), value: length };
  } });
  assert.deepEqual(scrubFields({ scopes: unreadable }, 'mcp_tool'), { scopes: LOG_NOT_LOGGED });
  assert.equal(lengths, 1);
  assert.equal(conversions, 0);
});

test('object members and list items share the line limit and mark the first omitted field', () => {
  let reads = 0;
  const count = { getOwnPropertyDescriptor(target, key) { reads++; return Reflect.getOwnPropertyDescriptor(target, key); } };
  const row = new Proxy(Array(LOG_ENTRIES_MAX).fill('x'), count);
  const path = new Proxy(Array(LOG_ENTRIES_MAX).fill(row), count);
  const fields = new Proxy({ method: 'GET', path, status: 200, ms: 1 }, count);
  const result = scrubFields(fields, 'http');
  assert.equal(reads, LOG_VALUES_MAX);
  assert.equal(result.method, 'GET');
  assert.equal(result.path.at(-1), '…');
  assert.equal(result.path.at(-2).at(-1), '…');
  assert.equal(result.status, '…');
  assert.ok(!Object.hasOwn(result, 'ms'));
  reads = 0;
  const partial = scrubFields(new Proxy({ method: 'GET', path }, count), 'http');
  assert.equal(reads, LOG_VALUES_MAX);
  assert.deepEqual(partial, result);
});
