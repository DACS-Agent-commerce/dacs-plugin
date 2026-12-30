/**
 * The storage CREATE helper for one Agreement anchor: the program name and address, the SDK's static fee, the exact
 * CREATE payload, and the check a signer runs against values it approved on its own. Local only: no network.
 * Test hashes: the content hash leaves out top-level signatures, the envelope hash covers the whole data.
 */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { StorageProgram } from '@kynesyslabs/demosdk/storage';
import {
  DACS_STORAGE_MAX_BYTES,
  STORAGE_ADDRESS_RE,
  StorageCreateError,
  assertStorageCreatePayload,
  buildStorageProgramCreatePayload,
  deriveStorageAddress,
  storageFeeOs,
  storageProgramName,
  type StorageCreateExpected,
  type StorageCreatePayload,
} from '../../src/storage_tx.js';
import { canonicalBytes, sha256Hex } from '../../src/canonical.js';

const DEM = 1_000_000_000n;
const DEPLOYER = '0x' + 'a1'.repeat(32);
const LOGICAL = 'dacs3:agreement:job-1';
const NONCE = 3;
const BINDING = { network: 'testnet', chainIdentity: 'c1'.repeat(32) };
const AGREEMENT = { kind: 'Agreement', job: 'job-1', priceOs: '5000000000', signature: 'aa'.repeat(64) };

const contentHashOf = (data: object) => {
  const copy: Record<string, unknown> = Object.create(null);
  for (const [k, v] of Object.entries(data)) if (k !== 'signature' && k !== 'signatures') copy[k] = v;
  return sha256Hex(canonicalBytes(copy));
};
const envelopeHashOf = (data: object) => sha256Hex(canonicalBytes(data));
const jsonBytes = (data: object) => Buffer.byteLength(JSON.stringify(data));

function inputFor(data: object = AGREEMENT) {
  return { deployer: DEPLOYER, logicalAddress: LOGICAL, nonce: NONCE, data, contentHash: contentHashOf(data), envelopeHash: envelopeHashOf(data), networkBinding: { ...BINDING } };
}

function expectedFor(data: object = AGREEMENT, over: Partial<StorageCreateExpected> = {}): StorageCreateExpected {
  return {
    deployer: DEPLOYER, logicalAddress: LOGICAL, nonce: NONCE, contentHash: contentHashOf(data), envelopeHash: envelopeHashOf(data),
    sizeBytes: jsonBytes(data), maxFeeOs: DEM, networkBinding: { ...BINDING }, contentHashOf, envelopeHashOf, ...over,
  };
}

/** JSON data of exactly `bytes` UTF-8 bytes, written with two-byte characters where it can be. */
function dataOfBytes(bytes: number): object {
  const room = bytes - jsonBytes({ p: '' });
  return { p: 'é'.repeat(Math.floor(room / 2)) + 'x'.repeat(room % 2) };
}

function refuses(run: () => unknown, code: string, member?: string) {
  assert.throws(run, (e: unknown) => {
    assert.ok(e instanceof StorageCreateError, `expected a StorageCreateError, got ${String(e)}`);
    assert.equal(e.code, code);
    assert.equal(e.message, code, 'the message is the code alone, never a value');
    if (member !== undefined) assert.equal(e.member, member);
    return true;
  });
}

const spyCreate = (t: TestContext) => t.mock.method(StorageProgram, 'createStorageProgram');

test('the program name replaces every colon with %3A and nothing else', () => {
  assert.equal(storageProgramName('dacs3:agreement:job-1'), 'dacs3%3Aagreement%3Ajob-1');
  assert.equal(storageProgramName('a%b c'), 'a%b c');
});

test('the storage address is the SDK derivation with an empty salt', () => {
  const name = storageProgramName(LOGICAL);
  const address = deriveStorageAddress(DEPLOYER, name, NONCE);
  assert.match(address, STORAGE_ADDRESS_RE);
  assert.equal(address, StorageProgram.deriveStorageAddress(DEPLOYER, name, NONCE, ''));
  assert.equal(address, `stor-${createHash('sha256').update(`${DEPLOYER}:${name}:${NONCE}:`).digest('hex').slice(0, 40)}`);
  assert.notEqual(address, deriveStorageAddress(DEPLOYER, name, NONCE + 1));
});

test('the storage fee is 1 DEM per started 10,240 bytes: 10,240 and 10,241 bytes', () => {
  assert.equal(storageFeeOs(dataOfBytes(10_240)), DEM);
  assert.equal(storageFeeOs(dataOfBytes(10_241)), 2n * DEM);
  assert.equal(storageFeeOs({}), DEM);
});

