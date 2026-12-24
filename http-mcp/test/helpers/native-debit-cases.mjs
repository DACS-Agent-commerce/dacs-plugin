// Shared debit tampering cases for embedded wallet native payment tests.
const OTHER_ADDRESS = `0x${'99'.repeat(32)}`;

/**
 * Signed native transaction content changes that must be refused before confirmation
 * (on loopback) and before the signing key is used (on testnet).
 * Each entry is `[label, mutateContent]`; none throws on a well-formed signed content.
 */
export const SIGNED_CHANGES = [
  ['an extra balance debit', (c) => {
    c.gcr_edits.splice(2, 0, {
      ...c.gcr_edits[0],
      type: 'balance',
      operation: 'remove',
      isRollback: false,
      account: c.from,
      amount: '5000000000',
    });
  }],
  ['a larger gas debit', (c) => {
    c.gcr_edits[2].amount = '2000000000';
  }],
  ['a credit to another account', (c) => {
    c.gcr_edits[1].account = OTHER_ADDRESS;
  }],
  ['a dropped nonce edit', (c) => {
    c.gcr_edits.pop();
  }],
  ['an additional fee', (c) => {
    c.transaction_fee.additional_fee = '1000000000';
  }],
  ['a network fee other than shown', (c) => {
    c.transaction_fee.network_fee = '9000000000';
  }],
  ['an RPC address set before confirmation', (c) => {
    c.transaction_fee.rpc_address = OTHER_ADDRESS;
  }],
  ['custom charges', (c) => {
    c.custom_charges = { amount: '1' };
  }],
];

/**
 * Node confirmation fields beside the transaction that add fees or charges and must
 * prevent broadcast. Each entry is `[label, mutateConfirmData]`.
 */
export const CONFIRMED_BESIDE = [
  ['a higher node fee view', (d) => {
    d.gas_operation = {
      fees: {
        ...d.transaction.content.transaction_fee,
        network_fee: '9000000000',
      },
    };
  }],
  ['custom charges beside the transaction', (d) => {
    d.custom_charges = { amount: '1000000000' };
  }],
];

/**
 * All node confirmation changes (inside and beside the transaction) that must prevent
 * broadcast. Each entry is `[label, mutateConfirmData]`.
 */
export const CONFIRMED_CHANGES = [
  ['an extra debit in the confirmed edits', (d) => {
    const c = d.transaction.content;
    c.gcr_edits.splice(2, 0, {
      ...c.gcr_edits[0],
      type: 'balance',
      operation: 'remove',
      isRollback: false,
      account: c.from,
      amount: '1000000000',
    });
  }],
  ...CONFIRMED_BESIDE,
  ['an additional fee in the confirmed transaction', (d) => {
    d.transaction.content.transaction_fee.additional_fee = '1000000000';
  }],
  ['a malformed RPC address', (d) => {
    d.transaction.content.transaction_fee.rpc_address = 'node';
  }],
];
