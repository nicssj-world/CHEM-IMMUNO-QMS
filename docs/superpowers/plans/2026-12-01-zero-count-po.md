# Zero-stock counts and purchase-order documents implementation plan

> Execute with superpowers:subagent-driven-development; keep all changes on one branch. The owner explicitly requested implementation without intermediate approvals.

**Goal:** Complete the four tasks from the supplied implementation prompt, preserving the inventory ledger and document authorization.

**Architecture:** New count rounds retain positive LOT/location lines and add one product-level zero check for each in-scope active product without stock. Found LOTs are recorded as count evidence, resolved under product locks, and posted through the existing movement ledger only on finalization. Purchase orders capture the authenticated confirmer and their signature on confirmation. PDF and Excel read only saved document snapshots.

**Tech stack:** Existing Next.js/React/TypeScript, Supabase PostgreSQL, browser print, ExcelJS.

**Spec:** User attachment `Pasted text.txt`, 2026-12-01 (four-task implementation prompt).

## Global constraints

- No production writes, production migrations, merge, preview deployment, staging environment, or deployment.
- No unrelated refactoring or changes to shared fonts/renderers.
- Preserve Thai copy/design system, mobile touch targets >=44px, partial counts, uncounted quantities, historical snapshots, RLS and warehouse access. No polling or extra reason fields.
- Base: `origin/main` at `ce8737f`; original checkout was clean on `codex/phase1-inventory` at `ceb6ff4`.

## Review focus

- Receipts during a zero-product count require a recount, including previously unseen LOTs.
- Multiple found LOTs reuse existing identities, validate expiry/location and never post stock before approval.
- Confirmation by someone other than a draft creator uses the confirmer's server-selected signature/name.
- Legacy ordered documents remain unsigned and unchanged; saved signatures survive account changes/deletion.
- Multi-page printing stays in normal document flow; Excel numeric/null/formula-looking values retain their types.

## Task 1: Zero-stock product checks

- [x] Add disposable PostgreSQL tests for active products without balance/history, all existing scopes, zero/positive/multiple found LOTs, resume/edit/partial completion, receipt conflicts, double approval, rollback, unauthorized calls, and old rounds.
- [x] Add an additive migration preserving the LOT/location constraints: product checks and found-LOT evidence, authorized invoker-wrapper RPCs, round creation/progress/finalization support.
- [x] Extend count data loading, creation preview and checklist with zero checks and conditional LOT/expiry/location fields; preserve autosave and search.
- [x] Run meaningful focused tests and review stock integrity.

## Task 2: Purchase-order layout

- [x] Scope the content-width fix to PO pages; retain sidebar and other modules.
- [x] Keep identifiers/dates/badges/actions whole, readable full long names and mobile cards; check 1920/1440/1366/768/390/430 widths.

## Task 3: PDF and signature

- [x] Reproduce the real print PDF at 21 lines; add print/pagination checks across requested line counts and long content.
- [x] Add an immutable confirmation signature/name/actor/time snapshot selected server-side from auth.uid(), leaving legacy documents unsigned; test authorization and account changes.
- [x] Inform users within the existing confirmation dialog, update account copy, render bounded aspect-preserving signatures and scoped normal print flow with summary and unbroken signature block. Old-app payloads remain unsigned until the new dialog sends explicit intent.

## Task 4: Excel export

- [x] Add failing workbook tests; implement ExcelJS export of saved positive lines only with the requested seven columns, numeric values, null ROP, full text, yellow quantity column, print settings and safe text.
- [x] Add an authorized export endpoint and responsive loading/error button next to print; exclude controls/signature from workbook/print.
- [x] Read actual workbook output back with ExcelJS and verify endpoint permissions/snapshot stability.

## Verification and release record

- [x] Run typecheck, lint, unit, disposable DB/concurrency, build, related browser tests, actual PDF visual QA and workbook verification. Record PASS/FAIL/NOT RUN honestly. Full DB gate retains the same 23 failures as the unchanged base; 13 new assertions pass.
- [x] Review the full diff; document changes, migrations/RLS, test evidence, production drift/preflight, migration-before-app order, post-deployment smoke and rollback. Preserve the branch locally; do not push or deploy.

Final evidence and release decision: `docs/RELEASE-2026-12-01-zero-stock-po.md`. Production release is NO-GO pending baseline gate disposition and migration-ledger reconciliation.
