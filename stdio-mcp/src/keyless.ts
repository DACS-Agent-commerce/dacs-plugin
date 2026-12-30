/**
 * Unsigned prepare tools for the keyless HTTP surface.
 * These handlers quote public chain data and return a draft. They do not open
 * a wallet, sign, or submit.
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { Config } from './config.js';
import { normalizeAddress } from './config.js';
import type { ChainReader } from './chain.js';
import { osToDem } from './amount.js';
import { killSwitchEngaged } from './mandates.js';
import { assertAllowlisted, assertAttestationProof, nativeAmountOs, quoteFeeOs } from './prepare_core.js';

const ADDRESS = z.string().describe('Demos address: 0x followed by 64 hex characters');

const oneOf = <T extends string>(values: readonly T[]) =>
  z
    .string()
    .refine((v) => (values as readonly string[]).includes(v), { message: `must be one of: ${values.join(', ')}` })
    .describe(`one of: ${values.join(', ')}`) as unknown as z.ZodType<T>;

type Guarded = <A>(fn: (a: A) => Promise<unknown>) => (a: A) => Promise<{ content: Array<{ type: 'text'; text: string }>; isError?: boolean }>;

function refuseIfKilled(config: Config): void {
  if (killSwitchEngaged(config.stateDir)) throw new Error(`kill switch engaged (${config.stateDir}/KILL exists): unsigned prepare is refused`);
}

function draft(body: Record<string, unknown>): Record<string, unknown> {
  return {
    mode: 'keyless',
    holds_keys: false,
    signed: false,
    submit: 'refused',
    next: 'Take this unsigned draft to a local demos-mcp stdio process to approve and sign. This server will not submit it.',
    ...body,
  };
}

export function registerKeylessPrepareTools(
  server: McpServer,
  opts: { chain: ChainReader; config: Config; guarded: Guarded; now: () => number },
): void {
  const { chain, config, guarded, now } = opts;

  server.registerTool(
    'demos_tx_prepare',
    {
      title: 'Prepare a DEM transfer (unsigned)',
      description:
        'Keyless draft of a native DEM transfer. Quotes the fee from the public node and returns unsigned fields. This server holds no keys and will not sign or submit.',
      inputSchema: {
        to: ADDRESS,
        amount_dem: z.string().optional().describe('Amount in DEM as a decimal string, e.g. "1.5"'),
        amount_os: z.string().optional().describe('Amount in base units (OS) as a digit string; 1 DEM = 1000000000 OS'),
        from: ADDRESS.optional().describe('Public sender address to print on the draft. Not a key.'),
        memo: z.string().max(140).regex(/^[\x20-\x7e]*$/, 'memo must be printable ASCII').optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    guarded(async (a: { to: string; amount_dem?: string; amount_os?: string; from?: string; memo?: string }) => {
      refuseIfKilled(config);
      const amountOs = nativeAmountOs(a);
      const to = normalizeAddress(a.to);
      const from = a.from ? normalizeAddress(a.from) : null;
      if (from && from === to) throw new Error('refusing to pay this address itself');
      assertAllowlisted(config.recipientAllowlist, to);
      const quote = await quoteFeeOs(chain);
      return draft({
        unsigned_tx: {
          type: 'native',
          from,
          to,
          amount_os: amountOs.toString(),
          amount_dem: osToDem(amountOs),
        },
        fee_quote_dem: osToDem(quote),
        network: config.network,
        ...(a.memo ? { memo_local_only: a.memo } : {}),
      });
    }),
  );

  server.registerTool(
    'demos_identity_attest_prepare',
    {
      title: 'Prepare an identity attestation (unsigned)',
      description:
        'Keyless draft of an identity attestation. Checks the proof shape and quotes the fee. This server holds no keys and will not sign or submit.',
      inputSchema: {
        kind: oneOf(['github', 'twitter', 'discord', 'domain'] as const),
        proof: z.string().min(1).max(500),
        from: ADDRESS.optional().describe('Public wallet address to print on the draft. Not a key.'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    guarded(async (a: { kind: 'github' | 'twitter' | 'discord' | 'domain'; proof: string; from?: string }) => {
      refuseIfKilled(config);
      assertAttestationProof(a.kind, a.proof);
      const quote = await quoteFeeOs(chain);
      return draft({
        unsigned_tx: { type: 'identity', kind: a.kind, proof: a.proof, from: a.from ? normalizeAddress(a.from) : null },
        fee_quote_dem: osToDem(quote),
        network: config.network,
      });
    }),
  );
}
