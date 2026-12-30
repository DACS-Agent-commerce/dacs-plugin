// The portal admits only Agreement, with a 64 KiB handoff (wallet 96 KiB).
// Six copies of the 24 KiB artifact include three JSON strings. A quote or
// backslash adds a byte per encoded byte in each string. Binding metadata
// also occurs six times, twice as a string. Fill the artifact first, then
// the optional publication label. Shortest nonce, timestamp and unsigned
// fields leave most space for that label. Both fees can be safe whole DEM
// integers. The OS string widths in storage, gas, network, RPC, additional
// and total order are 10, 10, 25, 25, 1 and 26 bytes, with a prefixed signature.
// The SDK signs a reference_block of up to 16 decimal digits.
// The record names the form of its signature, at most 64 bytes with a 16-digit chain number.
// Started is 539459 bytes, accepted 539460, and finished 541198. The largest
// growth uses a 16-digit nonce, block height, millisecond time and observation
// time, a full metadata proof and native-read-visible. That second plan grows
// from 227325 to 229079 bytes. Reserve the increase apart from the HTTP limit.

/** Maximum canonical put body across both issued stages, in bytes. */
export const AGREEMENT_CREATE_JOURNAL_MAX_BYTES = 539705;
/** Additional storage for the stage change, portable receipt and observation. */
export const AGREEMENT_CREATE_FINISH_HEADROOM_BYTES = 1754;
/** Canonical put envelope including the handoff token and wallet lane. */
export const AGREEMENT_CREATE_JOURNAL_WRAPPER_BYTES = 245;
/** Maximum encoded result request, in bytes. */
export const AGREEMENT_CREATE_RESULT_MAX_BYTES = 65536;

// Largest relay execute body under REQUEST_LIMIT (65,536 bytes), max safe
// fees and reference_block, worst-case quote escaping:
// - 24 KiB escaped Agreement + metadata filling 65,536 B: signed tx 170,518 B,
//   confirmTx 170,579 B, broadcastTx (with confirmation answer, gas fees, 512 B
//   message) 171,390 B.
// - Minimal Agreement + 63,149 B metadata (3x in signed content) filling 65,536 B:
//   signed tx 193,732 B, confirmTx 193,793 B, broadcastTx 194,604 B.
// Add 4,096 B broadcast-envelope headroom plus margin -> 200 KiB (204,800 B).
/** Maximum bytes for a live Agreement CREATE confirmTx or broadcastTx relay RPC body. */
export const AGREEMENT_CREATE_RELAY_RPC_MAX_BYTES = 204800;
/** Upper-bound headroom for the broadcastTx confirmation answer around a signed transaction. */
export const AGREEMENT_CREATE_RELAY_BROADCAST_HEADROOM_BYTES = 4096;
