# Phase 2 — Business Operations Cleanup

**Status: COMPLETED — source review, scoped implementation, regression validation**
**Implementation validation commit:** 2b75ca7f3056af76ed466480ecb5fa67772232d1
**Hardening Regression run:** 47523916243 — completed / success
**PR:** #105 (open, draft, unmerged)

## 1. Scope and baseline

Phase 2 covers the operation-centric review of:

1. Booking.
2. Reservation confirmation.
3. Cancellation.
4. Patient rescheduling.
5. Patient disruption.
6. Expired reservation cleanup.
7. Reminders.
8. Doctor schedule management.
9. Attendance and reconciliation.

Cross-cutting boundaries reviewed: B6 Lifecycle, Recovery Audit, StateMachine, SlotRepository, GoogleSheets, Google Calendar, Scheduler, and the Availability writers.

Phase 0 baseline: `60823504cca78412169b411084c01d7c7448425d`.
Phase 1 remains closed in `PHASE_1_DATA_ACCESS.md`; no Phase 1 work was restarted.

The selected design remains Operation-Centric Pragmatic Architecture with moderate refactoring. No new Booking Engine, lifecycle, state machine, repository abstraction layer, or channel-specific booking path was introduced.

## 2. Implemented changes

### 2.1 Booking confirmation

In `Application/BookingService.js`, `confirmReservedSlot()` now reads Settings once before the atomic slot mutations and derives both clinic work-start presentation and slot duration from the same snapshot.

- Settings reads: 2 → 1.
- Settings reads inside atomic callbacks: 1 → 0.
- Atomic slot mutations: unchanged at 2.
- Calendar create calls: unchanged at 1.
- Owner validation, StateMachine transition, and calendar_event_id persistence remain in place.

Test: `tests/HardeningBookingConfirmationEfficiency.test.js`.

### 2.2 Confirmed patient rescheduling

In `Changeservice.js`, the confirmed-change path previously read Settings separately for clinic work-start display and slot duration. It now obtains one `getSettingsResult()` snapshot before reserving the replacement slot and derives both values from that snapshot.

- Settings reads: 2 → 1.
- The Settings read now occurs before replacement reservation/confirmation side effects.
- If Settings cannot be read or work_start is invalid, B6 records a no-effect rejection and releases lifecycle ownership; the command still returns failure. It does not report a successful change and does not reserve a replacement slot.
- Atomic slot mutations, B6 checkpoints, Calendar create/delete, calendar_event_id persistence, and old-slot release ordering are unchanged.

Tests: `tests/HardeningB6.test.js` (one-snapshot assertion and Settings-failure/no-replacement-side-effect case).

### 2.3 Expired reservation cleanup

The maintenance path is now operation-centric:

- `MaintenanceService.runCleanup()` delegates to `SlotRepository.cleanupExpiredReservations(nowMs)`.
- SlotRepository takes one fresh Availability snapshot inside the exclusive ScriptLock.
- It validates row numbers and slot identities, rejects duplicate slot_id values, evaluates expiry, and validates RESERVED → FREE through the existing StateMachine.
- It writes only the intended fields in four ordered stages:
  1. CLEAR_NON_OWNER_FIELDS: patient_name and reserved_until.
  2. CLEAR_OWNER_PHONE: phone.
  3. RELEASE_RESERVATION: status = FREE.
  4. CLEAR_EXPIRY_MARKER: reserved_until_unix.
- The phone remains the ownership lookup key until non-owner patient fields have cleared. FREE is not published before those fields are cleared.
- Partial failures return RESERVATION_CLEANUP_PARTIAL_WRITE with stage, candidateCount, completedRows, completedWrites, failedRange, and retryable.

### 2.4 Recovery of a stale expiry marker

A failure after RELEASE_RESERVATION but before CLEAR_EXPIRY_MARKER leaves a FREE row with stale reserved_until_unix. The next cleanup run now rediscovers FREE rows with a non-empty marker and clears that marker without re-entering the reservation lifecycle.

The recovery is idempotent:
- RESERVED rows retry the staged cleanup from the current fresh snapshot.
- FREE rows with a stale marker retry only marker cleanup.
- Already-clean FREE rows are ignored.
- No status transition is repeated for a row already FREE.

The repository result reports `staleExpiryMarkersCleared`; MaintenanceService surfaces the count.

### 2.5 Legacy single-slot cleanup compatibility

