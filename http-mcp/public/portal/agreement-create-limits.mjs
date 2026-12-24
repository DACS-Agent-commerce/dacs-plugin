// The portal admits only Agreement, with a 64 KiB handoff (wallet 96 KiB).
// Six copies of the 24 KiB artifact include three JSON strings. A quote or
// backslash adds a byte per encoded byte in each string. Binding metadata
// also occurs six times, twice as a string. Fill the artifact first, then
// the optional publication label. Shortest nonce, timestamp and unsigned
// fields leave most space for that label. Both fees can be safe whole DEM
// integers. The OS string widths in storage, gas, network, RPC, additional
// and total order are 10, 10, 25, 25, 1 and 26 bytes, with a prefixed signature.
// The SDK signs a reference_block of up to 16 decimal digits.
// Started is 539395 bytes, accepted 539396, and finished 541134. The largest
// growth uses a 16-digit nonce, block height, millisecond time and observation
// time, a full metadata proof and native-read-visible. That second plan grows
// from 227261 to 229015 bytes. Reserve the increase apart from the HTTP limit.

/** Maximum canonical put body across both issued stages, in bytes. */
export const AGREEMENT_CREATE_JOURNAL_MAX_BYTES = 539641;
/** Additional storage for the stage change, portable receipt and observation. */
export const AGREEMENT_CREATE_FINISH_HEADROOM_BYTES = 1754;
/** Canonical put envelope including the handoff token and wallet lane. */
export const AGREEMENT_CREATE_JOURNAL_WRAPPER_BYTES = 245;
/** Maximum encoded result request, in bytes. */
export const AGREEMENT_CREATE_RESULT_MAX_BYTES = 65536;
