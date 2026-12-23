import { test } from 'node:test';

test('skipped', { skip: true }, () => {});
test('pending', { todo: true }, () => {});
test('repeated', () => {});
test('repeated', () => {});
test('__proto__', () => {});
test('parent', t => {
  t.test('unfinished', () => new Promise(() => {}));
  throw new Error('stop with a child running');
});
