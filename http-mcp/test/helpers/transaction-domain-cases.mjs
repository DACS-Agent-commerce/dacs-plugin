import test from 'node:test';
import assert from 'node:assert/strict';

const osDenomination = { activated: false };
const active = (chainId) => ({ chainId, forks: { osDenomination, signatureDomain: { activated: true } } });
const missing = (chainId) => ({ chainId, forks: { osDenomination } });
const noForks = (chainId) => ({ chainId });
export function transactionDomainCases(label, makeCheck) {
  // The provider returns one refusal code; the two verifier APIs expose availability.
  const unavailable = label === 'browser provider' ? 'invalid' : 'unavailable';
  test(`${label}: unseen chain with missing member verifies only the bare hash`, async (t) => {
    const check = await makeCheck(t);
    assert.equal(await check(missing(1), 'bare'), 'valid');
    assert.equal(await check(missing(1), 'domain'), 'invalid');
  });
  for (const [name, answer] of [['missing', missing(1)], ['false', { chainId: 1, forks: { osDenomination, signatureDomain: { activated: false } } }]]) {
    test(`${label}: active chain 1 then ${name} refuses`, async (t) => {
      const check = await makeCheck(t);
      assert.equal(await check(missing(1), 'bare'), 'valid');
      assert.equal(await check(active(1), 'domain'), 'valid');
      assert.equal(await check(answer, 'bare'), unavailable);
      assert.equal(await check(answer, 'domain'), unavailable);
    });
  }
  test(`${label}: unseen chain with no forks member refuses both forms`, async (t) => {
    const check = await makeCheck(t);
    assert.equal(await check(noForks(1), 'bare'), unavailable);
    assert.equal(await check(noForks(1), 'domain'), unavailable);
  });
  test(`${label}: active chain 1 then no forks member refuses`, async (t) => {
    const check = await makeCheck(t);
    assert.equal(await check(active(1), 'domain'), 'valid');
    assert.equal(await check(noForks(1), 'bare'), unavailable);
    assert.equal(await check(noForks(1), 'domain'), unavailable);
  });
  for (const [name, forks] of [['true', true], ['an array', []]]) {
    test(`${label}: forks that is ${name} refuses both forms`, async (t) => {
      const check = await makeCheck(t);
      for (const form of ['bare', 'domain']) assert.equal(await check({ chainId: 1, forks }, form), unavailable);
    });
  }
  test(`${label}: active chain 1 does not restrict missing member on chain 2`, async (t) => {
    const check = await makeCheck(t);
    assert.equal(await check(active(1), 'domain'), 'valid');
    assert.equal(await check(missing(2), 'bare'), 'valid');
  });
  for (const [name, signatureDomain] of [['string activated', { activated: 'true' }], ['boolean member', true]]) {
    test(`${label}: ${name} refuses both forms`, async (t) => {
      const check = await makeCheck(t);
      for (const form of ['bare', 'domain']) assert.equal(await check({ chainId: 1, forks: { osDenomination, signatureDomain } }, form), unavailable);
    });
  }
  test(`${label}: guard retains 16 chain ids, refuses a seventeenth and drops none`, async (t) => {
    const check = await makeCheck(t);
    for (let id = 1; id <= 16; id++) assert.equal(await check(active(id), 'domain'), 'valid');
    assert.equal(await check(active(1), 'domain'), 'valid', 'seeing an id again stays valid');
    assert.equal(await check(active(17), 'domain'), unavailable, 'seventeenth id is refused');
    for (let id = 1; id <= 16; id++) assert.equal(await check(missing(id), 'bare'), unavailable, `chain ${id} was retained`);
  });
  test(`${label}: with 16 retained chain ids an unseen one gets neither form, also when its fork is not active`, async (t) => {
    const check = await makeCheck(t);
    const inactive = (chainId) => ({ chainId, forks: { osDenomination, signatureDomain: { activated: false } } });
    for (let id = 1; id <= 15; id++) assert.equal(await check(active(id), 'domain'), 'valid');
    assert.equal(await check(inactive(17), 'bare'), 'valid', 'the guard still has room');
    assert.equal(await check(active(16), 'domain'), 'valid');
    for (const answer of [inactive(17), missing(17), missing(undefined)]) {
      for (const form of ['bare', 'domain']) assert.equal(await check(answer, form), unavailable, `${JSON.stringify(answer)} ${form}`);
    }
    assert.equal(await check(active(16), 'domain'), 'valid', 'a retained id stays valid');
  });
  test(`${label}: public testnet answer selects the bare hash`, async (t) => {
    // Use the signatureDomain fields from the public testnet answer on 2026-11-11.
    const answer = { chainId: 1, forks: { osDenomination, signatureDomain: { activationHeight: null, activated: false, currentHeight: 76177 } } };
    const check = await makeCheck(t);
    assert.equal(await check(answer, 'bare'), 'valid');
    assert.equal(await check(answer, 'domain'), 'invalid');
  });
  test(`${label}: a separate instance starts with an empty guard`, async (t) => {
    assert.equal(await (await makeCheck(t))(active(1), 'domain'), 'valid');
    assert.equal(await (await makeCheck(t))(missing(1), 'bare'), 'valid');
  });
}
