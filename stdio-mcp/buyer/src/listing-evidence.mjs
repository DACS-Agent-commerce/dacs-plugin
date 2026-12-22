const CONTRACT_PROBLEMS = new Set([
  'revocation_missing', 'revocation_on_active_row', 'transaction_readiness_invalid',
  'revocation_member_invalid:sellerPrimaryClaim', 'revocation_member_invalid:listingId',
  'revocation_member_invalid:listingVersion', 'revocation_member_invalid:listingContentHash',
  'revocation_member_invalid:logicalAddress', 'revocation_member_invalid:markerAnchor',
  'revocation_member_invalid:markerContentHash', 'revocation_member_invalid:unknown',
]);

const DIRECTORY_CAUSES = new Set([
  'directory_origin_required', 'directory_origin_invalid', 'directory_origin_mismatch',
  'directory_timeout', 'directory_network_failed', 'directory_http_status', 'directory_redirect_refused',
  'directory_content_type_invalid', 'directory_encoding_invalid', 'directory_json_invalid',
  'directory_response_too_large', 'directory_list_oversize', 'directory_listing_not_found',
  'directory_listing_ambiguous', 'directory_response_invalid',
]);

/** Returns true only for the Listing anchor kind published by the Directory. */
export function isListingAnchorKind(kind) {
  return kind === 'storage-program';
}

/** Returns a safe refusal for a marked row, or null when the row has no mark. */
export function contractRefusal({ contractProblem }) {
  if (contractProblem === undefined) return null;
  return { reason: CONTRACT_PROBLEMS.has(contractProblem) ? contractProblem : 'directory_row_invalid' };
}

/** Returns one surface per match so the SDK judges every observation against its own clock. */
export function catalogSurfaces({ status, revocationBinding, catalogObservations }) {
  if (!Array.isArray(catalogObservations)) return [];
  return catalogObservations.map(time => {
    const surface = { kind: 'catalog', status };
    if (Number.isSafeInteger(time) && time >= 0) surface.catalogObservedAt = time;
    if (revocationBinding) surface.binding = revocationBinding;
    return surface;
  });
}

/** Returns only the Directory failure code and, for HTTP errors, a valid status. */
export function directoryCauseOf(error) {
  if (!(error instanceof Error) || !DIRECTORY_CAUSES.has(error.causeCode)) {
    return { directoryCause: 'directory_cause_unknown' };
  }
  const { causeCode: directoryCause, status } = error;
  if (directoryCause === 'directory_http_status' && Number.isInteger(status) && status >= 100 && status <= 599) {
    return { directoryCause, directoryStatus: status };
  }
  return { directoryCause };
}
