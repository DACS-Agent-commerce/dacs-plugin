// The fields each log event may carry. Only these keys are read, so a caller's extra member never reaches a line and the
// work per line is bounded by this table, not by the size of the input. An event that is not listed prints no field.
import { displayText } from './display-text.mjs';
import { PURCHASE_STEP_FIELDS } from './purchase-step-log.mjs';

export const LOG_STRING_MAX = 200;
export const LOG_DEPTH_MAX = 4;
export const LOG_ENTRIES_MAX = 128;
/** One line shares a read limit across object fields, list lengths and entries. At the limit, `…` marks the next list entry
 * or the first unread declared field, whether or not that field is present. */
export const LOG_VALUES_MAX = 4096;
export const LOG_NOT_LOGGED = '[not logged]';
// A key that names a secret is dropped at every depth, even when it is listed.
const SENSITIVE = /token|secret|password|authorization|cookie|signature|code_verifier|^code$|private|seed|mnemonic/i;
/** The form of an `errorCode`. Any other text in that field is not logged. */
const ERROR_CODE = /^[A-Za-z][A-Za-z0-9_]{0,47}$/;

export const LOG_EVENT_FIELDS = Object.freeze({
  wallet_journal_warning: ['status', 'warning', 'percent', 'error', 'warnAtPercent', 'maxRecords', 'maxTotalBytes', 'history', 'native', 'reserved'],
  external_issuer_unavailable: ['issuer', 'message'],
  mcp_protocol_error: ['message'],
  mcp_adapter_error: ['message'],
  tool_error: ['tool', 'message'],
  agreement_create_error: ['path', 'code'],
  portal_error: ['path', 'message'],
  oauth_auth_request: ['request', 'phase', 'method', 'ms', 'status'],
  http: ['method', 'path', 'status', 'ms'],
  mcp_bearer_refused: ['reason'],
  portal_poll_drain_timeout: ['timeoutMs'],
  oauth_error: ['event', 'error', 'description', 'client'],
  mcp_tool: ['tool', 'authenticated', 'scopes', 'result'],
  oauth_interaction: ['prompt', 'reasons', 'missing'],
  account_linked: ['account', 'client'],
  wallet_extension_probe_requires_builtin_sign_in: [],
  native_wallet_signed_refused: ['phase', 'cause'],
  native_wallet_lease_release_failed: ['phase'],
  native_wallet_binding_held: ['code'],
  native_wallet_rpc_held: ['code'],
  wallet_rpc_writes_stopped: ['call'],
  wallet_rpc_not_simulated: ['call', 'rpcOrigin'],
  wallet_rpc_upstream_failed: ['call', 'kind'],
  portal_stop_check_failed: [],
  tp1_authority_refused: ['code'],
  tp1_startup_binding_refused: ['code', 'cause'],
  sdk_purchases_off_open_orders: ['paidUndelivered', 'handedOut', 'paused'],
  payment_handout_close_failed: ['operationId', 'cause'],
  payment_close_unavailable: ['cause'],
  payment_close_refused: ['step', 'cause'],
  payment_close_unresolved: ['operationId', 'errorCode'],
  returned_payment_found: [],
  signed_relay_unavailable: ['cause'],
  signed_relay_admission_unavailable: ['code'],
  switch_on_close_failed: ['step', 'cause'],
  native_evidence_close_failed: ['cause'],
  session_source_close_failed: ['cause'],
  stop_file_stopped: ['path', 'cause'],
  stop_suspension_marker_failed: ['path', 'code'],
  stop_suspension_marker_clear_failed: ['path', 'code'],
  stop_suspension_commit_failed: ['code'],
  purchase_recovery_readback: ['operationId', 'state', 'outcome'],
  purchase_delivery_recheck_failed: ['operationId', 'cause'],
  stop_suspension_general_delete_failed: ['code'],
  purchase_recovery_lane_unreadable: ['operationId', 'code'],
  purchase_recovery_close_failed: ['operationId', 'cause'],
  purchase_restart_delivery_failed: ['operationId', 'cause'],
  purchase_restart_readback: ['operationId', 'outcome'],
  purchase_restart_readback_left: ['left'],
  purchase_restart_readback_failed: ['cause'],
  purchase_restart_readback_close_failed: ['cause'],
  buyer_funds_read_failed: ['kind', 'errorCode', 'message'],
  delivery_deadline_purchase_check_failed: ['operationId'],
  delivery_deadline_sweep_failed: [],
  purchase_timeline: ['purchaseId', 'jobId', 'steps'],
  purchase_step: PURCHASE_STEP_FIELDS,
  listening: ['host', 'port', 'mcp', 'authMode'],
  shutdown: ['signal'],
  shutdown_error: ['message'],
});
/** The keys read from an object, or from each object of an array, that a listed field holds. */
export const LOG_NESTED_FIELDS = Object.freeze({
  'wallet_journal_warning.history': ['rows', 'bytes', 'freeRows', 'freeBytes', 'percent'],
  'wallet_journal_warning.native': ['rows', 'bytes', 'freeRows', 'freeBytes', 'percent'],
  'wallet_journal_warning.reserved': ['historyRows', 'historyBytes', 'nativeRows', 'nativeBytes'],
  'purchase_timeline.steps': PURCHASE_STEP_FIELDS.filter((key) => key !== 'purchaseId' && key !== 'jobId'),
  'purchase_recovery_readback.outcome': ['status', 'stage', 'delivery', 'laneStage', 'finished', 'operationEvents', 'deliveryEvents', 'truncated'],
});
/** A purchase held at startup is logged under its refusal code, with the purchase's id. */
export const LOG_CODE_EVENTS = Object.freeze({ codes: /^(?:not_found|invalid_request|(?:recovery|tp1)_[a-z0-9_]{1,59})$/, keys: ['operationId'] });