test('data of 131,072 UTF-8 bytes passes and 131,073 is refused before CREATE', (t) => {
  const create = spyCreate(t);
  const atBound = dataOfBytes(DACS_STORAGE_MAX_BYTES);
  assert.equal(jsonBytes(atBound), 131_072);
  assert.equal(storageFeeOs(atBound), 13n * DEM);
  buildStorageProgramCreatePayload(inputFor(atBound));
  assert.equal(create.mock.callCount(), 1);
  const over = dataOfBytes(DACS_STORAGE_MAX_BYTES + 1);
  refuses(() => storageFeeOs(over), 'storage_data_too_large');
  refuses(() => buildStorageProgramCreatePayload(inputFor(over)), 'storage_data_too_large');
  assert.equal(create.mock.callCount(), 1, 'no CREATE for over-bound data');
});

test('the builder returns the exact public, empty-salt Agreement CREATE profile', () => {
  const payload = buildStorageProgramCreatePayload(inputFor());
  const programName = 'dacs3%3Aagreement%3Ajob-1';
  assert.deepEqual(payload, {
    operation: 'CREATE_STORAGE_PROGRAM',
    storageAddress: StorageProgram.deriveStorageAddress(DEPLOYER, programName, NONCE, ''),
    programName,
    encoding: 'json',
    data: AGREEMENT,
    acl: { mode: 'public' },
    salt: '',
    metadata: { logicalAddress: LOGICAL, contentHash: contentHashOf(AGREEMENT), envelopeHash: envelopeHashOf(AGREEMENT), artifactKind: 'Agreement', networkBinding: BINDING },
    storageLocation: 'onchain',
  });
  assert.deepEqual(Object.keys(payload.acl), ['mode'], 'no undefined ACL members');
});

test('an unchanged payload passes the check against independently approved values', () => {
  assert.equal(assertStorageCreatePayload(buildStorageProgramCreatePayload(inputFor()), expectedFor()), undefined);
});

type Change = (p: any, e: StorageCreateExpected) => void;
for (const [name, change, code] of [
  ['program name dacs1-x', (p) => { p.programName = 'dacs1-x'; }, 'storage_program_name_mismatch'],
  ['an empty program name', (p) => { p.programName = ''; }, 'storage_program_name_mismatch'],
  ['the raw logical address as program name', (p) => { p.programName = LOGICAL; }, 'storage_program_name_mismatch'],
  ['another storage address', (p) => { p.storageAddress = deriveStorageAddress(DEPLOYER, p.programName, NONCE + 1); }, 'storage_address_mismatch'],
  ['a storage address of the wrong form', (p) => { p.storageAddress = p.storageAddress.toUpperCase(); }, 'storage_address_mismatch'],
  ['another approved deployer', (_p, e) => { e.deployer = '0x' + 'b2'.repeat(32); }, 'storage_address_mismatch'],
  ['another approved nonce', (_p, e) => { e.nonce = NONCE + 1; }, 'storage_address_mismatch'],
  ['metadata.contentHash', (p) => { p.metadata.contentHash = 'cd'.repeat(32); }, 'storage_content_hash_mismatch'],
  ['metadata.envelopeHash', (p) => { p.metadata.envelopeHash = 'cd'.repeat(32); }, 'storage_content_hash_mismatch'],
  ['an upper-case declared hash', (p, e) => { p.metadata.contentHash = p.metadata.contentHash.toUpperCase(); e.contentHash = p.metadata.contentHash; }, 'storage_content_hash_mismatch'],
  ['the approved content hash', (_p, e) => { e.contentHash = 'cd'.repeat(32); }, 'storage_content_hash_mismatch'],
  ['metadata.logicalAddress', (p) => { p.metadata.logicalAddress = 'dacs3:agreement:other-job'; }, 'storage_payload_invalid'],
  ['metadata.artifactKind', (p) => { p.metadata.artifactKind = 'Deliverable'; }, 'storage_payload_invalid'],
  ['metadata.networkBinding', (p) => { p.metadata.networkBinding = { ...BINDING, network: 'mainnet' }; }, 'storage_payload_invalid'],
  ['the approved size', (_p, e) => { e.sizeBytes += 1; }, 'storage_size_mismatch'],
  ['a private ACL', (p) => { p.acl = { mode: 'private' }; }, 'storage_payload_invalid'],
  ['an ACL with an allow list', (p) => { p.acl = { mode: 'public', allowed: [DEPLOYER] }; }, 'storage_payload_invalid'],
  ['a salt', (p) => { p.salt = 'x'; }, 'storage_payload_invalid'],
  ['binary encoding', (p) => { p.encoding = 'binary'; }, 'storage_payload_invalid'],
  ['another operation', (p) => { p.operation = 'WRITE_STORAGE'; }, 'storage_payload_invalid'],
  ['offchain storage', (p) => { p.storageLocation = 'offchain'; }, 'storage_payload_invalid'],
  ['a missing salt', (p) => { delete p.salt; }, 'storage_payload_invalid'],
] as const satisfies ReadonlyArray<readonly [string, Change, string]>) {
  test(`the check refuses a payload with ${name} changed as ${code}`, () => {
    const payload = structuredClone(buildStorageProgramCreatePayload(inputFor()));
    const expected = expectedFor();
    change(payload, expected);
    refuses(() => assertStorageCreatePayload(payload, expected), code);
  });
}

