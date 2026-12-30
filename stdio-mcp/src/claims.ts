/** Wallet key claim formatting for identity lookup and generic conduct records. */
export function claimForAddress(address: string): string {
  return `key:${address.toLowerCase().replace(/^0x/, '')}`;
}
