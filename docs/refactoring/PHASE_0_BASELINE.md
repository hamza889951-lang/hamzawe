# HAMZAWE Refactoring Baseline — Phase 0

**Baseline ref:** `main`  
**Baseline commit:** `60823504cca78412169b411084c01d7c7448425d`  
**Branch for the authorized refactoring:** `refactor/operation-centric-cleanup`  
**Baseline captured:** 2026-12-04

## Scope and evidence

This baseline was captured from the GitHub repository tree, source files, project constitution, and Actions status. No production spreadsheet, Script Properties, Cloudflare secrets, or live Apps Script deployment was accessed or changed.

| Measure | Baseline |
|---|---:|
| Tracked repository files | 185 |
| Production JavaScript source files (excluding tests and gateway) | 83 |
| JavaScript test files under `tests/` | 64 |
| Additional Cloudflare Worker test | 1 |
| Main CI workflows on baseline commit | 2 successful |
| Package scripts | Worker test and Worker syntax check only |

The two successful workflows on the baseline commit are **Hardening Regression** and **Validate Cloudflare Workers**. The package manifest does not expose a generic `test` script; the regression workflow is the authoritative repository test entry point.

## Governance constraints verified

- `PROJECT_CONSTITUTION.txt` is the source of truth (CAS-014).
- CAS-001..003: infrastructure isolation and dependency direction.
- CAS-004: `StateMachine` owns slot-state transitions.
- CAS-008: Result-based business operation contracts.
- CAS-009: `Clock.now()` is the current-time source.
- CAS-010: Router is the single dispatch entry point.
- CAS-012: avoid unmeasured caching/performance complexity.
- ADR-006: Sheets/Calendar partial failure is not an atomic transaction.
- ADR-013..015: service boundaries and command extraction rules.
- ADR-017: best-effort background operations.
- ADR-018: owner validation before atomic slot mutation.
- ADR-019: SlotSelection owns slot-choice policy.
- ADR-020: Scheduler orchestrates job order.
- ADR-023: webhook idempotency.

No refactoring may weaken these contracts. Any proposed constitutional change must be explicitly reconciled with the owner-approved architecture and documented; code must not silently override the constitution.

## Existing active PRs observed

At baseline capture, the following PRs were open against `main`: #96, #88, #80, #77, #68, #63, #62, #60, #53, and #52. They are not part of this refactoring branch. In particular, PR #96 is an isolated Telegram direct-ingress POC and must not be merged or used to replace the approved Worker-mediated Telegram Hub path as part of this work.

## Initial code observations (static, not runtime measurements)

1. `Infrastructure/GoogleSheets.js` already has point reads and batch helpers, but `updateRowByColumn()` currently issues one `setValue()` per changed field. It also applies text formatting per string field. This is a concrete candidate for reducing write calls while preserving unrelated cells and formulas.
2. `GoogleSheets.updateBatch()` reads the data range once, but writes each matched row separately. Consecutive target rows may be written as contiguous ranges; non-consecutive rows must remain separate ranges unless a supported API safely batches them.
3. `Repositories/SlotRepository.js` uses fresh point reads and a script-wide lock for atomic slot updates. These are safety mechanisms, not removable overhead. `cleanupExpiredReservation()` has its own lock and fresh read; any bulk cleanup must preserve current-state revalidation and concurrency behavior.
4. `Application/MaintenanceService.js` obtains candidate rows then delegates per-row cleanup. This is a candidate for later operation-level optimization, but it must not be bulk-written from stale candidates.
5. `ConversationRepository.js` contains multiple session-specific contracts. Internal storage mechanics may be consolidated only while preserving the explicit field groups and domain-facing APIs.
6. The repository contains large application modules (including B6LifecycleService, PatientDisruptionService, MetricsService, DoctorControlInteractionService, and several schedule/report services). File size alone is not proof of poor design; each must be traced before splitting or merging.
7. Known governance notes in `PROJECT_CONTEXT.md` identify application-layer storage leaks in MaintenanceService, HealthCheckService, and Scheduler. These are recorded as existing debt and must be reconciled with CAS-002/003 before changing them.

## Baseline limitations

- No live Google Sheets or Google Calendar operation counts were available.
- No wall-clock benchmark from a deployed Apps Script runtime was performed.
- Static reference counts are not equivalent to runtime service calls.
- CI success does not prove live Meta, Telegram Hub, Apps Script deployment, or Google Calendar integration.
- Existing open PRs may change the main branch while this work proceeds; rebase/reconcile before integration.

## Phase 0 acceptance

- Baseline commit, branch, repository inventory, test inventory, workflow status, governance constraints, active PRs, and first optimization candidates are recorded.
- No production resources or secrets were changed.
- This document is the comparison baseline for subsequent phase reports.
