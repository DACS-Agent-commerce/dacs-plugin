/**
 * Storage CREATE helpers for one DACS Agreement anchor: the program name and address, the SDK's static storage fee,
 * the exact CREATE payload, and the check a signer runs on a payload against values it approved on its own.
 * Everything here is synchronous and local: no clock, network or file.
 *
 * The profile is a public ACL, an empty salt, JSON data stored on chain, and five metadata members: the logical
 * address, the declared content and envelope hashes, the artifact kind "Agreement" and the transport binding.
 */
import { isDeepStrictEqual } from 'node:util';
import { StorageProgram } from '@kynesyslabs/demosdk/storage';

/** A storage program address: `stor-` and 40 lowercase hex digits. */
export const STORAGE_ADDRESS_RE = /^stor-[0-9a-f]{40}$/;
/** The largest JSON data, in UTF-8 bytes, that one DACS storage CREATE may carry. */
export const DACS_STORAGE_MAX_BYTES = 131_072;

const WALLET_ADDRESS_RE = /^0x[0-9a-f]{64}$/;
const HASH_RE = /^[0-9a-f]{64}$/;
// A scheme, then colon-separated segments of URL-unreserved characters. A logical address holds no `%`, so its
// program name (each colon written as %3A) belongs to exactly one logical address.
const LOGICAL_ADDRESS_RE = /^[a-z][a-z0-9]*(?::[A-Za-z0-9._~-]+)+$/;
const PAYLOAD_KEYS = ['operation', 'storageAddress', 'programName', 'encoding', 'data', 'acl', 'salt', 'metadata', 'storageLocation'];
const METADATA_KEYS = ['logicalAddress', 'contentHash', 'envelopeHash', 'artifactKind', 'networkBinding'];
const EXPECTED_KEYS = ['deployer', 'logicalAddress', 'nonce', 'contentHash', 'envelopeHash', 'sizeBytes', 'maxFeeOs', 'networkBinding', 'contentHashOf', 'envelopeHashOf'];

/** Why a storage CREATE was refused. */
export type StorageCreateErrorCode =
  | 'storage_data_too_large'
  | 'storage_data_invalid'
  | 'storage_program_name_mismatch'
  | 'storage_address_mismatch'
  | 'storage_content_hash_mismatch'
  | 'storage_size_mismatch'
  | 'storage_fee_over_max'
  | 'storage_payload_invalid';

/** A refused storage CREATE. The message is the code alone; `member` names the refused member, never its value. */
export class StorageCreateError extends Error {
  constructor(readonly code: StorageCreateErrorCode, readonly member?: string, cause?: unknown) {
    super(code, cause === undefined ? undefined : { cause });
    this.name = 'StorageCreateError';
  }
}

/** The metadata of an Agreement CREATE. */
export type StorageCreateMetadata = {
  logicalAddress: string;
  contentHash: string;
  envelopeHash: string;
  artifactKind: 'Agreement';
  networkBinding: object;
};

/** The exact storage CREATE for one Agreement. */
export type StorageCreatePayload = {
  operation: 'CREATE_STORAGE_PROGRAM';
  storageAddress: string;
  programName: string;
  encoding: 'json';
  data: Record<string, unknown>;
  acl: { mode: 'public' };
  salt: '';
  metadata: StorageCreateMetadata;
  storageLocation: 'onchain';
};

/** What the builder needs: the deployer, logical address, nonce, data, its declared hashes and the transport binding. */
export type StorageCreateInput = {
  deployer: string;
  logicalAddress: string;
  nonce: number;
  data: object;
  contentHash: string;
  envelopeHash: string;
  networkBinding: object;
};

/** Values the signer approved on its own (never read from the payload) and the functions that recompute both hashes. */
export type StorageCreateExpected = {
  deployer: string;
  logicalAddress: string;
  nonce: number;
  contentHash: string;
  envelopeHash: string;
  sizeBytes: number;
  maxFeeOs: bigint;
  networkBinding: object;
  contentHashOf: (data: object) => string;
  envelopeHashOf: (data: object) => string;
};

type Fields = Record<string, unknown>;
const isPlainObject = (v: unknown): v is Fields => typeof v === 'object' && v !== null && !Array.isArray(v);
const hasExactKeys = (v: Fields, keys: readonly string[]) => Reflect.ownKeys(v).length === keys.length && keys.every((k) => Object.hasOwn(v, k));

function refuse(code: StorageCreateErrorCode, member: string, cause?: unknown): never {
  throw new StorageCreateError(code, member, cause);
}

