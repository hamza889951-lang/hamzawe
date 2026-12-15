# HAMZAWE Performance Optimization — Phase Status Ledger

Last updated: 2026-12-15
Master contract: HAMZAWE Performance Optimization Contract r3
Historical baseline: `main @ 91bf7c1938501980a81cc76af12ae5e4c2aa9f09`

## Owner authorization

- Repository execution authorization: RECORDED — see [OWNER_AUTHORIZATION_2026-12-15.md](./OWNER_AUTHORIZATION_2026-12-15.md).
- Repository branch/commit/push/PR actions and PR merges after applicable review and verification gates pass are authorized for the approved r3 task. Checks must not be bypassed and force-merges are not authorized.
- Production deployment, `clasp push`, production data mutation, secrets/environment changes, trigger changes, and live production tests remain unauthorized.

## G0 — Baseline Freeze

**Status: IN_PROGRESS — NOT PASSED**

| Requirement | Evidence / status |
|---|---|
| Main HEAD | VERIFIED: `91bf7c1938501980a81cc76af12ae5e4c2aa9f09`, matches r3 historical baseline. |
| Latest main commit | VERIFIED: merge PR #116, dated 2026-12-12. |
| Repository permission | VERIFIED: linked GitHub identity has admin/maintain/push permissions. |
| Open PR inventory | VERIFIED on 2026-12-15: 11 open PRs including this PR #117; #117, #96, #88, #80, #77, #68, #63, #62, #60, #53, #52. |
| CI baseline | VERIFIED: Hardening Regression run #1840 passed on the baseline SHA using Node 20.20.2 and `TZ=Asia/Baghdad`. Fresh full Hardening Regression run #1845 passed on the execution branch SHA `63b535a5f7efac5c1d641821c2e15c1b35c2d4c4` on Node 20.20.2 and Node 22.23.5, both with `TZ=Asia/Baghdad`; targeted suites, full `Hardening*.test.js` loop, and Cloudflare WhatsApp Worker unit test completed successfully. |
| M4F/M4G baseline | VERIFIED from run #1840: HardeningM4F 103/103 and HardeningM4G 62/62 passed. Earlier failures must not be attributed to current code without reproduction. |
| Node 20 full suite | VERIFIED by GitHub Actions run #1845 on Node 20.20.2; this is a CI run, not a local run. |
| Node 22 full suite | VERIFIED by GitHub Actions run #1845 on Node 22.23.5; this is a CI run, not a local run. |
| SYSTEM_LOG claim-failure review | VERIFIED within the supplied Clinic B (6).pdf staging export: no text matches for `WEBHOOK_CLAIM_FAILED`, `TELEGRAM_CLAIM_FAILED`, or `LOCK_TIMEOUT` in the exported SYSTEM_LOG. The visible log window spans 2026-11-08 through 2026-12-14. This is zero observed in that export only; it does not prove absence outside that retention/export window. Other parse/identity/send errors are present and are not claim failures. |
| Triggers | OWNER-REPORTED: one Scheduler trigger at 01:00 and one Retention trigger at 02:00 (Asia/Baghdad assumed from the owner context); not independently inspected in Apps Script UI. |
| AttendanceAudit | OWNER-REPORTED: sheet is empty; absence of data rows in the export is expected. Do not classify as missing. |
| Apps Script deployment | OWNER-REPORTED: latest main was synchronized and deployed as latest Apps Script version. Deployment version/ID was not independently inspected. |
| Sheet row counts | PARTIAL / staging export: approximately Availability 1,670 rows, SYSTEM_LOG 380 rows, Settings one data row, AttendanceAudit empty; Availability horizon about 47 days. AttendanceAudit emptiness is also OWNER-REPORTED. These are export observations, not production measurements; no fresh live count was taken. |
| B0 L1 operation counters | VERIFIED: probe self-test and `HardeningPerfP1Probes.test.js` passed in CI run #1868 on Node 20 and Node 22. No staging samples captured yet. |
| B0 L2/L3 latency | PENDING: no fresh valid baseline windows captured; probe guide keeps Apps Script Executions (L2) and user send-to-reply (L3) separate. |
| P1-O decision | NOT APPROVED. It remains excluded unless the owner separately authorizes it in writing. |
| Phase Status Ledger | CREATED and maintained in `docs/performance/PHASE_STATUS_LEDGER.md`. |

