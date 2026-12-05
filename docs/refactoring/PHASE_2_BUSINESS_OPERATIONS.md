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
- Reminder delivery remains at-least-once when a provider send succeeds but marker persistence fails. The new pre-send revalidation reduces stale-candidate sends but does not provide a lock spanning external delivery or provider idempotency.
- B6 recovery and manual cleanup outcomes still depend on external Calendar/Sheets availability; full cross-system transactionality is impossible.
- Legacy `SlotRepository.insert()` remains as an unused/compatibility surface because removal was not necessary for this phase.
- `cleanupExpiredReservation()` remains for existing consumers, but now shares the staged implementation; no second unsafe mutation path remains.

These are documented operational limits, not unhandled Phase 2 implementation failures.

## 9. Residual Technical Debt Remediation

This section records the follow-up audit initiated after the Phase 2 closure. It is deliberately separate from the original completion decision: Phase 2 remains closed as a business-operation cleanup, while residual debt is tracked independently.

### 9.1 Verified debt register

| Debt | Evidence / impact | Classification | Decision |
|---|---|---|---|
| `completedRows` accuracy | `GoogleSheets.updateRowsFieldsByRowNumbers()` previously exposed only successful write-call count and failed range. `SlotRepository.cleanupExpiredReservations()` used `Math.max(result.updated)`, which did not represent rows completed within a partially failed stage. | VERIFIED | CLOSED; Hardening Regression run `47540765281` also passed on commit `374c3fd2a2247ff25786efdedd18044028983c1a`, including the batch-progress tests. |
| Reminder duplicate delivery | `Reminderservice.js` collects candidates, calls the external send function, then writes `Reminder_sent`. A successful send followed by marker-write failure leaves the next Scheduler run eligible to send again. Two concurrent runs can also collect the same candidate before either marker is persisted. | VERIFIED | PARTIALLY MITIGATED: revalidate fresh slot identity/state/availability/marker immediately before send, use fresh owner phone, and validate state again in marker atomicUpdate. Concurrent sends and send-success/marker-failure duplicates remain possible. |
| Availability snapshot cost | `cleanupExpiredReservations()` calls `GoogleSheets.getAllRows()` inside the ScriptLock. `getAllRows()` reads `getDataRange()`, i.e. all used columns and rows, although cleanup currently consumes only slot identity, row number, status, and expiry marker. | VERIFIED | Deferred pending a safe narrow-read design and representative synthetic benchmark. Do not move freshness validation outside the lock. |
| Sheets partial failure | Multiple `setValues()` ranges are independent writes. A later range may fail after earlier ranges persisted; the failed range's persisted effect cannot be inferred from a thrown call. | VERIFIED | CLOSED for the progress-reporting contract; helper reports successful writes and fully completed row groups separately, excludes the failed range, and passes behavioral tests including mutate-then-throw ambiguity. |
| Calendar create / event-ID persistence | Booking confirmation transitions the slot to CONFIRMED, creates a Calendar event, then persists `calendar_event_id`. If persistence fails after create, the external event may exist without a stored ID. The normal booking path does not use B6's change/cancel recovery journal for this create boundary. | VERIFIED | Deferred: requires a safe correlation/recovery contract; do not invent a parallel lifecycle or claim automatic repair. |
| Calendar delete / Sheets state | Cancellation and rescheduling cross Sheets/Calendar boundaries. B6 checkpoints, terminal proof, Recovery Audit, and existing Calendar verification tests provide recovery evidence for the lifecycle paths reviewed. | VERIFIED | Existing mechanisms retained; no cross-system atomicity claim. Additional live provider failure injection is out of scope. |
| Other residual debt | Legacy `SlotRepository.insert()` remains as an unused/compatibility surface; no removal is justified by this audit. | VERIFIED | Deferred; removal is not necessary to close the identified failure modes. |

### 9.2 Implemented correction: batch progress accuracy

The batch writer now returns `completedRows` on success and includes it in partial-failure details. Its meaning is intentionally strict:

