// Bounded text for an operator's terminal. Values from saved data or a log are cleaned with displayText.
import { displayText } from '../util/display-text.mjs';

export const OPERATOR_ENTRIES_MAX = 128;
export const OPERATOR_LINES_MAX = 1024;
export const OPERATOR_UNITS_MAX = 65_536;

/** Template tag: cleans every inserted value with displayText. A missing value shows as `null` or `undefined`. */
export const operatorLine = (parts, ...values) => parts.reduce((line, part, i) => line + displayText(String(values[i - 1])) + part);

/** Joins the first elements of `values`, each cleaned, and ends with `…` when any is left out. */
export function operatorListText(values, { maxElements = OPERATOR_ENTRIES_MAX, maxUnits = 8192, separator = ', ' } = {}) {
  const count = Math.min(values.length, maxElements);
  let out = '';
  for (let i = 0; i < count; i++) {
    const next = (i ? separator : '') + displayText(values[i]);
    if (out.length + next.length > maxUnits) return `${out}…`;
    out += next;
  }
  return values.length > count ? `${out}…` : out;
}

/** Yields the lines `render` gives for the first entries of `values`, then a `…` line when any is left out. */
export function* operatorEntries(values, render) {
  const count = Math.min(values.length, OPERATOR_ENTRIES_MAX);
  for (let i = 0; i < count; i++) yield* render(values[i]);
  if (values.length > count) yield '…';
}

/** Returns the lines that `source.next()` gives, each ended by a newline. It stops at either limit with a `…` line. */
export function operatorLinesText(source, { maxLines = OPERATOR_LINES_MAX, maxUnits = OPERATOR_UNITS_MAX } = {}) {
  let out = '';
  for (let lines = 0; ; lines++) {
    const { done, value } = source.next();
    if (done) return out;
    if (lines >= maxLines || out.length + value.length + 1 > maxUnits) return `${out}…\n`;
    out += `${value}\n`;
  }
}
