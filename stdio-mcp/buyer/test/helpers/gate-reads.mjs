delete Promise.withResolvers;
delete URL.parse;
const load = name => import(new URL(name, process.env.SOURCE)), out = {}, code = error => error.causeCode ?? error.code ?? error.message;
const attempt = async (name, read) => { try { out[name] = await read(); } catch (error) { out[name] = code(error); } };
const {createTestnetAdmission, createTestnetReader, DEC16_TESTNET} = await load('admission.mjs');
const {createChainReader} = await load('chain-reader.mjs'), {createDirectoryClient, fetchDirectoryJson, parseDirectoryOrigin} = await load('directory.mjs');
const rpcUrl = 'https://node.example.com/', origin = 'https://directory.example.com', answer = (url, body, status = 200) => Object.defineProperty(Response.json(body, {status}), 'url', {value: url});
const chain = hash => async (url, init) => {
  const {message} = JSON.parse(init.body).params[0];
  return answer(url, message === 'getAddressNonce' ? {result: 200, response: 7}
    : {result: 200, response: {id: 1, number: 0, hash, status: 'confirmed', content: {}}, require_reply: false, extra: ''});
};
const good = createTestnetAdmission({rpcUrl, fetchImpl: chain(DEC16_TESTNET.chainIdentity)}), silent = () => new Promise(() => {});
await attempt('admission', () => good.admit());
// Two at once take turns.
await attempt('turns', async () => (await Promise.all([good.admit(), good.admit()])).join());
await attempt('admission refused', () => createTestnetAdmission({rpcUrl, fetchImpl: chain('0'.repeat(64))}).admit());
await attempt('block timeout', () => createTestnetReader({rpcUrl, fetchImpl: silent, timeoutMs: 20}).getBlockByNumber(1, {cache: 'no-store', redirect: 'error'}));
const reads = fetchImpl => createChainReader({admission: good, rpcUrl, fetchImpl, timeoutMs: 20}).addressInfo('0x' + 'a'.repeat(64));
await attempt('chain', async () => (await reads(chain())).nonce);
await attempt('chain timeout', () => reads(silent));
const json = (url, from = origin) => fetchDirectoryJson(url, {origin, fetchImpl: async () => answer(from + '/list', {rows: 1}), timeoutMs: 1000, maxBytes: 1000});
await attempt('directory', async () => (await json(origin + '/list')).rows);
await attempt('directory address', () => json('no address'));
await attempt('directory other answer', () => json(origin + '/list', 'https://other.example.com'));
await attempt('origin', () => parseDirectoryOrigin(origin));
for (const wrong of ['no address', 'http://directory.example.com', origin + '/', 7]) await attempt('origin ' + wrong, () => parseDirectoryOrigin(wrong));
await attempt('client', () => typeof createDirectoryClient({origin, fetchImpl: silent}));
process.stdout.write(JSON.stringify(out));
