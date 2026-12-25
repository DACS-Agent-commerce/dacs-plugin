// Shared builder for portal login and wallet-link challenge messages matching
// the format rendered by src/wallet/challenges.mjs and bound by src/portal/routes.mjs.
import { randomBytes } from 'node:crypto';
import { newId } from '../../src/util/ids.mjs';
import { PURPOSES, renderChallengeMessage } from '../../src/wallet/challenges.mjs';

export function portalAuthChallenge({
  purpose,
  origin,
  address,
  now = Date.now(),
  ttlSeconds = 300,
  client = 'fixture-client',
  interaction = 'login-interaction-1',
  scopes = 'openid offline_access',
  accountId = newId('acct'),
  accountWallets = 'none linked yet',
  linkExpires = now + 600_000,
  linkNonce = randomBytes(16).toString('base64url'),
  nonce = randomBytes(16).toString('base64url'),
}) {
  const issuedAt = new Date(now).toISOString();
  const expiresAt = new Date(now + ttlSeconds * 1000).toISOString();
  if (purpose === PURPOSES.LOGIN) {
    return renderChallengeMessage({
      origin,
      purpose,
      address,
      binding: {
        account: 'new-or-existing-by-wallet',
        client,
        interaction,
        resource: `${origin}/mcp`,
        scopes,
      },
      nonce,
      issuedAt,
      expiresAt,
    });
  }
  if (purpose === PURPOSES.LINK_WALLET) {
    return renderChallengeMessage({
      origin,
      purpose,
      address,
      binding: {
        account: accountId,
        'account-wallets': accountWallets,
        'link-expires': String(linkExpires),
        'link-nonce': linkNonce,
      },
      nonce,
      issuedAt,
      expiresAt,
    });
  }
  throw new Error(`unsupported portal auth challenge purpose: ${purpose}`);
}
