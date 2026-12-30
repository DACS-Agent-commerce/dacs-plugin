// Evidence from a previous test wallet. The restarting buyer has no signer or sender in this step.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { entropyToMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import { START } from '../helpers/start-world.mjs';
import { assertClientClaim, fileRecords, RECORD } from '../helpers/unsent-anchor.mjs';

// Resolve the SDK after start-world has installed its seller and chain doubles.
const { sha256Hex } = await import('@kynesyslabs/dacs');
const { EXECUTION_WINDOW_BLOCKS, windowVersion } = await import('@kynesyslabs/dacs/substrate');
const { agreementRequestHash } = await import('@kynesyslabs/dacs-client');
const { walletLaneKey } = await import('@kynesyslabs/dacs-client/wallet/durable-journal');
const { SDK_GAS_OS, storageFeeOs } = await import(new URL('./wallet/signed-write-fees.mjs', import.meta.resolve('@kynesyslabs/dacs-client')).href);

export async function fileWithheldOrder(world, id) {
  assertClientClaim(world, id);
  const request = JSON.parse((await world.saved(id)).slots[RECORD].originalRequest).params[0];
  const requestHash = agreementRequestHash(request), { transaction } = request, { content } = transaction;
  const { from: account, to: target, nonce, network, chainIdentity } = content, create = content.data[1];
  const { durableJournal: journal, node } = world;
  const key = walletLaneKey(JSON.stringify([network, chainIdentity, account, target]));
  assert.equal(await journal.get(key), undefined);

  // The key call covers the finalized CREATE, including its charges and reference block.
  const edit = (type, fields) => ({ type, isRollback: false, txhash: '', ...fields });
  const charge = amount => edit('balance', { operation: 'remove', account, amount: String(amount) });
  content.gcr_edits = [charge(storageFeeOs(create.data)),
    edit('storageProgram', { target, context: { operation: 'CREATE_STORAGE_PROGRAM', sender: account, data: { variables: create, metadata: create.metadata } } }),
    charge(SDK_GAS_OS), edit('nonce', { operation: 'add', account, amount: 1 })];
  content.transaction_fee = { network_fee: node.networkFee, rpc_fee: node.rpcFee, additional_fee: 0 };
  content.reference_block = node.height;
  const contentJson = JSON.stringify(content), hash = sha256Hex(contentJson);
  await journal.put(key, { stage: 'key-called', requestId: randomUUID(), requestHash, nonce, referenceBlock: node.height, contentJson, hash });

  // Use only the deterministic identity of step-session.mjs and its scripted node's bare signature domain.
  const { Demos } = await import('@kynesyslabs/demosdk/websdk');
  const signer = new Demos();
  await signer.connectWallet(entropyToMnemonic(new Uint8Array(32).fill(3), wordlist), { algorithm: 'ed25519' });
  assert.equal(signer.getAddress().toLowerCase(), account);
  transaction.hash = hash;
  transaction.signature = await signer.signMessage(hash, { algorithm: 'ed25519', raw: true });

  // Preserve the original observation time across starts that reset the test clock.
  const observed = await world.observeBinding();
  const networkBinding = { ...observed, observedAt: START, expiresAt: START + (observed.expiresAt - observed.observedAt) };
  await fileRecords(world, id, ['p1:signed', 'p1:confirm-started', 'p1:confirm-withheld'],
    { bytes: Buffer.from(JSON.stringify(transaction)).toString('base64'), pinVersion: observed.pinVersion });

  // A withheld confirmation alone does not close the execution window. Save the wallet's proof for these exact bytes.
  // The earlier wallet read the closing block on a build that enforces reference heights.
  // The scripted node's 0.9.8 does not establish that a signature has expired.
  const build = '1.0.0-rc.33', number = node.height + EXECUTION_WINDOW_BLOCKS;
  assert.ok(windowVersion(build));
  await journal.put('devnet/native-transfer/' + hash, { stage: 'failed', signedTransaction: transaction, networkBinding, hash, nonce,
    closing: { build, block: { number, hash: sha256Hex('block-' + number) } },
    failure: { blockNumber: number, nonceFence: nonce - 1 } });
}
