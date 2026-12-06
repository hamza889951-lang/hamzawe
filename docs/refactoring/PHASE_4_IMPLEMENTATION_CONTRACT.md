# Phase 4 — Frozen Implementation Contract

**Status: FROZEN FOR IMPLEMENTATION**  
**Audit:** `PHASE_4_ARCHITECTURE_AUDIT.md`  
**Contract freeze commit:** `28f632b1deddf8eb06687a7b34afabeceb13777c`  
**Implementation baseline:** `84e9c5f6cce037e91876efb2f2446b78dcd16a15`  
**PR:** #105 — OPEN / DRAFT / NOT MERGED

This contract authorizes only the scoped Phase 4 implementation below. It does not authorize merge, deployment, Apps Script/clasp operations, production data access, or external configuration changes.

## 1. Objective

Consolidate reminder presentation preparation so each reminder candidate calculates its presentation once from one explicit Settings snapshot, rather than independently recalculating bus/work-start values for the message and delivery options.

The expected structural reduction is from six Settings reads and two bus calculations per candidate to one Settings snapshot read per non-empty collection batch and one bus calculation per candidate. No runtime speedup or quota reduction percentage is promised.

## 2. Frozen design

1. `ReminderService.collectPendingReminders()` remains the existing candidate discovery boundary.
2. Preserve the current candidate query, eligibility filters, and Result-based read failure behavior.
3. If there are no candidates, return an empty successful job list without reading Settings.
4. If candidates exist, obtain one explicit Settings snapshot using `SettingsRepository.getSettingsResult()`.
5. Build one presentation context per candidate from:
   - the slot's existing date display,
   - one bus-number calculation,
   - one clinic work-start display calculation,
   - the Settings snapshot read for this batch.
6. Render both patient message and delivery options from the same context. Do not call the bus calculator or Settings repository independently from both renderers.
7. Extend `BusNumberCalculator.fromSlot(slot, settingsSnapshot)` with an optional second argument. Existing one-argument call sites retain their current behavior. When supplied, use `SettingsRepository.getSlotDurationInfo(settingsSnapshot)` as the sole duration-resolution source; preserve configured and default-fallback semantics.
8. A failed Settings snapshot or invalid/missing work-start preserves the existing safe fallback: no bus number in patient presentation, `REMINDER_NO_BUS` delivery options, and no exact slot time exposure.
9. Do not retain the snapshot beyond the current collection invocation. No module/global cache.

## 3. Expected files

Primary:
- `Reminderservice.js`
- `BusNumberCalculator.js`
- `tests/ReminderServiceReliability.test.js`

Documentation:
- `docs/refactoring/PHASE_4_ARCHITECTURE_AUDIT.md`
- `docs/refactoring/PHASE_4_IMPLEMENTATION_CONTRACT.md`
- `docs/refactoring/PHASE_4_IMPLEMENTATION_PROGRESS.md`

Other files may change only if a directly affected test fixture or workflow step demonstrably requires a narrow update. Any such change must be explained in progress documentation.

## 4. Responsibilities and interfaces

### ReminderService
- Owns candidate collection and reminder presentation preparation.
- Creates one batch-scoped Settings snapshot only when candidate rows exist.
- Creates one internal presentation context per candidate.
- Keeps rendering helpers deterministic with respect to the supplied context.
- Does not own slot lifecycle, locking, provider delivery, or persistence semantics.

### BusNumberCalculator
- Remains the source of truth for bus-number arithmetic and compatibility parsing.
- Accepts an optional explicit Settings row for this call only.
- Does not store the row or mutate shared state.
- Preserves all existing one-argument callers.

### SettingsRepository
- No behavior change.
- `getSettingsResult()` supplies the batch snapshot.
- `getSlotDurationInfo(settingsSnapshot)` remains the source of configured/default duration resolution.

## 5. Frozen invariants

The following must remain unchanged:

- Candidate filters: CONFIRMED status, operational availability, unsent marker, valid future sort_key, and configured lead window.
- Result-based candidate read failure propagation.
- Fresh `findByIdResult()` revalidation immediately before each provider send.
- Revalidation checks for current status, operational availability, Reminder_sent, and valid recipient phone.
- Existing provider send function signature and delivery policy.
- Existing send-before-`Reminder_sent` persistence ordering.
- `ReminderService.markReminderSent()` and `SlotRepository.atomicUpdate()` behavior.
- Failure counting, partial failure Result codes/details, sanitized logging behavior, and continue-processing behavior for later jobs.
- Existing patient wording policy: date + bus/work-start when derivable; never expose exact appointment slot time.
- Existing `REMINDER` / `REMINDER_NO_BUS` delivery option kinds and button payloads.
- Scheduler order and Scheduler/UserLock behavior.
- Booking, B6, Recovery Audit, Calendar, slot state machine, double-booking protection, Conversations, WhatsApp and Telegram boundaries.