const EVENT_KEYS = new Map(Object.entries(LOG_EVENT_FIELDS)), NESTED_KEYS = new Map(Object.entries(LOG_NESTED_FIELDS));

// `room.left` is how many values this line may still read.
function clean(value, keys, depth, room) {
  if (typeof value === 'string') return displayText(value, LOG_STRING_MAX);
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value !== 'object' || depth > LOG_DEPTH_MAX) return LOG_NOT_LOGGED;
  if (!Array.isArray(value)) return keys ? pick(value, keys, () => null, depth, room) : LOG_NOT_LOGGED;
  if (room.left <= 0) return ['…'];
  room.left -= 1;
  let length;
  try { length = Object.getOwnPropertyDescriptor(value, 'length')?.value; }
  catch { return LOG_NOT_LOGGED; }
  if (!Number.isSafeInteger(length) || length < 0) return LOG_NOT_LOGGED;
  const out = [];
  for (let i = 0; i < length; i++) {
    if (i === LOG_ENTRIES_MAX || room.left <= 0) return [...out, '…'];
    out.push(member(value, i, keys, depth, room) ?? null);
  }
  return out;
}

// An accessor is never called. A missing or undefined member is left out.
function member(owner, key, keys, depth, room) {
  room.left -= 1;
  try {
    const found = Object.getOwnPropertyDescriptor(owner, key);
    if (!found || ('value' in found && found.value === undefined)) return undefined;
    return 'value' in found ? clean(found.value, keys, depth + 1, room) : LOG_NOT_LOGGED;
  } catch {
    return LOG_NOT_LOGGED;
  }
}

function pick(owner, keys, nested, depth, room) {
  const out = {};
  const refusal = depth === 0 && keys.includes('code');
  for (const key of keys) {
    // A startup refusal carries both its own code and the cause of the binding decision.
    const name = refusal && key === 'code' ? 'cause' : refusal && key === 'cause' ? 'startupCause' : key;
    if (SENSITIVE.test(name)) continue;
    if (room.left <= 0) {
      out[name] = '…';
      break;
    }
    const value = member(owner, key, nested(key), depth, room);
    if (value === undefined) continue;
    const plain = value === null || typeof value === 'number' || (typeof value === 'string' && ERROR_CODE.test(value));
    out[name] = name === 'errorCode' && !plain ? LOG_NOT_LOGGED : value;
  }
  return out;
}

/** Returns the listed fields of `event`, cleaned and bounded. No key of `fields` is enumerated. An event that is no text has none. */
export function scrubFields(fields, event) {
  if (typeof event !== 'string') return { fields: LOG_NOT_LOGGED };
  const keys = EVENT_KEYS.get(event) ?? (LOG_CODE_EVENTS.codes.test(event) ? LOG_CODE_EVENTS.keys : null);
  if (!keys) return { fields: LOG_NOT_LOGGED };
  if (fields === null || typeof fields !== 'object') return {};
  try {
    if (Array.isArray(fields)) return {};
  } catch {
    return {};
  }
  return pick(fields, keys, (key) => NESTED_KEYS.get(`${event}.${key}`), 0, { left: LOG_VALUES_MAX });
}
