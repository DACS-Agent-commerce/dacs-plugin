// The installed client keeps the plan at handoff-issued after retirement.
export const supportsRetired = false;
export const feeAdvice = 'If the request was never recorded, this version cannot free the wallet yet. Do not pay a fee to try to free it.';
export const numberUsed = supportsRetired
  ? 'If the request was never recorded, any other transaction from this wallet uses up the account number of that request. Once that happens, check'
  : `${feeAdvice} Any other transaction from this wallet uses up the account number of that request. A check only records that the request can no longer be used and leaves the wallet locked. Check`;