test('a same-size change to the data with the old declared hashes is refused as a content hash mismatch', () => {
  const payload = buildStorageProgramCreatePayload(inputFor());
  const changed = { ...payload, data: { ...AGREEMENT, priceOs: '9000000000' } };
  assert.equal(jsonBytes(changed.data), jsonBytes(AGREEMENT));
  refuses(() => assertStorageCreatePayload(changed, expectedFor()), 'storage_content_hash_mismatch');
});

test('a declared content hash that the data does not have is refused even when it equals the approved hash', () => {
  const declared = 'cd'.repeat(32);
  const payload = buildStorageProgramCreatePayload({ ...inputFor(), contentHash: declared });
  refuses(() => assertStorageCreatePayload(payload, expectedFor(AGREEMENT, { contentHash: declared })), 'storage_content_hash_mismatch', 'contentHash');
});

for (const member of ['signature', 'signatures'] as const) {
  test(`a same-size change to the top-level ${member} with the old hashes is refused by the envelope hash`, () => {
    const signed = { ...AGREEMENT, [member]: 'aa'.repeat(64) };
    const payload = buildStorageProgramCreatePayload(inputFor(signed));
    const resigned = { ...signed, [member]: 'bb'.repeat(64) };
    assert.equal(contentHashOf(resigned), contentHashOf(signed), 'the content hash leaves signatures out');
    refuses(() => assertStorageCreatePayload({ ...payload, data: resigned }, expectedFor(signed)), 'storage_content_hash_mismatch');
  });
}

test('the fee check passes at the approved maximum and refuses one OS less', () => {
  const payload = buildStorageProgramCreatePayload(inputFor());
  assertStorageCreatePayload(payload, expectedFor(AGREEMENT, { maxFeeOs: DEM }));
  refuses(() => assertStorageCreatePayload(payload, expectedFor(AGREEMENT, { maxFeeOs: DEM - 1n })), 'storage_fee_over_max');
});

test('a negative or non-bigint fee maximum is refused as storage_fee_over_max', () => {
  const payload = buildStorageProgramCreatePayload(inputFor());
  refuses(() => assertStorageCreatePayload(payload, expectedFor(AGREEMENT, { maxFeeOs: -1n })), 'storage_fee_over_max');
  refuses(() => assertStorageCreatePayload(payload, expectedFor(AGREEMENT, { maxFeeOs: 1e12 as unknown as bigint })), 'storage_fee_over_max');
});

test('a nonce that is not a positive safe integer is refused before CREATE', (t) => {
  const create = spyCreate(t);
  for (const nonce of [0, -1, 1.5, 2 ** 53]) {
    refuses(() => buildStorageProgramCreatePayload({ ...inputFor(), nonce }), 'storage_payload_invalid', 'nonce');
    refuses(() => deriveStorageAddress(DEPLOYER, storageProgramName(LOGICAL), nonce), 'storage_payload_invalid', 'nonce');
  }
  assert.equal(create.mock.callCount(), 0);
});

test('a deployer that is not a lowercase 0x wallet address is refused before CREATE', (t) => {
  const create = spyCreate(t);
  for (const deployer of [DEPLOYER.toUpperCase().replace('0X', '0x'), DEPLOYER.slice(2), DEPLOYER.slice(0, -1)]) {
    refuses(() => buildStorageProgramCreatePayload({ ...inputFor(), deployer }), 'storage_payload_invalid', 'deployer');
    refuses(() => deriveStorageAddress(deployer, storageProgramName(LOGICAL), NONCE), 'storage_payload_invalid', 'deployer');
  }
  assert.equal(create.mock.callCount(), 0);
});

test('one extra top-level member or one extra metadata member is refused as storage_payload_invalid', () => {
  const payload = buildStorageProgramCreatePayload(inputFor());
  refuses(() => assertStorageCreatePayload({ ...payload, extra: 1 } as StorageCreatePayload, expectedFor()), 'storage_payload_invalid', 'payload');
  const metadata = { ...payload.metadata, extra: 1 };
  refuses(() => assertStorageCreatePayload({ ...payload, metadata }, expectedFor()), 'storage_payload_invalid', 'metadata');
});