function checkDeployer(deployer: unknown): asserts deployer is string {
  if (typeof deployer !== 'string' || !WALLET_ADDRESS_RE.test(deployer)) refuse('storage_payload_invalid', 'deployer');
}

function checkNonce(nonce: unknown): asserts nonce is number {
  if (typeof nonce !== 'number' || !Number.isSafeInteger(nonce) || nonce < 1) refuse('storage_payload_invalid', 'nonce');
}

function checkLogicalAddress(logicalAddress: unknown): asserts logicalAddress is string {
  if (typeof logicalAddress !== 'string' || !LOGICAL_ADDRESS_RE.test(logicalAddress)) refuse('storage_payload_invalid', 'logicalAddress');
}

function checkObject(value: unknown, member: string): asserts value is Fields {
  if (!isPlainObject(value)) refuse('storage_payload_invalid', member);
}

/** UTF-8 bytes of `data` as JSON by the SDK's measure; refuses unsizable, over-bound and too-deep data. */
function sizeOf(data: Fields): number {
  let size: number;
  try {
    size = StorageProgram.getDataSize(data, 'json');
  } catch (e) {
    refuse('storage_data_invalid', 'data', e);
  }
  if (size > DACS_STORAGE_MAX_BYTES) refuse('storage_data_too_large', 'data');
  let shallowEnough: boolean;
  try {
    shallowEnough = StorageProgram.validateNestingDepth(data);
  } catch (e) {
    refuse('storage_data_invalid', 'data', e);
  }
  if (!shallowEnough) refuse('storage_data_invalid', 'data');
  return size;
}

/** The storage program name for a logical address: every `:` becomes `%3A`; nothing else changes. */
export function storageProgramName(logicalAddress: string): string {
  return logicalAddress.replaceAll(':', '%3A');
}

/**
 * The SDK's static storage fee, in OS, for JSON `data`: 1 DEM for each started 10,240 bytes.
 * @throws StorageCreateError for non-object, unsizable, too-deep or over-bound data.
 */
export function storageFeeOs(data: object): bigint {
  checkObject(data, 'data');
  sizeOf(data);
  return StorageProgram.calculateStorageFee(data, 'json');
}

/**
 * The SDK storage address for a deployer, program name and nonce, with an empty salt.
 * @throws StorageCreateError for a deployer, nonce or program name of the wrong form.
 */
export function deriveStorageAddress(deployer: string, programName: string, nonce: number): string {
  checkDeployer(deployer);
  checkNonce(nonce);
  if (typeof programName !== 'string' || programName === '') refuse('storage_payload_invalid', 'programName');
  const address = StorageProgram.deriveStorageAddress(deployer, programName, nonce, '');
  if (!STORAGE_ADDRESS_RE.test(address)) refuse('storage_address_mismatch', 'storageAddress');
  return address;
}

/** Exact profile (keys, ACL, salt, metadata), then the program name and the address derived from approved values. */
function checkCreateProfile(payload: unknown, approved: Pick<StorageCreateExpected, 'deployer' | 'logicalAddress' | 'nonce' | 'networkBinding'>): asserts payload is StorageCreatePayload {
  if (!isPlainObject(payload) || !hasExactKeys(payload, PAYLOAD_KEYS)) refuse('storage_payload_invalid', 'payload');
  const { acl, metadata } = payload;
  if (payload.operation !== 'CREATE_STORAGE_PROGRAM') refuse('storage_payload_invalid', 'operation');
  if (payload.encoding !== 'json') refuse('storage_payload_invalid', 'encoding');
  if (!isPlainObject(payload.data)) refuse('storage_payload_invalid', 'data');
  if (!isPlainObject(acl) || !hasExactKeys(acl, ['mode']) || acl.mode !== 'public') refuse('storage_payload_invalid', 'acl');
  if (payload.salt !== '') refuse('storage_payload_invalid', 'salt');
  if (payload.storageLocation !== 'onchain') refuse('storage_payload_invalid', 'storageLocation');
  if (!isPlainObject(metadata) || !hasExactKeys(metadata, METADATA_KEYS)) refuse('storage_payload_invalid', 'metadata');
  if (metadata.artifactKind !== 'Agreement') refuse('storage_payload_invalid', 'metadata.artifactKind');
  if (metadata.logicalAddress !== approved.logicalAddress) refuse('storage_payload_invalid', 'metadata.logicalAddress');
  if (!isDeepStrictEqual(metadata.networkBinding, approved.networkBinding)) refuse('storage_payload_invalid', 'metadata.networkBinding');
  const programName = storageProgramName(approved.logicalAddress);
  if (payload.programName !== programName) refuse('storage_program_name_mismatch', 'programName');
  const address = payload.storageAddress;
  if (typeof address !== 'string' || !STORAGE_ADDRESS_RE.test(address) || address !== StorageProgram.deriveStorageAddress(approved.deployer, programName, approved.nonce, '')) {
    refuse('storage_address_mismatch', 'storageAddress');
  }
}

