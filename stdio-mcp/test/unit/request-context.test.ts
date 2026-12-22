import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { test } from 'node:test';
import { createRequestContext } from '../../src/request_context.js';

test('completed requests reuse one async store across scopes', (t) => {
  // Count activated stores directly, independent of timing and garbage collection.
  const run = t.mock.method(AsyncLocalStorage.prototype, 'run');
  for (let i = 0; i < 32; i++) {
    const scope = createRequestContext();
    const request = { name: 'read', args: { i } };
    scope.run(request, () => assert.equal(scope.getStore(), request));
    assert.equal(scope.getStore(), undefined);
  }
  assert.equal(new Set(run.mock.calls.map((call) => call.this)).size, 1);
});

test('overlapping calls on one scope keep their own request', async () => {
  const scope = createRequestContext();
  const first = { name: 'read', args: { item: 1 } };
  const second = { name: 'read', args: { item: 2 } };
  const pending = scope.run(first, async () => {
    await Promise.resolve();
    return scope.getStore();
  });
  await scope.run(second, async () => {
    assert.equal(scope.getStore(), second);
    assert.equal(await pending, first);
    assert.equal(scope.getStore(), second);
  });
  assert.equal(scope.getStore(), undefined);
});

test('overlapping full and keyless scopes finish independently', async () => {
  const full = createRequestContext();
  const keyless = createRequestContext();
  const outer = { name: 'prepare', args: {} };
  const other = { name: 'read', args: {} };
  const pending = full.run(outer, async () => {
    await Promise.resolve();
    return { full: full.getStore(), keyless: keyless.getStore() };
  });
  assert.equal(full.getStore(), undefined);
  await keyless.run(other, async () => {
    assert.equal(full.getStore(), undefined);
    const observed = await pending;
    assert.equal(observed.full, outer);
    assert.equal(observed.keyless, undefined);
    assert.equal(keyless.getStore(), other);
    assert.equal(full.getStore(), undefined);
  });
  assert.equal(keyless.getStore(), undefined);
  assert.equal(full.getStore(), undefined);
});

test('nested calls restore each scope independently', async () => {
  const left = createRequestContext();
  const right = createRequestContext();
  const outer = { name: 'outer', args: {} };
  const middle = { name: 'middle', args: {} };
  const inner = { name: 'inner', args: {} };
  await left.run(outer, async () => {
    assert.equal(right.getStore(), undefined);
    await right.run(middle, async () => {
      assert.equal(left.getStore(), outer);
      await left.run(inner, async () => {
        await Promise.resolve();
        assert.equal(left.getStore(), inner);
        assert.equal(right.getStore(), middle);
      });
      assert.equal(left.getStore(), outer);
      assert.equal(right.getStore(), middle);
    });
    assert.equal(left.getStore(), outer);
    assert.equal(right.getStore(), undefined);
  });
  assert.equal(left.getStore(), undefined);
  assert.equal(right.getStore(), undefined);
});

test('completion restores the caller and preserves the callback result', async () => {
  const scope = createRequestContext();
  const request = { name: 'read', args: {} };
  const result = Promise.resolve({ done: true });
  assert.equal(scope.run(request, () => result), result);
  assert.equal(scope.getStore(), undefined);
  await result;
  assert.equal(scope.getStore(), undefined);
});

test('a rejected callback preserves its reason and restores the outer request', async () => {
  const scope = createRequestContext();
  const outer = { name: 'outer', args: {} };
  const reason = new Error('inert rejection');
  await scope.run(outer, async () => {
    const pending = scope.run({ name: 'inner', args: {} }, () => Promise.reject(reason));
    await assert.rejects(pending, (error: unknown) => error === reason);
    assert.equal(scope.getStore(), outer);
  });
  assert.equal(scope.getStore(), undefined);
});

test('async work started inside a request inherits its scope', async () => {
  const scope = createRequestContext();
  const request = { name: 'read', args: {} };
  const { later } = scope.run(request, () => ({
    later: Promise.resolve().then(() => scope.getStore()),
  }));
  assert.equal(scope.getStore(), undefined);
  assert.equal(await later, request);
  assert.equal(scope.getStore(), undefined);
});
