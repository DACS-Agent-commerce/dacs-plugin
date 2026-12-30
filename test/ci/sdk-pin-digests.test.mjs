import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { REPO_ROOT } from '../lib/gate-fixtures.mjs';

const PLUGIN_LOCKS = ['http-mcp/package-lock.json', 'stdio-mcp/package-lock.json', 'stdio-mcp/buyer/package-lock.json'];
const WALLET_LOCK = 'http-mcp/wallet-build/package-lock.json';
const SDK_PACKAGES = ['@kynesyslabs/dacs', '@kynesyslabs/dacs-client', '@kynesyslabs/dacs-node'];
const DEMOSDK = '@kynesyslabs/demosdk';
const SHA512 = /^sha512-[A-Za-z0-9+/]{86}==$/;
const REGISTRY = 'https://registry.npmjs.org/';
/** Versions that name several different archives, so no lock may name them again whatever the digest. */
const REUSED_VERSIONS = ['0.1.0-alpha.0', '0.1.0-alpha.1'];
/** A version no archive has, so the controls below do not depend on the version that is pinned. */
const UNUSED_VERSION = '9.9.9-control.1';
/**
 * Every core, client and node archive that a lock has named and no longer names. A change that moves the SDK pin adds the
 * three records that leave the locks, so a later archive cannot take the number of an earlier one.
 */
