import { types } from 'node:util';

// Match the limits and exclusions of saved-state-view without loading the report or SDK modules.
export const SAVED_STRING_LIMIT = 4096;
const SAVED_ENTRIES_LIMIT = 4096;
const MAX_DEPTH = 8;
const DROPPED = new Set(['signature', 'signedTransaction', 'signedBytes', 'privateKey', 'seed', 'mnemonic', 'capability', 'token', 'replay']);

export function plain(value) {
  if (!value || typeof value !== 'object' || types.isProxy(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function loss(path) {
  throw new Error('saved field would be left out or cut: ' + path);
}

function field(object, name) {
  if (object === null || typeof object !== 'object' || types.isProxy(object) || DROPPED.has(name)) return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(object, name);
  return descriptor?.enumerable && Object.hasOwn(descriptor, 'value') ? descriptor.value : undefined;
}

function copy(value, depth, path) {
  if (value === null || typeof value === 'boolean' || Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    if (!value.isWellFormed() || value.length > SAVED_STRING_LIMIT) loss(path);
    return value;
  }
  if (depth >= MAX_DEPTH || types.isProxy(value)) loss(path);
  const child = name => copy(field(value, name), depth + 1, path + '.' + name);
  if (Array.isArray(value)) {
    if (value.length > SAVED_ENTRIES_LIMIT) loss(path);
    const result = [];
    for (let i = 0; i < value.length; i++) result.push(child(i));
    if (Reflect.ownKeys(value).length !== value.length + 1) loss(path);
    return result;
  }
  if (!plain(value)) loss(path);
  const keys = Reflect.ownKeys(value);
  if (keys.length > SAVED_ENTRIES_LIMIT) loss(path);
  return Object.fromEntries(keys.map(name => {
    if (typeof name !== 'string') loss(path);
    return [name, child(name)];
  }));
}

// Define own members even when a path happens to name an inherited object property.
function put(target, key, value) {
  Object.defineProperty(target, key, { value, enumerable: true, configurable: true, writable: true });
}

/** Project the requested paths losslessly or name the first path the saved view cannot carry. */
export function strictSavedStateView(value, members) {
  const view = {};
  for (const path of members) {
    const names = path.split('.');
    let source = value;
    for (const name of names) source = field(source, name);
    if (source === undefined) throw new Error('missing required saved field: ' + path);
    const saved = copy(source, names.length, path);
    let target = view;
    for (const name of names.slice(0, -1)) {
      if (!Object.hasOwn(target, name)) put(target, name, {});
      target = target[name];
    }
    put(target, names.at(-1), saved);
  }
  return view;
}
