/**
 * Receipt signature encoding (unpadded Base64URL) and cold-process synchronous
 * Ed25519 SHA-512 initialization for @noble/ed25519.
 */
import * as ed from '@noble/ed25519';
import { sha512 } from '@noble/hashes/sha512';

ed.etc.sha512Sync = (...m: Uint8Array[]) => sha512(ed.etc.concatBytes(...m));

export function encodeSig6(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64url');
}