- `completedWrites`: number of `setValues()` range calls that returned successfully.
- `completedRows`: rows in fully completed contiguous row groups for which every requested column-range write in the current helper invocation succeeded.
- `failedRange`: exact row/column rectangle whose `setValues()` call threw.
- The failed range is not counted, because a thrown Sheets call does not prove whether zero, some, or all of its cells were persisted.
- In cleanup's error result, `completedWrites` is cumulative across successful earlier stages and successful ranges in the failing stage; `completedRows` describes only fully completed rows in the failing stage. `candidateCount` and `stage` identify the current stage scope. `retryable` remains true because the next invocation obtains a fresh snapshot and retries from persisted state.

The cleanup operation remains explicitly non-transactional. The result does not claim that a failed range had no effects. Retry safety continues to depend on the staged, idempotent field updates and fresh snapshot.

### 9.3 New tests and CI status

Added/updated in this follow-up:
- `tests/HardeningGoogleSheetsBatchWrites.test.js`: two successful disjoint row ranges followed by a third failing range; verifies actual persisted mock-row mutations, completedWrites, completedRows, failedRange, and exclusion of the failed range.
- Same test: an earlier column-range write succeeds but a later column-range write for the same row group fails; completedRows remains zero because the rows' requested field set is incomplete.
- Failed-range mock can mutate the target rows and then throw, proving the helper does not count the failed range even when its persisted effect is ambiguous.
- Existing success-shape assertion updated for the additional `completedRows` field.

Commits:
- `6c06b2e33fdbad19a631bea8a059850d09735377` — precise row-group completion tracking in GoogleSheets.
- `749818eb31a0d9cf5e608ddea7eba7245a59ffa5` — propagate cleanup partial progress.
- `f35cd838a9e0e606425a138bf8ffbd5d6ba0d15b` — behavioral partial-range tests.
- `b73db80831e6566db2e58c247bd94b99a6ee9fa6` — align the existing successful-result assertion.
- `9d010bf35d4bdad9470d141c13ba297cec698157` — simulate a failed range that mutates rows before throwing.
- `ba1786c0f3fc99ed47474f6969e7fcd59114d99a` — correct a literal newline syntax defect in the expanded test.
- `312abb84e6fb26c60200922352c48e2d1ecdb8e5` — correct a physical-row fixture expectation exposed by the next regression.