The existing public method `cleanupExpiredReservation(slotId, nowMs)` was retained because tests and compatibility paths consume it.

It no longer maintains a second direct single-row mutation implementation. It delegates to the same locked, fresh-snapshot, StateMachine-validated, staged cleanup operation, scoped to the requested slot. Its legacy lock label and result statuses (CLEANED / SKIPPED_STATE / SKIPPED_NOT_EXPIRED) are preserved.

Tests cover the legacy path in:
- `HardeningExpiredReservationCleanup.test.js`
- `HardeningB3.test.js`
- `HardeningTD01.test.js`
- `HardeningTelegramT5Engine.test.js`

### 2.6 Batch write behavior and partial writes

`GoogleSheets.updateRowsFieldsByRowNumbers()` is used for exact row/field writes. The caller owns Lock and fresh revalidation.

Tests now cover:
- Non-contiguous rows [2, 4] without touching row 3.
- Exact physical ranges and setValues call count.
- Preservation of unrelated columns and formula-owned cells.
- A later range failing after an earlier range succeeded.
- Accurate completedWrites and failedRange.
- Persisted values in the successful range and unchanged values in the failed range.

## 3. Business operation traces

The following traces are structural reviews of the current source paths. Counts that depend on candidate count, retry count, or lifecycle branch are intentionally expressed as variable rather than presented as fixed runtime totals. No live production instrumentation or latency benchmark was run.

| Operation | Sheets reads / writes (structural path) | Calendar | Lock / freshness decision |
|---|---|---|---|
| Booking | Candidate query through SlotSelection; fresh point read at reservation atomic boundary; conversation state write. Confirmation has one Settings snapshot, two atomic slot mutations, and the existing post-mutation verification/read path. | One create on successful confirmation; event ID persisted separately. | Candidate is advisory; atomic callback re-reads and revalidates status/availability. No candidate cache is used as authority. |
| Reservation confirmation | One Settings snapshot; atomic reserve/confirm state mutation and separate atomic calendar_event_id persistence. | One create; partial outcome is surfaced through existing Result handling. | Both slot mutations retain fresh reads and StateMachine checks. Settings read is outside atomic callbacks. |
| Cancellation | B6 ownership acquisition and durable checkpoint appends; Calendar context inspection; fresh atomic slot read/write; terminal proof and lifecycle release checkpoints. Checkpoint count varies by success/failure branch. | Inspect then delete; deletion confirmation precedes slot release. | Owner validation and transition check remain inside atomicUpdate. Checkpoints are not coalesced because they record distinct external-effect boundaries. |
| Patient rescheduling | Each inbound interaction reads its persisted Conversation session. Selection delegates to SlotSelection. Confirmation revalidates the selected target and source; RESERVED uses BookingService finalization/release seams, CONFIRMED uses ChangeService/B6. | RESERVED finalization uses existing Calendar creation; CONFIRMED uses ChangeService lifecycle. | A multi-message browse session is not an execution cache. PROCESSING is durable and not expired while a lifecycle may still need recovery identities. |
| Patient disruption | Recovery sweep and expiry sweep; per-patient proposal validation and persistence; repeated fresh reads for original slot, target slot, and proposal before mutation. | Existing booking finalization or ChangeService path according to source status. | Per-phone critical sections are split around atomic slot mutations because nested acquisition of the global ScriptLock is not treated as reentrant. Notification remains outside the lock. |
| Expired reservation cleanup | One Availability snapshot under lock; four staged field writes, grouped into exact contiguous row/column ranges. Number of setValues ranges varies with physical row/column contiguity. | None. | Fresh snapshot and identity validation occur inside the lock; every retry re-reads. FREE stale-marker reconciliation is separate from lifecycle transition. |
| Reminders | One Availability query for pending candidates; per candidate, one external send attempt followed by a fresh atomic Reminder_sent marker mutation. | None. | Marker mutation uses atomicUpdate. Send-before-marker retains at-least-once retry semantics; it is not converted into a false exactly-once claim. |
| Doctor schedule management | Conversation draft/session reads and ScheduleChange/EffectiveSchedule reads. Preview impact count performs an Availability query; commit reconstructs the command and revalidates against current schedule data. No Availability status writes are performed by this interaction service. | None. | Preview is informational only. Commit uses a fresh asOf and scope validation; preview data is not reused as commit authority. |
| Attendance | Resolve external Calendar identity to the canonical event identity; query Availability for exact correlation; atomic fresh read/transition/write; append Attendance Audit. | Calendar event identity resolution only; no appointment event create/delete in attendance mutation. | Authorization precedes storage access; owner/identity and StateMachine checks remain inside atomicUpdate. Already-applied decisions are no-ops. |
| Reconciliation | Confirmed-appointment reconciliation scans a bounded Conversation set and performs a bounded per-phone Availability lookup, then fresh Conversation read/update/verify. Candidate and per-phone row limits remain enforced. | None. | Per-phone lock plus fresh Availability and Conversation checks prevent a stale historical row from resetting an active BOOKED conversation. |

