// Free-text display helper for seller-derived strings at page display boundaries.
// Keeps object leaves visible as JSON data, replaces control, format, bidi,
// line-separator and paragraph-separator code points with spaces, collapses whitespace and trims.
export function sellerTextLine(value) {
  const raw = typeof value === 'string' ? value : JSON.stringify(value);
  return String(raw ?? '').replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').replace(/\s+/gu, ' ').trim();
}
