// Server start with SDK purchases on: the node endpoint check, the one TP-1 node connection and the handoff to
// createApp, and the one stderr line the bin prints for a failure before the app exists.
import { TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
import { OperationError } from '@kynesyslabs/dacs-client';
import { assertNodeRpcEndpoint } from '@kynesyslabs/dacs-client/rpc-endpoint';
import { ConfigError } from '../config.mjs';
import { tp1EndpointFromConfig } from './switch-on.mjs';

const LOCAL_BINDING_INVALID = 'tp1_local_binding_invalid';
// The client's name for the network of the approved record; the plugin's label for it is demos-testnet.
const CLIENT_NETWORK = 'testnet';
// createApp's checks before the database opens, matched by name: their class is not part of their contract.
const PREFLIGHT_REFUSALS = Object.freeze(['fee_ceiling_required', 'invalid_configuration', 'wallet_bridge_unavailable']);
// Refusals that stop the server before it opens its database, printed with their bare code.
const STARTUP_REFUSALS = Object.freeze([LOCAL_BINDING_INVALID, 'tp1_record_copy_drift']);

/**
 * Builds the app for a `config` with SDK purchases on. Checks that the chain RPC root is a node endpoint the client
 * accepts for the approved testnet record, opens the process's one node connection with `prepareSwitchOnOwner({ config,
 * fetchImpl })`, and resolves what `createApp({ config, preparedOwner, recorderNamespace, logger, fetchImpl,
 * tp1Relay: null })` resolves. Rejects OperationError tp1_local_binding_invalid, before any connection exists, for an
 * endpoint or transport authority the client refuses; otherwise rejects as createApp does, which closes the connection.
 */
export async function createEnabledApp({ config, recorderNamespace, prepareSwitchOnOwner, createApp, logger, fetchImpl = globalThis.fetch }) {
  const root = tp1EndpointFromConfig(config);
  let checked;
  try {
    checked = assertNodeRpcEndpoint({ rpcUrl: root, network: CLIENT_NETWORK, chainIdentity: TP1_APPROVED_IDENTITY_RECORD.chainIdentity });
  } catch (error) {
    throw new OperationError(LOCAL_BINDING_INVALID, 'the client refuses DACS_CHAIN_RPC_URL as a node endpoint', undefined, { cause: error });
  }
  if (checked !== root) throw new OperationError(LOCAL_BINDING_INVALID, 'the client changed the DACS_CHAIN_RPC_URL node endpoint');
  const preparedOwner = prepareSwitchOnOwner({ config, fetchImpl });
  return createApp({ config, preparedOwner, recorderNamespace, logger, fetchImpl, tp1Relay: null });
}

/**
 * Returns the bin's one stderr line for a failure before the server listens, or null for any other error: `configuration
 * error: <message>` for a ConfigError, `configuration error: <name>` for a preflight refusal named by its code or, from
 * the client's fee check, by a TypeError's message, and `startup error: <code>` for a refused node connection setting or
 * a drifted TP-1 record copy. A schema mismatch and another store version include the instructions for keeping the purchase file.
 */
export function startupFailure(error) {
  if (error instanceof ConfigError) return `configuration error: ${error.message}`;
  if (['purchase_state_schema_mismatch', 'unsupported_state_schema_version', 'state_database_permissions'].includes(error?.code)) return `startup error: ${error.message}`;
  const name = error instanceof TypeError ? error.message : error?.code;
  if (PREFLIGHT_REFUSALS.includes(name)) return `configuration error: ${name}`;
  if (STARTUP_REFUSALS.includes(error?.code)) return `startup error: ${error.code}`;
  return null;
}
