import { readSync } from 'node:fs';

/** Require exactly one bare link and both line breaks. Never print the input on failure. */
export function linkFromWrite(text) {
  const match = /^\n(http:\/\/127\.0\.0\.1:\d{1,5}\/a\/[A-Za-z0-9_-]{43})\n$/.exec(text);
  if (!match) throw Error('Expected one approval link on its own line');
  return match[1];
}

/** A pseudo-terminal can translate LF to CRLF and split the write across reads. */
export function readApprovalLink(fd) {
  const bytes = Buffer.alloc(128);
  let length = 0;
  while (length < bytes.length) {
    const n = readSync(fd, bytes, length, bytes.length - length);
    if (!n) break;
    length += n;
    const text = bytes.toString('utf8', 0, length).replaceAll('\r\n', '\n');
    if (text.indexOf('\n', 1) !== -1) return linkFromWrite(text);
  }
  throw Error('Incomplete approval link');
}