const USED_ARCHIVES = [
  { package: '@kynesyslabs/dacs-client', version: '0.1.0-alpha.0.1', sha512: 'sha512-fmiLjOVxDEz9cqOmwEAsAZYB0wKBl7aIM4eNwLuWfSOs9fTSsBDQtN/+D/Oby9xPn4yHMd6VHJDksSuc3svRhQ==' },
  { package: '@kynesyslabs/dacs-client', version: '0.1.0-alpha.0', sha512: 'sha512-5tZxbtqLZ2WhcA+wJ/IGJ0tI0+JsluUVTgFEF33dgQWTosoE/3yuKJY0vP+vsHO3//PsLRXCIsUJk1IRYjUpHg==' },
  { package: '@kynesyslabs/dacs-client', version: '0.1.0-alpha.0', sha512: 'sha512-jkjfVZ0Bh5i8v3Oz/zs/qZwGSdQukQwTnq74nahMw6XSKSWucovCbSQKbLdykZkFIGKdwkkHdNWHGccnFKz/mA==' },
  { package: '@kynesyslabs/dacs-client', version: '0.1.0-alpha.0', sha512: 'sha512-L/uqfINB1rRoqRaTvkxyd+Y9Pjl7KvMDawr/c8NqdTpJ77PWVZg+zXqVqT8VdC3NIUk6HmgEKtReHkOeGlWMdQ==' },
  { package: '@kynesyslabs/dacs-client', version: '0.1.0-alpha.0', sha512: 'sha512-pjCrDoPieX8T+Z67Ve1WlPUBlNolm0yhDdVemoxRZMTC4DwBelFpIbBkWTkXgVlEQ7rEfk0ELa0rAd43Ogscrg==' },
  { package: '@kynesyslabs/dacs-client', version: '0.1.0-alpha.0', sha512: 'sha512-x5o2wWUzwFr6WuTR0Z5bQUaUUwB/KaqwWE7LOJjpf0zQjl0QIVxPLrMUSXCrQ9WrYxDNoTUeK8lZiwHYYGiwkA==' },
  { package: '@kynesyslabs/dacs-client', version: '0.1.0-alpha.1', sha512: 'sha512-3iMN1L9Qn1CemMkj9y46UaASKk6dztXS3DxkWb7PwurnMVSRxMIllQ7ncK0sqynaapsm/mvXDC0vS99Oy7vsYQ==' },
  { package: '@kynesyslabs/dacs-client', version: '0.1.0-alpha.1', sha512: 'sha512-Bn1yafYuM5yymaxBWTRfgosIDlbOBAkbQGezmi03d2fPV3XLz53IzrPaPc775kSxrl+RaL/khYRQxAN1bu4z3Q==' },
  { package: '@kynesyslabs/dacs-client', version: '0.1.0-alpha.1', sha512: 'sha512-kTrSuJ5R5YkbkSSyETN8hpaCQckM0wfsEE/MygeVibx0lDWH2Z9x/7SF242MptqU1ml8heckbuiToT4J+4AbPQ==' },
  { package: '@kynesyslabs/dacs-client', version: '0.1.0-alpha.1', sha512: 'sha512-Rv/I7qUmymmqWqvuSel3mPg6zLFJQP26acvBgT5RFxgUOSR38q+OSS6ZY18N7pD4ux7CvX4EswlsZHfDVyyKUA==' },
  { package: '@kynesyslabs/dacs-client', version: '0.1.0-alpha.1', sha512: 'sha512-tIfghDq7GkreP4cKjQ0k+pqQalNyrzcB+HxbPHQZfS9Hyer+0vg4NHNAWKtB2cb4S//1+4FmRWUMrt+s/ttysQ==' },
  { package: '@kynesyslabs/dacs-client', version: '0.1.0-alpha.1', sha512: 'sha512-LEY6hxurFfeiOBeJcjqeToJbB95NDvShcrdF+wRxpaTo2VROYJC/9OFvhvwdkKCwb/U1/fpFMFz6pPxSQ2MRew==' },
  { package: '@kynesyslabs/dacs-client', version: '0.1.0-alpha.1', sha512: 'sha512-j6yhcvxJf0P697xcHHTcjmULfXq0Mmu17eiZYCx89/bDvcdDpWMQZhHFBMtwi5P1sdrcibHJehT+g4rmtZA0pg==' },
  { package: '@kynesyslabs/dacs-node', version: '0.1.0-alpha.0.1', sha512: 'sha512-BMiv0bkN8p8G1eLpmN3iJ7QI1YTiTZxKc/XaHNSjfCK2WvnTquo8eylIoMY9Bmj1hbJW2EE7T1TI55W5IHICww==' },
  { package: '@kynesyslabs/dacs-node', version: '0.1.0-alpha.0', sha512: 'sha512-34nPabXkl8qWxOw0JQfklgC/1yW83gnXQbLDT3NB3HW0XR3ShlbrUeBHFjokj0sdDujuPO1NdAv+57QoiKNEcg==' },
  { package: '@kynesyslabs/dacs-node', version: '0.1.0-alpha.0', sha512: 'sha512-9+iMw1cT5NCbQvJmzrFKs01+oZ9BsK3GB/KrXjbqvvNvtvL8rHeC/8DJv912fnQ1+LiTx6sqG/s33xoSzkKbZA==' },
  { package: '@kynesyslabs/dacs-node', version: '0.1.0-alpha.0', sha512: 'sha512-F3L+MPQC7WxENOuQN4jhOtj4JMKBCvjdNjkL5x0TKjgMLf43fQbKlWM8vJx41gBuxu9lvKjn3aXXHSDYebgXyA==' },
  { package: '@kynesyslabs/dacs-node', version: '0.1.0-alpha.0', sha512: 'sha512-JG0LTZjp9j6boTPNvktWYSc3LGGB8o8Y9pK09vpT5cqkqSlt9EPBttD6HgRLtrhgU2bnmwttZ5jz7HF4NzaM8Q==' },
  { package: '@kynesyslabs/dacs-node', version: '0.1.0-alpha.0', sha512: 'sha512-mdOFcNj8Tr76lSpB3NXMxBBy9cHcYkrkAGXyfo/w7NWrTSvcxmAUbeOjIAYm63E2gVvktW6g80gJ9AeH/XtWPg==' },
  { package: '@kynesyslabs/dacs-node', version: '0.1.0-alpha.0', sha512: 'sha512-vrFEsis/XehWfYX30Us8LRf68SGOkdEG6AedB9WcsWppcgjNwv6c3t1/zmcLacxR1Mn7lxQ3jCwmKgcs9cMW8A==' },
  { package: '@kynesyslabs/dacs-node', version: '0.1.0-alpha.1', sha512: 'sha512-2qijm4dPlVP04Lq6b6mzkrifseQqEwvqKnW/n0R36HqQe/+7xqpAzbehiBE4YAfprBwcwIrcHw6o8Cez/5Trpg==' },
  { package: '@kynesyslabs/dacs-node', version: '0.1.0-alpha.1', sha512: 'sha512-4HjyJITNEJq7PtQfSQSzDhYrEtzD8ulPE9uPUsxbfEPcD4EzYpNKUa0eU564OzY2p1lR505W02mDwp6zRuRI8A==' },
  { package: '@kynesyslabs/dacs-node', version: '0.1.0-alpha.1', sha512: 'sha512-bXhd3lmkol0yuoipBLCYtW4Dmd3rMaToLJ1B9eoji8BTCZSqULT34nrp4/sj+SeQdAlznqUaDOfT9HgevIqDpA==' },
  { package: '@kynesyslabs/dacs', version: '0.1.0-alpha.0.1', sha512: 'sha512-Q+EFgmFOL7OZtIvfeFeq3TFvXh/GUpnsEAvxgFKksqR9PuHQ/i/3NX3d7fNK3aklIB9i3VuRqk9/IcmK+Ljw8w==' },
  { package: '@kynesyslabs/dacs', version: '0.1.0-alpha.0', sha512: 'sha512-0S+bm/PejFLduOGo+Z04rg3UVJ0CBQ+Chfhs4NzrIV7rWB/fEw3zsWVxKWp2vkVVl1LrC0WaGhTGEqp88J34uA==' },
  { package: '@kynesyslabs/dacs', version: '0.1.0-alpha.0', sha512: 'sha512-2UKuwbK1UX5Caic5bS630Uhbdz9DafVsVcIPfJ+uFg/odB+IQE7yJ437sOaAjWq5wpXLUBt5J/copUXEtFWGnA==' },
  { package: '@kynesyslabs/dacs', version: '0.1.0-alpha.0', sha512: 'sha512-AbvHSfOVYGvq/hRPF4mjQrehT8KG8IoXZm6f98Y9p0cWDHsp5fh6/b5Q41q042lX3FprIyrc65vKsVVnPLlN1w==' },
  { package: '@kynesyslabs/dacs', version: '0.1.0-alpha.0', sha512: 'sha512-BIEtkAJkG53JcAlvPQMdBaYAt7KjXM3eIKdZmeo775Xe0h/uOYn3Jv7Ref56BuRONX3neanAgCeNYTgcPequQw==' },
  { package: '@kynesyslabs/dacs', version: '0.1.0-alpha.0', sha512: 'sha512-dS9o2a+NlUQWzFbJajkeABuDJSq8lWD99eUmxRpr5Wh6wS+sOG++FQtkCtoDXS1MVL9glAuYZ13Ak8e8g/yEfw==' },
  { package: '@kynesyslabs/dacs', version: '0.1.0-alpha.0', sha512: 'sha512-ka/8vtBQx7wwOXXeQiNLsW7pHmQhtXebfyhpZTzH288YjfOoNMMewnKQ+jFHEipZ5+8gQ/gmCUupAAzp4XkTPA==' },
  { package: '@kynesyslabs/dacs', version: '0.1.0-alpha.0', sha512: 'sha512-r9hEyQh2DEMCcZ/TnFGfu8xRNSm7x2usdzhZfhuU7p9otMXvZsJIW3r+VXonPovYgeChklqrlaD9TRQz/EnuKA==' },
  { package: '@kynesyslabs/dacs', version: '0.1.0-alpha.0', sha512: 'sha512-w9HCuJDXi/4TBA2+2NeMhBLZighlA7FNjEzKc+U3VCq/OFQBmHdbWGqHNqkPzDWAkIisc2dlvI4/+ddzVbkThA==' },
  { package: '@kynesyslabs/dacs', version: '0.1.0-alpha.1', sha512: 'sha512-5dUG1VVyst2R+mimBXWZdOGu2N1aEX7KvWUz11Mj6PCn8G+QErxodhmWGlqnj3x+H/dhy8UAyCYNRX4fsBy3pA==' },
  { package: '@kynesyslabs/dacs', version: '0.1.0-alpha.1', sha512: 'sha512-e4xoj0zMvTdg9QHUOKj0uYz5cAbAiX22jtcOtYNbitLxkI9wb4EyB3vJWyj2H9lttk/GfbN8GVmMgqGDabL3AA==' },
  { package: '@kynesyslabs/dacs', version: '0.1.0-alpha.1', sha512: 'sha512-oTA8a0Wmn0gpXsnPEQklxe9RdS4s3Q3f9JDQT+Fr5xyu6VTArCRf5L3a2le0iobyHA1W5l+K/43r2SVSZQpG/Q==' },
  { package: '@kynesyslabs/dacs', version: '0.1.0-alpha.1', sha512: 'sha512-VBFJw5YuPrxDycdZAyoKwlCdKHYe0PN/X81CpLjnhMHZNbrO7MoFXTvrbIoFo3nwU5SJ4CcQSl6/CwSdCFEfsQ==' },
  { package: '@kynesyslabs/dacs', version: '0.1.0-alpha.1', sha512: 'sha512-wibqx7zlEgB8oRI1opPWfeKY0PRF2QGjQYvej531ETvBi+weNQ2QGMiv4f3IT3hdp1/IlSDpT5tJRO6eUygSNg==' },
  { package: '@kynesyslabs/dacs', version: '0.1.0-alpha.1', sha512: 'sha512-8YXPO9PUpFpZhZ5y1PkbnTX+IgWnT9th7ppLV+SaLaPCyHPDX+xfTPwQkcn8ZLuUf5ZhJv7JizisqTBnfSyWYQ==' },
  { package: '@kynesyslabs/dacs', version: '0.1.0-alpha.2', sha512: 'sha512-zGrFQ0zxrmqwu5HCRr+IVd3JVTuzoDiliOrZBS1vOM5pEjxMZVWTO3gs79U7f+a4V5XBJwU7iR+RFwn2mGzyUg==' },
  { package: '@kynesyslabs/dacs-client', version: '0.1.0-alpha.2', sha512: 'sha512-lHcHbJfmMtCTfYtyz3yV6jX/56hFBhC3ep7h1gh8BhlhEya/CGBeFb5LzS4ANjxDyHhB4eAjo9MWXXJPG26FfQ==' },
  { package: '@kynesyslabs/dacs-node', version: '0.1.0-alpha.2', sha512: 'sha512-00A77Ug2D08HtJALDh1CgeQHL5a0b8c8OH1QcLCd3EurPK+SomJSKpN2GO80wQ8NyF7UCgQE9HfYIyGBmxx5+w==' },
  { package: '@kynesyslabs/dacs', version: '0.1.0-alpha.3', sha512: 'sha512-D690zk+jGlSg7yqQnRSznTfsV7Cq0PpBRghDlZowkr7bDFUh3RnE+X249ueL9WSHCBHCHaSg0T90vlcYDJ3K2Q==' },
  { package: '@kynesyslabs/dacs-client', version: '0.1.0-alpha.3', sha512: 'sha512-8tc2Tc9C9/R8HQJV+QdZzNjEg1Ydw6/9a8QSmdlvt9Ebi+NZD48x+v9qg0S9N+PK7mEXTLr/2BEhpYEEIZPqRg==' },
  { package: '@kynesyslabs/dacs-node', version: '0.1.0-alpha.3', sha512: 'sha512-bxcRgE1bP0OdrnI82GCtBcXdwpB8VUSS6S9eNhFmub/mp+lOkkF5pTjhXnvJ0qq2+ms0Es1OMPw4C2omcYNKWg==' },
];

