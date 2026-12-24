/** Returns sorted JSON without normalizing strings; objects in `preserve` keep their own key order if round-trippable. */
export function canonicalValue(value, preserve) { return encodeValue(value, new Set(), preserve, false); }
function encodeValue(value, ancestors, preserve, keepOrder) {
  if (value === null || ['string', 'boolean'].includes(typeof value)
    || (typeof value === 'number' && Number.isFinite(value) && (!keepOrder || !Object.is(value, -0)))) return JSON.stringify(value);
  if (typeof value !== 'object' || ancestors.has(value)) throw new TypeError('expected an acyclic JSON value');
  const keep = keepOrder || Boolean(preserve?.has(value));
  ancestors.add(value);
  const encode = (item) => encodeValue(item, ancestors, preserve, keep);
  let text;
  if (Array.isArray(value)) {
    text = '[' + Array.from(value, encode).join(',') + ']';
  } else {
    const keys = Object.keys(value).filter((key) => value[key] !== undefined);
    if (!keep) keys.sort();
    text = '{' + keys.map((key) => JSON.stringify(key) + ':' + encode(value[key])).join(',') + '}';
  }
  ancestors.delete(value);
  if (preserve?.has(value) && JSON.stringify(JSON.parse(text)) !== text) throw new TypeError('expected a round-tripping key order');
  return text;
}
/** Returns the UTF-8 byte count of text. */
export const utf8Length = (text) => new TextEncoder().encode(text).byteLength;
/** Returns the lowercase SHA-256 of UTF-8 text. Rejects on a WebCrypto failure. */
export async function sha256Hex(text) {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
