# Purchase report evidence: upgrade

The `purchase_wallet_reports` and `stop_suspensions` tables came under schema version 3 with no migration. The schema version is
now 5. An earlier data file with an open purchase is refused with `unsupported_state_schema_version` and not changed. Keep it with
its wallet journal, and finish its open purchases with the earlier build first. One without an open purchase is set aside: accounts, wallet links and saved one-time keys start anew, the wallet journal stays in use, and the old file is kept under its new name (see [the upgrade steps](agreement-create-delivery.md#upgrade)).
