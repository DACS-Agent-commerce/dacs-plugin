import { TP1_IDENTITY_RECORD } from './tp1-identity-record.mjs';
export { TP1_IDENTITY_RECORD };

/** Wire profile identifier for testnet purchases. */
export const TP1_PROFILE_ID = 'dacs-testnet-tp1';
/** Supported wire revision. */
export const TP1_PROFILE_REVISION = 'TP-1';
/** Standard revision on which the profile is based. */
export const TP1_BASE_REVISION = 'd45c0a292006b2fd2e40d2dbe0cd7ed518ad0f20';
/** Complete wire profile field set. */
export const TP1_WIRE_PROFILE_KEYS = Object.freeze(['id', 'revision', 'base', 'chainIdentity', 'pinVersion']);
const { chainIdentity, pinVersion } = TP1_IDENTITY_RECORD;
const profile = Object.freeze({ id: TP1_PROFILE_ID, revision: TP1_PROFILE_REVISION, base: TP1_BASE_REVISION, chainIdentity, pinVersion });

/** Return the immutable wire profile bound to the approved testnet record. */
export function tp1WireProfile() { return profile; }

/** Check all fields of a wire profile against the approved record. */
export function sameWireProfile(candidate) {
  return candidate !== null && typeof candidate === 'object' && Object.getPrototypeOf(candidate) === Object.prototype
    && Object.keys(candidate).length === TP1_WIRE_PROFILE_KEYS.length
    && TP1_WIRE_PROFILE_KEYS.every(key => Object.hasOwn(candidate, key) && candidate[key] === profile[key]);
}

/** Return whether the job identifier has canonical wire syntax. */
export function isCanonicalJobId(candidate) {
  return typeof candidate === 'string' && /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/.test(candidate);
}