/**
 * The storage CREATE for one Agreement, built by the SDK with a public ACL, an empty salt and the five metadata members.
 * @throws StorageCreateError before the SDK builds anything when an input member has the wrong form or the data is
 * unsizable, too deep or over 131,072 bytes.
 */
export function buildStorageProgramCreatePayload(input: StorageCreateInput): StorageCreatePayload {
  checkObject(input, 'input');
  const { deployer, logicalAddress, nonce, data, contentHash, envelopeHash, networkBinding } = input;
  checkDeployer(deployer);
  checkNonce(nonce);
  checkLogicalAddress(logicalAddress);
  checkObject(networkBinding, 'networkBinding');
  for (const [member, hash] of [['contentHash', contentHash], ['envelopeHash', envelopeHash]] as const) {
    if (typeof hash !== 'string' || !HASH_RE.test(hash)) refuse('storage_content_hash_mismatch', member);
  }
  checkObject(data, 'data');
  sizeOf(data);
  const metadata: StorageCreateMetadata = { logicalAddress, contentHash, envelopeHash, artifactKind: 'Agreement', networkBinding };
  const programName = storageProgramName(logicalAddress);
  const { acl, ...created } = StorageProgram.createStorageProgram(deployer, programName, data, 'json', { mode: 'public' }, { nonce, salt: '', metadata, storageLocation: 'onchain' });
  // the SDK fills the ACL members it was not given with undefined; the profile has only the mode
  const payload = { ...created, acl: { mode: acl?.mode } };
  checkCreateProfile(payload, { deployer, logicalAddress, nonce, networkBinding });
  return payload;
}

function checkExpected(expected: unknown): asserts expected is StorageCreateExpected {
  checkObject(expected, 'expected');
  const missing = EXPECTED_KEYS.find((member) => !Object.hasOwn(expected, member));
  if (missing !== undefined) refuse('storage_payload_invalid', missing);
  checkDeployer(expected.deployer);
  checkNonce(expected.nonce);
  checkLogicalAddress(expected.logicalAddress);
  checkObject(expected.networkBinding, 'networkBinding');
  for (const member of ['contentHashOf', 'envelopeHashOf']) {
    if (typeof expected[member] !== 'function') refuse('storage_payload_invalid', member);
  }
}

/** Declared and recomputed content and envelope hashes must each equal the approved hash. */
function checkHashes(payload: StorageCreatePayload, expected: StorageCreateExpected): void {
  const { metadata, data } = payload;
  for (const [member, declared, approved, hashOf] of [
    ['contentHash', metadata.contentHash, expected.contentHash, expected.contentHashOf],
    ['envelopeHash', metadata.envelopeHash, expected.envelopeHash, expected.envelopeHashOf],
  ] as const) {
    if (typeof declared !== 'string' || !HASH_RE.test(declared) || declared !== approved) refuse('storage_content_hash_mismatch', `metadata.${member}`);
    let actual: string;
    try {
      actual = hashOf(data);
    } catch (e) {
      refuse('storage_content_hash_mismatch', member, e);
    }
    if (actual !== approved) refuse('storage_content_hash_mismatch', member);
  }
}

/**
 * Check a storage CREATE against values the signer approved on its own, never against values read from the payload.
 * Rules run in this order: exact profile, program name, address, hashes, size, fee. The payload is not changed.
 * @throws StorageCreateError with the first rule's code.
 */
export function assertStorageCreatePayload(payload: StorageCreatePayload, expected: StorageCreateExpected): void {
  checkExpected(expected);
  checkCreateProfile(payload, expected);
  checkHashes(payload, expected);
  if (sizeOf(payload.data) !== expected.sizeBytes) refuse('storage_size_mismatch', 'sizeBytes');
  const { maxFeeOs } = expected;
  if (typeof maxFeeOs !== 'bigint' || maxFeeOs < 0n) refuse('storage_fee_over_max', 'maxFeeOs');
  if (StorageProgram.calculateStorageFee(payload.data, 'json') > maxFeeOs) refuse('storage_fee_over_max', 'maxFeeOs');
}
