# Purchase report evidence: upgrade

The `purchase_wallet_reports` and `stop_suspensions` tables came under schema version 3 with no migration. The schema version is
now 4, so a version 3 data file is refused with `unsupported_state_schema_version`. This pre-release build needs a fresh data
directory; the earlier file is not changed.