test('unserializable, circular and too-deep data are refused as storage_data_invalid before CREATE', (t) => {
  const create = spyCreate(t);
  const circular: Record<string, unknown> = { a: 1 };
  circular.self = circular;
  let deep: Record<string, unknown> = {};
  for (let level = 1; level < 65; level++) deep = { d: deep };
  for (const [data, thrown] of [[{ n: 1n }, true], [circular, true], [deep, false]] as const) {
    for (const run of [() => storageFeeOs(data), () => buildStorageProgramCreatePayload({ ...inputFor(), data })]) {
      assert.throws(run, (e: unknown) => {
        assert.ok(e instanceof StorageCreateError);
        assert.equal(e.code, 'storage_data_invalid');
        assert.equal(e.cause instanceof Error, thrown, 'an SDK sizing error is kept as the cause');
        return true;
      });
    }
  }
  assert.equal(create.mock.callCount(), 0);
});

test('64 levels of nesting pass the depth check', () => {
  let deep: Record<string, unknown> = {};
  for (let level = 1; level < 64; level++) deep = { d: deep };
  assert.equal(storageFeeOs(deep), DEM);
});

test('non-object data is refused as storage_payload_invalid before CREATE', (t) => {
  const create = spyCreate(t);
  for (const data of ['text', null, [1, 2]]) {
    refuses(() => buildStorageProgramCreatePayload({ ...inputFor(), data: data as object }), 'storage_payload_invalid', 'data');
    refuses(() => storageFeeOs(data as object), 'storage_payload_invalid', 'data');
  }
  assert.equal(create.mock.callCount(), 0);
});

for (const [name, logicalAddress] of [['a missing', undefined], ['a non-string', 7], ['a non-canonical', 'dacs3:agreement:job%3A1']] as const) {
  test(`${name} logical address is refused before CREATE and before any comparison`, (t) => {
    const create = spyCreate(t);
    refuses(() => buildStorageProgramCreatePayload({ ...inputFor(), logicalAddress: logicalAddress as unknown as string }), 'storage_payload_invalid', 'logicalAddress');
    assert.equal(create.mock.callCount(), 0);
    const payload = buildStorageProgramCreatePayload(inputFor());
    refuses(() => assertStorageCreatePayload(payload, expectedFor(AGREEMENT, { logicalAddress: logicalAddress as unknown as string })), 'storage_payload_invalid', 'logicalAddress');
  });
}

test('a missing or non-object network binding is refused', (t) => {
  const create = spyCreate(t);
  const payload = buildStorageProgramCreatePayload(inputFor());
  for (const networkBinding of [undefined, 'testnet']) {
    refuses(() => buildStorageProgramCreatePayload({ ...inputFor(), networkBinding: networkBinding as unknown as object }), 'storage_payload_invalid', 'networkBinding');
    refuses(() => assertStorageCreatePayload(payload, expectedFor(AGREEMENT, { networkBinding: networkBinding as unknown as object })), 'storage_payload_invalid', 'networkBinding');
  }
  assert.equal(create.mock.callCount(), 1, 'only the control payload was built');
});

test('an expected value missing any one member is refused before any comparison', () => {
  const payload = buildStorageProgramCreatePayload(inputFor());
  let hashed = 0;
  const counting = { contentHashOf: (d: object) => (hashed++, contentHashOf(d)), envelopeHashOf: (d: object) => (hashed++, envelopeHashOf(d)) };
  for (const member of Object.keys(expectedFor())) {
    const expected: Partial<StorageCreateExpected> = expectedFor(AGREEMENT, counting);
    delete expected[member as keyof StorageCreateExpected];
    refuses(() => assertStorageCreatePayload(payload, expected as StorageCreateExpected), 'storage_payload_invalid', member);
  }
  assert.equal(hashed, 0, 'no hash was computed');
  refuses(() => assertStorageCreatePayload(payload, undefined as unknown as StorageCreateExpected), 'storage_payload_invalid', 'expected');
});

test('hash functions that are not functions are refused', () => {
  const payload = buildStorageProgramCreatePayload(inputFor());
  for (const member of ['contentHashOf', 'envelopeHashOf'] as const) {
    refuses(() => assertStorageCreatePayload(payload, expectedFor(AGREEMENT, { [member]: contentHashOf(AGREEMENT) as never })), 'storage_payload_invalid', member);
  }
});

test('the check leaves the payload unchanged', () => {
  const payload = buildStorageProgramCreatePayload(inputFor());
  const before = structuredClone(payload);
  assertStorageCreatePayload(payload, expectedFor());
  refuses(() => assertStorageCreatePayload(payload, expectedFor(AGREEMENT, { maxFeeOs: 0n })), 'storage_fee_over_max');
  assert.deepEqual(payload, before);
});

test('the storage helper makes no fetch call while it builds and checks a payload', (t) => {
  const fetched = t.mock.method(globalThis, 'fetch', async () => { throw new Error('no network here'); });
  storageFeeOs(AGREEMENT);
  assertStorageCreatePayload(buildStorageProgramCreatePayload(inputFor()), expectedFor());
  assert.equal(fetched.mock.callCount(), 0);
});
