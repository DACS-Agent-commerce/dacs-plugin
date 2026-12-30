/**
 * Shared prepare checks. The full stdio server and the keyless surface both call these
 * so fee quotes, allow-lists, and proof shapes cannot drift apart.
 */
import { UNIT_UNKNOWN, type ChainReader } from './chain.js';
import { demToOs, parseOs } from './amount.js';

export async function quoteFeeOs(chain: ChainReader): Promise<bigint> {
  const info = await chain.networkInfo();
  // Every tool that prepares an on-chain amount needs this quote.
  if (info.osDenominationActive === null) throw new Error(UNIT_UNKNOWN);
  return quoteFeeOsFromParams((info.params ?? null) as Record<string, unknown> | null);
}

export function quoteFeeOsFromParams(p: Record<string, unknown> | null): bigint {
  const num = (k: string) => {
    const v = p?.[k];
    if (v === undefined) return 0;
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) throw new Error(`node fee parameter ${k} is invalid`);
    return v;
  };
  if (!p || typeof p.networkFee !== 'number') throw new Error('node did not state its fee parameters; refusing to prepare');
  const dem = num('networkFee') + num('rpcFee') + num('additionalFee');
  return BigInt(Math.round(dem * 1e9));
}

export function assertAllowlisted(allowlist: readonly string[] | null | undefined, to: string): void {
  if (allowlist && !allowlist.includes(to)) {
    throw new Error(`recipient ${to} is not on the configured allow-list (DEMOS_RECIPIENT_ALLOWLIST)`);
  }
}

export function nativeAmountOs(input: { amount_dem?: string; amount_os?: string }): bigint {
  if ((input.amount_dem === undefined) === (input.amount_os === undefined)) {
    throw new Error('give exactly one of amount_dem or amount_os');
  }
  const amountOs = input.amount_dem !== undefined ? demToOs(input.amount_dem) : parseOs(input.amount_os!);
  if (amountOs <= 0n) throw new Error('amount must be positive');
  return amountOs;
}

const PROOF_HOSTS: Record<'github' | 'twitter' | 'discord', RegExp> = {
  github: /^https:\/\/(gist\.github\.com|gist\.githubusercontent\.com|raw\.githubusercontent\.com)\//,
  twitter: /^https:\/\/(x\.com|twitter\.com)\/[^/]+\/status\/[0-9]+/,
  discord: /^https:\/\/(discord\.com|ptb\.discord\.com|canary\.discord\.com|discordapp\.com)\/channels\/[^/]+\/[^/]+\/[^/]+/,
};

const DOMAIN_HOST = /^(?=.{1,253}$)([a-z0-9-]{1,63}\.)+[a-z]{2,63}$/i;

export function assertAttestationProof(kind: 'github' | 'twitter' | 'discord' | 'domain', proof: string): void {
  if (kind === 'domain') {
    if (!DOMAIN_HOST.test(proof)) throw new Error('for kind "domain", proof must be the hostname');
    return;
  }
  if (!PROOF_HOSTS[kind].test(proof)) throw new Error(`proof for ${kind} must be an https URL on the expected host`);
}