### G0 exit criteria still outstanding

1. ~~Run the complete relevant `tests/` suite on Node 20 and Node 22 with `TZ=Asia/Baghdad`.~~ Passed in CI #1845/#1846 and again post-merge in #1855; current probe PR CI #1868 also passed both runtimes.
2. ~~Complete the claim-failure inspection against the available staging export.~~ No matching claim-failure or `LOCK_TIMEOUT` strings found in the supplied export's 2026-11-08..2026-12-14 SYSTEM_LOG window; limitation is recorded above.
3. Capture fresh staging B0 sheet sizes, deterministic L1 counters using `diagnostics/PerfProbes.js`, and valid L2/L3 timing windows for scenarios S1-S6 (per applicable channel, cold/warm, n≥30), clearly separated from production. Probe code and guide merged in PR #118 (`0f6df53e437a729c2fcb1be3677e59248ac05c4b`); Hardening Regression #1870 passed on Node 20 and Node 22. The diagnostic file is repository code only and has not been synced/deployed to Apps Script; no staging samples have been captured.
4. Directly verify Apps Script Triggers and deployment Version/ID; the owner reports two triggers and the latest deployment, but direct Apps Script UI evidence remains absent.
5. Refresh the open PR/CI inventory and verify branch protection/workflow configuration immediately before Phase 1.

G0 remains IN_PROGRESS until items 3–5 are evidenced. No P1 implementation starts before G0 passes.

## Phase 1

### B0 probe preparation (precondition work; not a performance optimization)

- Branch: `perf/p1-a-sheets-io`; PR #118 MERGED at `0f6df53e437a729c2fcb1be3677e59248ac05c4b`.
- Added `diagnostics/PerfProbes.js`: explicit callback-only, invocation-local counters; no automatic entrypoint wiring, persistence, Sheets writes, log writes, or patient-data capture.
- Added `tests/HardeningPerfP1Probes.test.js` and a Node 20/22 CI step.
- Added `docs/performance/B0_PROBE_GUIDE.md` documenting the six scenarios, safe/unsafe operational cautions, sample metadata, L1/L2/L3 separation, and interpretation limits.
- This preparation does not start P1-A. PR #118 CI #1870 passed Node 20 and Node 22. The probe has not been synced/deployed or executed on Apps Script staging. G0 remains IN_PROGRESS until B0 evidence and direct Apps Script deployment/trigger verification are complete.


| Workstream | Status | Proposed branch | Gate |
|---|---|---|---|
| P1-A — GoogleSheets I/O | NOT_STARTED | `perf/p1-a-sheets-io` | G0 passed; acceptance counters and string-persistence regressions |
| P1-B — execution-local memoization | NOT_STARTED | `perf/p1-b-sheet-memo` | G0 passed; invalidation and call-count proof |
| P1-C — claim cleanup snapshot | BLOCKED_ON_MEASUREMENT | `perf/p1-c-claim` | Only if measured `getProperties` P50 is at least 50 ms |
| P1-D — execution-local Settings snapshot | NOT_STARTED | `perf/p1-d-settings-memo` | G0 passed; execution-local isolation and call-count proof |
| P1-O — phase timing | NOT_APPROVED | — | Separate written approval required |

## Phase 2

| Workstream | Status | Proposed branch | Gate |
|---|---|---|---|
| P2-A — SYSTEM_LOG | BLOCKED_ON_G1; A3 DEFAULT | `perf/p2-a-log` | Keep START/END; A2 requires G1, separate timing evidence, and explicit approval |
| P2-B — TBC Hub | NOT_STARTED | `perf/p2-b-hub` | G0 passed; TBC command export/import and staging E2E |
| P2-C — lock/trigger inventory | NOT_STARTED | `perf/p2-c-inventory` | Inventory/documentation only; no operational changes |

## Explicitly out of scope

- P1-E, P1-F, R1, and any retention/PII policy change.
- Any change to booking, confirmation, cancellation, rescheduling, ownership, idempotency, lock semantics, channel parity, or sheet schemas.
- New database/storage, shared cache, production data edits, trigger changes, secrets/environment changes, `clasp push`, Apps Script/Worker deployment, or live production tests.