const readLock = (file) => JSON.parse(readFileSync(path.join(REPO_ROOT, file), 'utf8'));
const pluginLocks = () => Object.fromEntries(PLUGIN_LOCKS.map((file) => [file, readLock(file)]));
const digestOf = (character) => `sha512-${character.repeat(86)}==`;
const recordOf = (lock, name) => lock.packages[`node_modules/${name}`];

/** The committed plugin locks with a version that no earlier archive used, so each control changes exactly one thing. */
function unusedLocks() {
  const locks = pluginLocks();
  for (const lock of Object.values(locks)) for (const name of SDK_PACKAGES) recordOf(lock, name).version = UNUSED_VERSION;
  return locks;
}

/** What stops `locks` (`{ file: lock }`) from naming one new archive per SDK package, one message each. */
function sdkPinProblems(locks) {
  return SDK_PACKAGES.flatMap((name) => {
    const problems = [];
    const records = [];
    for (const [file, lock] of Object.entries(locks)) {
      const { version, integrity } = lock.packages?.[`node_modules/${name}`] ?? {};
      if (typeof version === 'string' && SHA512.test(integrity)) records.push({ file, version, sha512: integrity });
      else problems.push(`${name}: ${file} has no version and sha512`);
    }
    records.forEach((first, index) => {
      for (const second of records.slice(index + 1)) {
        if (first.version === second.version && first.sha512 === second.sha512) continue;
        const kind = first.version === second.version ? 'same version, different archive' : 'different versions';
        problems.push(`${name}: ${kind}: ${first.file} has ${first.version} ${first.sha512}, ${second.file} has ${second.version} ${second.sha512}`);
      }
    });
    const used = records.filter(({ version, sha512 }) => REUSED_VERSIONS.includes(version)
      || USED_ARCHIVES.some((row) => row.package === name && row.version === version && row.sha512 !== sha512));
    return [...problems, ...[...new Set(used.map(({ version }) => version))].map((version) => `${name}: version ${version} was used by an earlier archive`)];
  });
}

