/** Apply JSON's object conversion before visiting children. Conversion errors propagate. */
export function prepareJson(value, key) {
  return value && typeof value === 'object' && typeof value.toJSON === 'function' ? value.toJSON(key) : value;
}

const omitted = value => value === undefined || typeof value === 'function' || typeof value === 'symbol';

/** Return a JSON prefix and a cut flag. Conversion and member errors propagate. */
export function boundedJsonText(value, limit, { member, readLimit = limit } = {}) {
  let text = '', truncated = false;
  const stack = [];
  function write(part) {
    if (text.length + part.length > limit) truncated = true;
    else text += part;
  }
  function string(input) {
    write('"');
    for (let i = 0; !truncated && i < input.length;) {
      if (!readLimit || text.length === limit) { truncated = true; break; }
      readLimit--;
      const point = String.fromCodePoint(input.codePointAt(i));
      write(JSON.stringify(point).slice(1, -1));
      i += point.length;
    }
    if (!truncated) write('"');
  }
  function visit(item) {
    if (typeof item === 'string') return string(item);
    if (!item || typeof item !== 'object') return write(omitted(item) ? 'null' : JSON.stringify(item));
    const array = Array.isArray(item);
    write(array ? '[' : '{');
    if (truncated) return;
    // A model projection can already have counted these keys to decide whether to wrap.
    const keys = array ? null : member?.keyLists?.get(item) ?? Reflect.ownKeys(item);
    stack.push({ item, keys, length: array ? item.length : keys.length, index: 0, comma: false });
  }
  visit(prepareJson(value, ''));
  while (stack.length && !truncated) {
    const frame = stack.at(-1);
    const { item, keys, index, length } = frame;
    if (index === length) {
      stack.pop();
      write(keys ? '}' : ']');
      continue;
    }
    if (!readLimit || text.length === limit) { truncated = true; break; }
    readLimit--;
    frame.index++;
    const key = keys ? keys[index] : String(index);
    if (keys && (typeof key !== 'string' || !Object.getOwnPropertyDescriptor(item, key)?.enumerable)) continue;
    const child = prepareJson(member ? member(item, key, item[key]) : item[key], key);
    if (keys && omitted(child)) continue;
    if (frame.comma) write(',');
    frame.comma = true;
    if (keys) {
      string(key);
      if (truncated) break;
      write(':');
    }
    if (!truncated) visit(child);
  }
  return { text, truncated };
}
