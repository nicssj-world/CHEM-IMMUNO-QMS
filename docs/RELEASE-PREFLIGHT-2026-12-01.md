# Final preflight — zero-stock counts / PO

**READY FOR PRODUCTION APPROVAL** — approval requested for the selected release procedure below, not for replaying historical migrations. No Production writes, merge, preview or deployment performed.

## 1. Four tasks

All four implemented tasks are ready. Existing evidence remains valid: unit 271/271, build/typecheck/lint, focused DB and concurrency checks, real browser 2/2, actual PDFs and workbook readback. No application code changed in this follow-up; no reason to rerun those suites. Physical iPhone, Excel GUI and unrelated Storage browser coverage remain NOT RUN, not automatic blockers.

`origin/main` and latest successful Production deployment `8100790611` both remain `ce8737f69763ba7f7143bf64bb68ffe1b6c89b9e`. The feature branch still contains that base; no newer main changes conflict.

## 2. Baseline failures

[All 23 failure IDs, including parent failures and both Morning Talk parameterizations](evidence/2026-12-01/release-preflight/all-23-failure-ids.json) match as a multiset, not merely a count. Original logs and the previous comparison are retained. There are 16 failing leaf executions plus 7 failing parent executions, not 23 independent defects. No new observed regression; this is not a claim of exhaustive regression coverage.

| Failure IDs / source | Classification and release disposition |
|---|---|
| `core`: FEFO override; two interleaved over-issue sessions | Expired fixtures (`2026-10-10`, `2026-11-10`). Current expiry guard correctly rejects before reaching the intended checks. The old concurrency scenario is consequently unexercised, not a demonstrated over-issue defect. New count locks, concurrent finalize/create, receipt-driven recounts passed separately. Known test debt. |
| `locations`; `product-default-location` | Test environment/schema assembly omits later issue prerequisites while applying the shared-location issue migration. Tests stop before domain assertions. Full-schema count/default-location scopes passed. Known setup debt. |
| `environment`: Phase 1 config, range/idempotency/RLS, schedule/correction, two connections, completion | Stale fixtures/contracts: shared-location migration intentionally stopped configuring environment ranges through location creation (`ci_create_location_v2` comment: monitoring managed centrally). Missing config causes empty status/`CI_ENV_NOT_MONITORED_LOCATION`, then dependent assertions fail. Outside this release; not evidence of an RLS or concurrent stock failure. Known test debt. |
| Morning Talk security catalog twice; security-boundary catalog | Real architectural hardening debt: 15 existing public SECURITY DEFINER functions violate the strict catalog rule. Fourteen are fixed-search-path forwarders to guarded implementations; the actor lookup directly filters `can_read`. No anon/PUBLIC execute grants on these functions. New RPCs use invoker wrappers. Existing role-specific functional tests and new authorization tests remain valid. Not an established authorization bypass; retain hardening issue, do not weaken assertions. |
| `phase2`: manual ROP; 90-day ROP | Stale expectations: legacy `manual_rop_packs` now stores base-stock units, not pack multiplier. First assertion expects 6 instead of current 3 and stops before switching settings to automatic; dependent test then retains manual mode. PO uses saved metrics under current units. Known contract/fixture debt. |
| `vendor-evaluation`: unapproved-policy/no-data test | Test expects no policy for FY−1, but seeded approved policy covers it; failure occurs at first draft assertion, before finalize/no-data checks. Unrelated policy fixture debt. |
| `core`: receipt reversal restores receiving capacity | **Real existing functional defect**: confirm-receipt sums raw receipt lines, unlike the net-of-reversals progress view. Re-receipt is refused with `CI_RECEIPT_EXCEEDS_INVOICE`. Fails closed; no excess receipt or ledger write commits. Known issue for a separate receiving fix. New count adjustment does not call this capacity calculation; tested ordinary receipts during counts pass. Do not describe this as fixture failure or claim reversal workflow passes. |

Parent failures propagate the leaf failures above. No tests were deleted, skipped, weakened, or modified in this follow-up.

## 3. Migration reconciliation

Read-only audit of `nivlnbaveanoawfbrmzz`: 770 columns, 505 constraints, 63 policies, 55 triggers, 312 function definitions and all public `ci_*` view definitions match a disposable baseline reconstructed from the repository. Table RLS flags match. The two new migrations are absent from Production, as intended. Required count v2, LOT uniqueness/FKs, shared-location mapping, PO, signer tables and save/finalize contracts are present.