test('the core, client and node archives have the same version and sha512 in all three locks', () => {
  assert.deepEqual(sdkPinProblems(pluginLocks()), []);
});

test('a changed digest in any one lock is reported with the package, both locks and both digests', () => {
  assert.deepEqual(sdkPinProblems(unusedLocks()), [], 'the control starts from equal archives');
  for (const file of PLUGIN_LOCKS) {
    for (const name of SDK_PACKAGES) {
      const locks = unusedLocks();
      const before = recordOf(locks[file], name).integrity;
      const changed = digestOf('A');
      recordOf(locks[file], name).integrity = changed;
      const side = (lockFile) => `${lockFile} has ${UNUSED_VERSION} ${lockFile === file ? changed : before}`;
      const expected = PLUGIN_LOCKS.flatMap((first, index) => PLUGIN_LOCKS.slice(index + 1).map((second) => [first, second]))
        .filter((pair) => pair.includes(file)).map(([first, second]) => `${name}: same version, different archive: ${side(first)}, ${side(second)}`);
      assert.equal(expected.length, 2);
      assert.deepEqual(sdkPinProblems(locks), expected, `${file} ${name}`);
    }
  }
});

test('one version with two archives is reported as the same version, different archive, and a missing version or sha512 and a version that an earlier archive used are reported by name', () => {
  const [http, stdio, buyer] = PLUGIN_LOCKS;
  const problemsAfter = (change) => {
    const locks = unusedLocks();
    change(locks);
    return sdkPinProblems(locks);
  };
  for (const name of SDK_PACKAGES) {
    const twoArchives = problemsAfter((locks) => { recordOf(locks[buyer], name).integrity = digestOf('B'); });
    assert.equal(twoArchives.length, 2);
    for (const message of twoArchives) assert.ok(message.startsWith(`${name}: same version, different archive: `), message);

    const twoVersions = problemsAfter((locks) => { recordOf(locks[http], name).version = '9.9.9-control.2'; });
    assert.equal(twoVersions.length, 2);
    for (const message of twoVersions) assert.ok(message.startsWith(`${name}: different versions: ${http} has 9.9.9-control.2 `), message);

    for (const field of ['version', 'integrity']) {
      assert.deepEqual(problemsAfter((locks) => { delete recordOf(locks[stdio], name)[field]; }), [`${name}: ${stdio} has no version and sha512`]);
    }
    assert.deepEqual(problemsAfter((locks) => { delete locks[stdio].packages[`node_modules/${name}`]; }), [`${name}: ${stdio} has no version and sha512`]);

    const rename = (version) => (locks) => { for (const lock of Object.values(locks)) recordOf(lock, name).version = version; };
    for (const version of REUSED_VERSIONS) assert.deepEqual(problemsAfter(rename(version)), [`${name}: version ${version} was used by an earlier archive`]);
    const listed = USED_ARCHIVES.find((row) => row.package === name && !REUSED_VERSIONS.includes(row.version));
    assert.ok(listed, `${name} has an earlier archive under its own number`);
    assert.deepEqual(problemsAfter(rename(listed.version)), [`${name}: version ${listed.version} was used by an earlier archive`], 'a used version with another sha512');
  }
});

