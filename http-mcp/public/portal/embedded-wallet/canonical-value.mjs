/** Returns sorted JSON without normalizing strings. Throws TypeError for non-JSON values or cycles. */
export function canonicalValue(value) { return encodeValue(value, new Set()); }
function encodeValue(value, ancestors) {
  if (value === null || ['string', 'boolean'].includes(typeof value) || Number.isFinite(value)) return JSON.stringify(value);
  if (typeof value !== 'object' || ancestors.has(value)) throw new TypeError('expected an acyclic JSON value');
  ancestors.add(value);
  const encode = (item) => encodeValue(item, ancestors);
  const text = Array.isArray(value) ? '[' + Array.from(value, encode).join(',') + ']'
    : '{' + Object.keys(value).sort().filter((key) => value[key] !== undefined)
      .map((key) => JSON.stringify(key) + ':' + encode(value[key])).join(',') + '}';
  ancestors.delete(value);
  return text;
}
/** Returns the UTF-8 byte count of text. */
export const utf8Length = (text) => new TextEncoder().encode(text).byteLength;
/** Returns the lowercase SHA-256 of UTF-8 text. Rejects on a WebCrypto failure. */
export async function sha256Hex(text) {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