Intermediate CI run `47539605605` failed in the full regression because an existing success-shape assertion still expected only `updated` and `writes`; syntax and all targeted workflow steps passed. The assertion was corrected in the subsequent commit. Run `47539750575` then failed in the full regression because the newly added test had a literal `\\n` token before the final console.log; all syntax checks and targeted workflow steps passed. This syntax defect was corrected in `ba1786c0f3fc99ed47474f6969e7fcd59114d99a`. Run `47539803357` failed because the fixture asserted the wrong phone value for physical row 6 (the test's initial row plus appended fixture rows made that row SLOT-5, not SLOT-6). The fixture assertion was corrected in `312abb84e6fb26c60200922352c48e2d1ecdb8e5`. A successful full regression on the corrected HEAD is not yet verified. This is an explicit validation blocker, not a pass.

### 9.4 Reminder delivery guarantee and mitigation

The provider send and Sheets marker write cannot participate in one atomic transaction. The existing behavior remains at-least-once: it reports marker persistence failure and logs the failure, but a later run may resend. No provider idempotency key or durable delivery-attempt/outbox contract has been established. Exactly-once delivery is not claimed.

Follow-up mitigation in `Reminderservice.js`:
- Candidate collection remains advisory. Immediately before each send, `findByIdResult(slotId)` re-reads the current slot.
- A missing slot, non-CONFIRMED state, operationally unavailable slot, or already-set `Reminder_sent` marker is skipped without sending.
- A failed revalidation read blocks delivery and is returned/logged as a failure; it is not interpreted as absence.
- The destination phone is taken from the fresh slot row, not the stale candidate snapshot.
- `markReminderSent()` now rechecks CONFIRMED + operational availability inside its existing `atomicUpdate` callback and avoids rewriting an already-set marker.
- Added tests for cancellation after collection, availability closure after collection, revalidation read failure, changed owner phone, and marker-write eligibility. Additional tests explicitly demonstrate the residual duplicate cases: retry after marker failure, overlapping Scheduler invocations, and retry after an unknown provider outcome.

Residual race: another operation can still cancel/close the slot after the fresh pre-send read but before the external provider accepts the message. Two Scheduler invocations can still both pass pre-send revalidation before either sends/marks. A provider success followed by marker failure can still cause a later duplicate. Preventing those cases requires a durable claim protocol and/or provider idempotency support; holding the global ScriptLock across a network call would block unrelated booking operations and is not an acceptable shortcut. Therefore this item is **PARTIALLY MITIGATED**, not CLOSED.

### 9.5 Availability cost and synthetic benchmark boundary

The current cleanup snapshot is one read inside the ScriptLock and includes the full used data range. No representative row-count profile or runtime benchmark is available in this source/CI audit. A narrow-read change is not made without proving the required fields, row identity, and freshness are preserved under the same lock. Any future benchmark must be labelled synthetic and must not be presented as Apps Script or Google Sheets production latency/quota evidence.

### 9.6 Calendar and external-system boundary

The repository's Sheets and Calendar operations remain non-atomic. Existing B6 checkpoints and Recovery Audit cover the reviewed Change/Cancel recovery paths, but ordinary initial booking has a residual create-then-persist ambiguity. The follow-up does not add a new booking lifecycle, compensating delete, or speculative event search. That gap remains deferred until a correlation and operator-recovery contract can be proven with local mocks and reviewed against the existing ADRs.

### 9.7 Scope and remaining validation

- No Apps Script execution, clasp operation, live Sheets/Calendar access, or production failure injection was performed.
- No deployment, merge, secret/configuration change, or Cloudflare operation was performed.
- Source-level and mock-based work is in scope; live provider verification remains outside scope.
- Phase 3 was not started.
- Hardening Regression run `47539924324` (run #1250) completed **SUCCESS** on `9c111a47db0a4815dbbc2815d2929553b00d8bf8`.
- Run `47540670604` failed on `6c218b78c071c5abac3f8e7fd948ace527b4d93c` because the legacy TD01-G1 test seeded a FREE slot while the strengthened marker contract correctly requires CONFIRMED + operationally available. The test fixture was corrected in `12744fedfda8e0e1ca1d86bf4e343f2b1854de06`.
- Hardening Regression run `47540765281` (run #1259) completed **SUCCESS** on `374c3fd2a2247ff25786efdedd18044028983c1a`. Syntax checks, all targeted workflow steps, Reminder reliability **12/12 PASS**, full hardening regression, and M4F **103/103 PASS** completed successfully.
- Additional reminder-risk tests were then added in `58ac6c7fdf73d861c75564e9c6c6d40e48581ffa`: marker changed after collection, retry after marker failure, overlapping Scheduler invocation, and retry after unknown provider outcome. They intentionally prove the remaining at-least-once duplicate windows. Those newest tests await CI.
- Follow-up status: **PARTIALLY MITIGATED**. Batch progress reporting is validated. Pre-send reminder revalidation and state-guarded marker write are validated on `374c3fd`; the additional residual-risk tests and latest documentation still require final-head CI. Reminder exactly-once, Calendar create/ID persistence, and Availability snapshot cost remain open/deferred.

## 10. Git / PR state and decision

At the original Phase 2 implementation validation point:
- Implementation HEAD: `2b75ca7f3056af76ed466480ecb5fa67772232d1`.

At this residual-debt follow-up checkpoint:
- Branch: `refactor/operation-centric-cleanup`.
- Follow-up HEAD at the time of this documentation update: `58ac6c7fdf73d861c75564e9c6c6d40e48581ffa`.
- Base branch: `main`; Base SHA: `60823504cca78412169b411084c01d7c7448425d`.
- PR #105: open, draft, unmerged.
- Hardening Regression run `47540765281`: **PASS** on `374c3fd2a2247ff25786efdedd18044028983c1a`; the later duplicate-risk tests and report update await a new run.
- No production deployment or environment synchronization was performed.

**Phase decision: COMPLETED.** All nine business operation paths and the Availability writer set were reviewed; the safe, evidence-backed improvements in this phase were implemented; the full Hardening Regression passed on the implementation HEAD. The remaining risks are explicitly listed above and do not require starting Phase 3 to resolve.

Phase 3 (Conversations and Channels Cleanup) is ready for a separate owner-directed start. It was not started as part of Phase 2.