/** What stops `locks` (`{ file: lock }`) from naming the one Demos SDK their client requires, with it and avsc from the registry under a sha512. */
function walletSdkProblems(locks) {
  const required = new Set(Object.values(locks).map((lock) => lock.packages['node_modules/@kynesyslabs/dacs-client']?.dependencies[DEMOSDK]).filter(Boolean));
  if (required.size !== 1) return [`the locked clients require ${[...required].join(' and ') || 'no'} ${DEMOSDK}`];
  const [version] = required;
  return Object.entries(locks).flatMap(([file, lock]) => {
    const under = (name) => Object.entries(lock.packages).filter(([key]) => key.endsWith(`node_modules/${name}`));
    const missing = [DEMOSDK, 'avsc'].filter((name) => under(name).length === 0).map((name) => `${file}: no ${name}`);
    const others = under(DEMOSDK).filter(([, record]) => record.version !== version).map(([key, record]) => `${file}: ${key} is ${record.version}, the client requires ${version}`);
    const unchecked = [...under(DEMOSDK), ...under('avsc')].filter(([, record]) => !record.resolved?.startsWith(REGISTRY) || !SHA512.test(record.integrity))
      .map(([key]) => `${file}: ${key} is not a registry archive with a sha512`);
    return [...missing, ...others, ...unchecked];
  });
}

test('all four locks name the same demosdk version, and demosdk and avsc come from the registry with a sha512 in each', () => {
  const files = [...PLUGIN_LOCKS, WALLET_LOCK];
  const locks = () => Object.fromEntries(files.map((file) => [file, readLock(file)]));
  assert.deepEqual(walletSdkProblems(locks()), []);
  const key = `node_modules/${DEMOSDK}`;
  const avsc = 'node_modules/avsc';
  for (const file of files) {
    const problemsAfter = (change) => {
      const changed = locks();
      change(changed[file].packages);
      return walletSdkProblems(changed);
    };
    assert.equal(problemsAfter((packages) => { packages[key].version = '4.0.0'; }).length, 1, `${file}: another demosdk version`);
    assert.equal(problemsAfter((packages) => { packages[`node_modules/holder/${key}`] = { ...packages[key], version: '4.0.0' }; }).length, 1, `${file}: another demosdk nested under a package`);
    assert.equal(problemsAfter((packages) => { delete packages[avsc].integrity; }).length, 1, `${file}: avsc without a sha512`);
    assert.equal(problemsAfter((packages) => { packages[avsc].resolved = 'git+ssh://git@example.invalid/avsc.git#main'; }).length, 1, `${file}: avsc from a git address`);
  }
});
