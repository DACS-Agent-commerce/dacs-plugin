// One line of text from outside the plugin, for a log line, an operator's terminal or a sign-in page.
export const DISPLAY_TEXT_MAX = 200;
const HIDDEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u;

/**
 * Returns `value` as text of at most `limit` UTF-16 units. A control, format, separator or invisible code point is
 * written as `\u{HEX}`, and `…` follows text that was cut. Reading stops at the limit. Markup is unchanged: every
 * caller writes to a JSON string, a terminal or escaped HTML.
 */
export function displayText(value, limit = DISPLAY_TEXT_MAX) {
  const text = String(value ?? '');
  let out = '';
  for (let i = 0; i < text.length;) {
    const point = text.codePointAt(i), char = String.fromCodePoint(point);
    const shown = HIDDEN.test(char) ? `\\u{${point.toString(16).toUpperCase()}}` : char;
    if (out.length + shown.length > limit) return `${out}…`;
    out += shown;
    i += char.length;
  }
  return out;
}