### B6 Lifecycle and Recovery Audit (cross-cutting)

B6 is intentionally checkpoint-heavy. It persists ownership acquisition, old appointment verification, new reservation/confirmation, Calendar create/delete attempts and confirmations, calendar_event_id persistence, slot release, terminal proof, and release-pending/released states.

Those writes are not redundant repository chatter: they distinguish known effects from ambiguous effects and support Recovery Audit. Combining them into one write would erase the durable evidence required to resolve partial failure. The Phase 2 review therefore preserves the existing B6 boundaries.

## 4. Availability writer inventory

Reviewed Availability write paths and their safety boundaries:

1. `SlotRepository.atomicUpdate()`: global ScriptLock, fresh point read, decision callback, checked write. Booking, confirmation, cancellation, ChangeService, disruption, reminder marker, and attendance mutations continue to use this path where appropriate.
2. `SlotRepository.atomicUpdateWithinScriptLock()`: internal path used by AvailabilityHorizonMaintainer while it already owns the Horizon ScriptLock; it performs a fresh row read and checked write without nested lock acquisition.
3. `SlotRepository.cleanupExpiredReservations()`: one fresh snapshot under its own ScriptLock, identity validation, StateMachine check, staged writes, and retry-safe stale-marker repair.
4. `SlotRepository.cleanupExpiredReservation()`: retained compatibility entry point; delegates to the same staged cleanup operation and preserves the legacy result contract.
5. `SlotRepository.insertBatch()`: used by AvailabilityHorizonMaintainer's gap-filling path under the Horizon lock; deduplication is based on sort_key.
6. `SlotRepository.insert()`: legacy insertion API retained; no active production caller was found in the reviewed source search. It was not removed.
7. `AvailabilityHorizonMaintainer`: holds its exclusive Horizon lock across source snapshot, reconciliation, and gap filling; only updates is_available for non-terminal rows and preserves status/patient/calendar fields.
8. `AvailabilityArchiveRepository`: fresh re-read, identity verification, delete, and post-delete verification are serialized under the exclusive lock.
9. `AppointmentRepository.attachCalendarEvent()`: delegates event-id persistence through SlotRepository.atomicUpdate.
10. `ReminderService` and `AttendanceService`: use SlotRepository.atomicUpdate for their bounded marker/terminal-state writes.

No Phase 2 change writes is_available or clears calendar_event_id outside its existing lifecycle operation. Availability projection, booking status, and Calendar identity remain separate responsibilities.

## 5. Structural Before / After

| Operation | Before | After | Evidence |
|---|---:|---:|---|
| Booking confirmation Settings reads | 2 | 1 | Structural test and source path |
| Booking confirmation Settings reads inside atomic callbacks | 1 | 0 | Structural test and source path |
| Confirmed rescheduling Settings reads | 2 | 1 | B6 test assertion and source path |
| Expired cleanup Availability reads | Per-candidate lookup pattern | 1 fresh snapshot per cleanup invocation | Repository implementation and tests |
| Expired cleanup write order | Single direct multi-field legacy write / prior batch form | 4 ordered staged field writes | Cleanup tests and B3 regression |
| FREE stale expiry marker retry | Not rediscovered by RESERVED-only cleanup | Discovered and cleared on later run | Stage-4 failure/retry test |
| Non-contiguous batch rows | Not proven | [2,4] exact physical ranges | GoogleSheets batch test |
| Partial range failure | Failure result only | completedWrites + failedRange + persisted-success/unchanged-failure assertions | GoogleSheets batch test |

These are structural measurements, not latency claims. Runtime duration, Apps Script quota consumption, and production Sheets API request timing were not benchmarked.

## 6. Tests and CI evidence

### New/updated targeted coverage