## 6. Error behavior

- Candidate query failure: return the original failed Result; do not interpret as no reminders.
- Settings snapshot failure: do not throw or falsely report a preparation success with a bus number. Prepare all candidates using the existing safe no-bus fallback.
- Invalid work_start: use the same no-bus fallback.
- Bus calculation failure for one candidate: only that candidate uses no-bus fallback; it must not expose `slot.time`.
- Unexpected preparation exception: return `REMINDER_CANDIDATE_PREPARATION_FAILED` with bounded existing error detail, consistent with the current contract.
- No send or marker mutation occurs during collection/preparation.

## 7. Freshness and concurrency

- The Settings row is a presentation snapshot scoped to one collection invocation; it is not booking authority.
- Availability candidate rows remain advisory.
- Fresh per-slot revalidation immediately before send is mandatory and must not be removed or replaced with the batch snapshot.
- No LockService change, lock expansion, lock nesting, lease, reservation, or concurrency protocol is introduced.
- The existing send/marker race remains documented and explicitly outside this contract.

## 8. Tests

Add or update focused tests proving:

1. Empty candidate set returns no jobs and performs no Settings snapshot read.
2. Non-empty batch performs exactly one Settings snapshot read, regardless of candidate count.
3. Each candidate performs exactly one bus calculation.
4. Message and delivery options use the same per-candidate presentation context.
5. Configured slot duration and `getSlotDurationInfo()` default fallback preserve existing bus calculation behavior.
6. Settings read failure uses no-bus fallback without failing the whole candidate collection.
7. Invalid work_start and bus calculation failure use safe no-bus fallback.
8. Exact slot time is absent from message and template parameters.
9. Candidate query failure, send failure, thrown send, marker failure, and per-slot fresh revalidation behavior remain unchanged.
10. Existing one-argument `BusNumberCalculator.fromSlot(slot)` compatibility remains covered by the relevant existing suite or a focused test.

Run:
- `node --check Reminderservice.js`
- `node --check BusNumberCalculator.js`
- `node --check tests/ReminderServiceReliability.test.js`
- `node tests/ReminderServiceReliability.test.js`
- all targeted affected tests
- all `tests/Hardening*.test.js` through the authoritative Hardening Regression workflow.

Tests with mocks prove application contract and deterministic call counts only; they do not prove live Apps Script locks, Google Sheets behavior, provider acceptance, or exactly-once delivery.

## 9. Acceptance criteria

- One Settings read per non-empty reminder collection batch.
- One bus calculation per candidate.
- Message and delivery options share the same presentation context.
- Existing one-argument calculator API is compatible.
- All no-bus and invalid-data paths are patient-safe and behaviorally compatible.
- No exact appointment time leaks.
- No change to eligibility, freshness, send, marker, retry, lock, or Scheduler semantics.
- Focused tests and full Hardening Regression pass on the exact final implementation SHA.
- Progress documentation records actual files, tests, CI run ID/SHA, and residual debt.

## 10. Explicitly excluded debt

The following remain open and must not be marked closed by Phase 4:

- Reminder duplicate-send risk after provider acceptance followed by marker persistence failure.
- No provider exactly-once/idempotency guarantee.
- Per-candidate Availability fresh-read cost.
- Sheets multi-range non-atomicity.
- Calendar/Sheets non-atomic external-effect recovery limits.
- Doctor UX global ScriptLock contention and absence of live parallel Apps Script tests.
- Telegram exactly-once limitations.
- Any untested live Apps Script, Sheets, Calendar, WhatsApp, Telegram, Worker, Meta, or Hub behavior.

## 11. Stop conditions

Stop and report before changing code if implementation requires:
- a Reminder_sent schema or lifecycle change;
- a new lock, lease, cache, durable outbox, retry policy, or provider idempotency contract;
- changes to booking/Calendar/B6/Recovery Audit semantics;
- production resources, external integrations, secrets, webhooks, Apps Script/clasp, or deployment;
- a breaking change to existing BusNumberCalculator call sites.

## 12. Authorization

The Phase 4 implementation is authorized within this frozen scope. Routine implementation, focused tests, documentation updates, commits, and CI runs may proceed without further approval. No merge or production-side action is authorized.