Historical version mappings (repo → live ledger):

- `202610150001` → `20261015045954` (actors); live additionally records `20261015050016` for privileges already represented in the resulting repo schema.
- `202610150002` → `20261015053603` (ROP).
- `202610220001` → `20261022085351`; `202610220002` → `20261022091650`.
- `20261029140000` → `20261029065717` (shared-location issue groups).
- `20261127095000` → `20261127025824` (seller confirmation).
- `20261126090000`, `20261126100000`, `20261126110000` have no ledger rows, but their tables, constraints, policies, triggers, views and function bodies are installed and match. **Do not apply them again.**

ACL reconciliation is not a blanket match: 73 relation ACLs and 98 function ACLs differ. Function differences are additional hosted `service_role` grants only. Some hosted relations also have broader anon/authenticated grants, including signatures and count headers. The relevant tables have SELECT-only scoped RLS; views use `security_invoker=true`. Disposable replay with these broader table grants confirmed outsider/anon signature reads return no rows and outsider UPDATE changes no rows. No new direct-write policy or arbitrary-SQL RPC is introduced. Preserve this as ACL-hardening debt; TRUNCATE privileges are not protected by RLS and must not be treated as safe for a principal with direct SQL access. App clients have no direct SQL/TRUNCATE endpoint. This approval covers the existing session-bound Data API threat model, not granting database credentials to app users.

The safe release path **does not edit historical ledger rows or filenames**. Keep the audited mismatch manifest and apply only the two genuinely absent migrations. Future historical normalization requires its own approved, evidence-based change; `db push` remains unsafe until then.

[Catalog/ACL result and migration SHA-256 values](evidence/2026-12-01/release-preflight/catalog-result.json) · [transactional apply/rollback rehearsal](evidence/2026-12-01/release-preflight/dry-run.txt). The exact prepared psql script also passed on a disposable mirror and inserted exactly two new ledger rows. No Production dry-run DDL was executed: rehearsal was local, based on the read-only matched schema and mirrored broad grants.

## 4. Remaining Production blockers

No unresolved release-specific stock-integrity, authorization, signature-snapshot or transaction-safety blocker was found in this review. Known issues above remain open; they are not silently marked passing. Explicit Owner approval is still required for all Production mutation/merge/deployment.

## 5. Commit

Implementation: `7beb46d403c21c0f99436743a5a8489f7dcd0bff`. This follow-up commits only the preflight, audit evidence and prepared selected-migration procedure; final handoff supplies its SHA.

## 6. Approved execution sequence (not executed)

1. Confirm Owner approval, target URL/ref `nivlnbaveanoawfbrmzz`, production SHA and main still match this preflight. Back up public/ci_private schemas, relevant data and migration ledger; record hashes and recovery access. Verify the two migration hashes against the catalog manifest.
2. Use `docs/releases/apply-20261201.psql` via psql with explicit `-v OWNER_APPROVED=true`, only after approval. It checks baseline create/finalize/save fingerprints, refuses partial/already-applied states, takes a release advisory lock, applies `20261201100000` then `20261201110000`, and appends only those two exact versions to the ledger in the **same transaction**, then reloads PostgREST schema. Historical entries are untouched. Any error rolls back; investigate rather than force or replay.
3. Verify new table RLS/grants, invoker wrappers, signature consent wrapper/trigger, two new ledger entries and unchanged old evidence/ledger quantities. Do not create fake Production stock/POs for testing.
4. Merge the reviewed branch and deploy that exact merged SHA to Production only. No Preview. Deploy promptly after DB change; avoid starting new count rounds during the handoff. Old-app confirmations without intent remain unsigned.
5. Smoke: login, old rounds, old unsigned PO, authorized PDF/Excel; check actual next count/PO workflows on genuine work. Unauthorized requests must remain denied.
6. On failure stop rollout. Roll back app traffic to prior SHA, keep additive tables/signature evidence and ledger rows; do not drop/reverse stock. Do not finish new-format rounds from the old UI. Use an approved forward repair if needed. A failed migration transaction needs no partial-schema cleanup.
