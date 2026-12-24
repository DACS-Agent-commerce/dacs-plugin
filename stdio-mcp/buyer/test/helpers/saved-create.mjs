// A saved purchase whose signed CREATE cost a known amount, in the form that the client reads the cost from. Nothing is signed here.
import {createHash} from 'node:crypto';

/** 8 DEM in all, as whole DEM amounts, and the same with one OS more in the network fee, which is then a text in OS. */
export const EIGHT_DEM = Object.freeze({networkFee: 4, rpcFee: 1, additionalFee: 0, gas: 1, storage: 2});
export const EIGHT_DEM_AND_ONE_OS = Object.freeze({...EIGHT_DEM, networkFee: '4000000001'});

/** A frozen copy of `operation` with a signed CREATE of that cost, paid by the purchase's own buyer. Every other member stays. */
export function withSignedCreate(operation, {networkFee, rpcFee, additionalFee, gas, storage}) {
  const buyer = operation.terms.buyer.wallet, protocol = operation.state?.protocol;
  const content = {from: buyer, transaction_fee: {network_fee: networkFee, rpc_fee: rpcFee, additional_fee: additionalFee},
    gcr_edits: [gas, storage].map(amount => ({type: 'balance', operation: 'remove', account: buyer, amount}))};
  const hash = createHash('sha256').update(JSON.stringify(content)).digest('hex');
  return Object.freeze({...operation, kind: 'purchase', state: {...operation.state, protocol: {...protocol, agreement: {...protocol?.agreement,
    signedProjection: {hash, content}, anchorReceipt: {...protocol?.agreement?.anchorReceipt, transactionRef: {value: hash}}}}}});
}
