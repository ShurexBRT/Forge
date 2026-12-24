# FOR-10 — Historical migration reconciliation

The 13 version/name pairs recorded in the Forge database supersede the incomplete five-file repository draft. The baseline provenance and SHA-256 checksums are in `qa/forge-migration-baseline.json`; the exact historical statements remain in the owner's private evidence archive.

- Restored the eight missing migration names and corrected the three historical timestamps from the live ledger.
- Replaced the repository variants with recorded schema statements.
- Two public-source migrations deliberately omit environment-specific existing-project direction, membership specialization and workspace-context backfills. These are data-only historical operations; existing production records are untouched. Generic agent-role initialization is retained. Never treat the public source checksums as exact copies of those two historical statements.
- Retired the obsolete standalone v0.2 schema draft.

## Verification

The GitHub Actions database replay uses PostgreSQL 17.6 (same major/version as the captured server) in a fresh disposable service. The test checks canonical migration file checksums, builds the baseline, compares seven catalog fingerprints (tables/RLS, columns/defaults, constraints, policies, indexes, functions, triggers), and checks generic registry initialization and lease/blocker invariants. Auth dependencies are a minimal local fixture; this is not a full Supabase Auth/PostgREST or live Gateway test. No production URL, token or credential is used. A catalog mismatch is a failing test, not grounds to silently rewrite the expected fingerprint.

For file validation only: `python3 qa/forge-migration-replay.py --check-files-only`.

## Existing production

Do not run a migration reset, history repair, reapply the historical backfills, or execute these files on the linked production database. The expected safe path is read-only migration-list/catalog comparison, independent review of any actual drift, a backup and a reviewed forward-only migration if needed. The canonical versions are already in the existing history; renaming repository files does not itself justify changing that history. An owner-approved release plan and independently verified disposable replay are required before production work. No production data restoration is part of FOR-10.