- `HardeningBookingConfirmationEfficiency.test.js`
- `HardeningExpiredReservationCleanup.test.js`
- `HardeningGoogleSheetsBatchWrites.test.js`
- `HardeningMaintenanceService.test.js`
- `HardeningB3.test.js`
- `HardeningB6.test.js`
- `HardeningTD01.test.js`
- `HardeningTelegramT5Engine.test.js`

Coverage includes:
- Every cleanup stage failing and then retrying against mutated persisted mock rows.
- Stale marker left after FREE publication and cleared by a later run.
- Non-contiguous row grouping.
- Partial range write failure after an earlier range has persisted.
- Legacy API delegation and result compatibility.
- Confirmed rescheduling Settings snapshot reuse and fail-before-reservation behavior.

### CI runs

- `47510565331`: earlier failure before B3 expectation update; superseded.
- `47510639731`: previous hardening regression on the earlier B3-adjusted HEAD; success.
- `47522720750`: first cleanup enhancement attempt; failed because the expected result shape had not yet included staleExpiryMarkersCleared; corrected.
- `47522792298`: cleanup enhancement regression; success on `300921bdbfb61429a1977789ed891e18e6c469c5`.
- `47523262349`: caught an incorrect ChangeService result reference; corrected.
- `47523555788`: caught stale B3 expectations after legacy API delegation; corrected.
- `47523677152`: caught a legacy TD01 test harness that did not model row numbers/batch writes; corrected.
- `47523827403`: TD01 compatibility assertion exposed the legacy lock-label contract; preserved through the compatibility wrapper.
- `47523916243`: **Hardening Regression PASS** on implementation HEAD `2b75ca7f3056af76ed466480ecb5fa67772232d1`. Syntax checks, all targeted workflow steps, and the full `tests/Hardening*.test.js` regression completed successfully.
- `47524110122`: **Hardening Regression PASS** on the Phase 2 closure/report HEAD `ad004412113125e4bd254861f25924908745730b`. This is the latest PR-head validation, including the final report and PR metadata state.

Failed runs above are recorded as resolved defects/test-harness drift, not hidden or relabelled as passes.

## 7. Concurrency, ownership, and partial-failure guarantees

Preserved:
- StateMachine transitions and CAS checks.
- Fresh reads inside atomicUpdate.
- Owner validation for patient-owned slot changes.
- Slot identity and row-number validation in batch cleanup.
- Lock ownership and no nested ScriptLock assumption.
- B6 ownership claims, checkpoints, terminal proof, and Recovery Audit.
- Calendar event identity and calendar_event_id persistence.
- Patient-retention-first replacement ordering.
- Separate Conversation and Appointment state.
- Shared booking engine across WhatsApp and Telegram.
- Availability is_available projection remains separate from appointment status.

Google Sheets and Calendar remain separate non-transactional systems. The code reports ambiguous/partial outcomes and uses existing B6 recovery boundaries; no claim of cross-system atomicity is made.

## 8. Residual risks and untested scope

- No live Clinic B or production Apps Script execution was performed; this phase is source/test/CI validated only.
- No live Google Sheets or Calendar partial-failure injection was performed.
- No runtime benchmark or quota measurement was performed. The Availability full snapshot cost depends on actual row count, which was not measured.
- Reminder delivery remains at-least-once when a provider send succeeds but marker persistence fails; existing retry/idempotency behavior is preserved.
- B6 recovery and manual cleanup outcomes still depend on external Calendar/Sheets availability; full cross-system transactionality is impossible.
- Legacy `SlotRepository.insert()` remains as an unused/compatibility surface because removal was not necessary for this phase.
- `cleanupExpiredReservation()` remains for existing consumers, but now shares the staged implementation; no second unsafe mutation path remains.

These are documented operational limits, not unhandled Phase 2 implementation failures.

## 9. Git / PR state and decision

At the implementation validation point:
- Branch: `refactor/operation-centric-cleanup`
- Implementation HEAD: `2b75ca7f3056af76ed466480ecb5fa67772232d1`
- Base branch: `main`
- Base SHA: `60823504cca78412169b411084c01d7c7448425d`
- PR #105: open, draft, unmerged.
- No production deployment or environment synchronization was performed.

**Phase decision: COMPLETED.** All nine business operation paths and the Availability writer set were reviewed; the safe, evidence-backed improvements in this phase were implemented; the full Hardening Regression passed on the implementation HEAD. The remaining risks are explicitly listed above and do not require starting Phase 3 to resolve.

Phase 3 (Conversations and Channels Cleanup) is ready for a separate owner-directed start. It was not started as part of Phase 2.
