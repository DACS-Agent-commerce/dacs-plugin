# Purchase report evidence: upgrade

The `purchase_wallet_reports` and `stop_suspensions` tables are added under schema version 3 with no migration. A version 3 data file
written by an earlier build lacks them and is refused with `purchase_state_schema_mismatch`. This pre-release build needs a fresh data
directory; the earlier file is not changed.
