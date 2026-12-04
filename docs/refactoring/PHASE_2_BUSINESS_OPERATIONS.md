# Phase 2 — Business Operations (in progress)

**Status:** PARTIALLY COMPLETED — implementation has started on a narrow, tested operation slice; the phase is not closed.

**Branch:** `refactor/operation-centric-cleanup`  
**PR:** #105 (open, draft; no merge/deploy)  
**Phase 2 implementation commit(s):**
- `ff6cd0f2540f56e3953631b0efcad1ff388d36eb` — booking confirmation Settings snapshot.
- `47a59ee8ea47451c26356e0fb430f8b0d3281448` — focused regression test.
- `563af2701ae54640a21875a5e9b4cab1285fb0ac` — workflow registration.
- `eda7735f4240fdb61fecb2dd5bf11b1379a7f170` — test fixture correction after first CI failure.

## Governance applied

Reviewed `PROJECT_CONSTITUTION.txt` and the embedded stable rules:
- CAS-001..003: layer boundaries and dependency direction.
- CAS-004: StateMachine remains the sole slot-transition authority.
- CAS-005: shared logic remains single-sourced.
- CAS-006: operational settings remain sourced through SettingsRepository.
- CAS-008/009: Result contracts and Clock.now().
- CAS-010: Router remains the only dispatch point and contains no business logic.
- CAS-012: no unmeasured broad caching.
- ADR-006: Slot/Calendar partial failure is not treated as atomic.
- ADR-013..015: service boundaries and existing command extraction policy.
- ADR-017: background work remains best-effort with stage-level failure visibility.
- ADR-018: owner validation remains inside sensitive atomic slot mutations.
- ADR-019: SlotSelection remains the only slot-selection policy.
- ADR-020: Scheduler remains the orchestrator; no task reordering or cross-stage lock introduced.
- ADR-023: webhook idempotency is unchanged.

## Verified operation slice: Booking confirmation

Existing path:
1. `CommandExecutor.execute(CONFIRM_RESERVATION)`.
2. Slot atomic mutation: fresh slot read, owner validation, StateMachine transition RESERVED → CONFIRMED.
3. Read slot after the mutation to obtain persisted scheduling/patient fields.
4. Convert `sort_key` and calculate event end using the operational slot duration.
5. Create Calendar event.
6. Persist `calendar_event_id` in a separate checked atomic mutation.
7. Caller moves Conversation to BOOKED only after the confirmation result succeeds.

**Observed inefficiency:** within this one confirmation operation, work-start display used `SettingsRepository.getAll()`, and duration used `getSlotDurationMinutes()`, which performs another Settings read. The work-start read was also inside the slot atomic decision callback / ScriptLock critical section.

**Implemented narrow change:** `confirmReservedSlot()` now obtains one Result-based Settings snapshot before entering the first slot atomic mutation, derives work-start display and slot duration from that same operation-scoped row, and performs no Settings/Sheets read inside the slot lock callback.

**Before / after — structural operation count:**
- Settings sheet reads during confirmation: 2 → 1.
- Settings reads while holding the slot ScriptLock: 1 → 0.
- Slot atomic mutations: unchanged (2).
- Availability point reads: unchanged (fresh atomic read + post-transition read + event-id persistence fresh read).
- Calendar calls: unchanged (one event creation).
- Conversation state transition and command boundary: unchanged.

This is a structural operation-count improvement, not a measured wall-clock benchmark. No live Sheets or Calendar benchmark was run.

## Regression coverage added

`tests/HardeningBookingConfirmationEfficiency.test.js` verifies:
- exactly one Settings read in the confirmation operation;
- Settings read occurs outside the ScriptLock callback;
- configured duration is derived from the same settings snapshot;
- Calendar event duration reflects the configured value;
- RESERVED → CONFIRMED remains an atomic transition;
- Calendar event ID persistence remains a second checked atomic mutation.

The test is registered in `.github/workflows/hardening-regression.yml`.

**First CI attempt:** run `47391629824` failed in the new targeted test because the test fixture omitted `DateUtils.normalizeTime`; syntax checks passed. The fixture was corrected in commit `eda7735f4240fdb61fecb2dd5bf11b1379a7f170`. A successful rerun is still required before this slice can be marked validated.

## Other reviewed paths — findings remain under audit

- **Cancellation:** current `CancelService` performs owner validation inside the final `SlotRepository.atomicUpdate`, after Calendar deletion proof/checkpoints. No change made.
- **Patient rescheduling:** repeated source/target reads appear across page validation and confirmation. Several are deliberate freshness checks before state changes; any consolidation must preserve a fresh owner/status check at the atomic reservation/release boundary. No change made.
- **Patient disruption:** the per-affected-slot phone re-read is deliberately performed at the communication/mutation boundary because discovery is PII-free and stale-able. No change made.
- **Reminders:** one candidate snapshot is collected, then each send is followed by a fresh atomic marker mutation. The non-atomic send/marker boundary and retry/duplicate risk are preserved. No change made.
- **Maintenance cleanup:** candidate discovery is followed by a fresh atomic mutation per candidate. This is a potential high-value batch opportunity, but a single batch must not weaken per-slot freshness, StateMachine transition checks, or script-wide lock semantics. Not changed pending repository-level contract and concurrency test design.
- **Scheduler:** stages remain sequential and independently failure-visible. No parallelization or stage reordering proposed.
- **B6 / ChangeService / Calendar:** durable checkpoints, ownership, authoritative Calendar inspection, terminal proof, and partial-failure recovery are intentionally untouched.

## Remaining Phase 2 work

1. Complete end-to-end traces for Booking, Cancellation, both rescheduling paths, Patient Disruption, B6 recovery, expired reservation cleanup, reminders, doctor schedule management, attendance, and reconciliation.
2. Inspect repository APIs and lock semantics before selecting any batch mutation design for maintenance cleanup.
3. Identify operation-local duplicate reads only where a previously read value is still authoritative for that exact decision; retain fresh reads for ownership, CAS, and state transitions.
4. Add behavioral tests for every accepted optimization, including stale data, concurrent mutation, partial failure, and storage failure.
5. Run the focused tests and the full Hardening Regression suite.
6. Record final Before/After operation counts and close Phase 2 only when all scoped flows and risks are addressed.

## Safety / environment

- No StateMachine, reservation, confirmation, cancellation, rescheduling, B6, Calendar failure, conversation lifecycle, channel binding, or Telegram Hub contract was intentionally changed.
- No spreadsheet was accessed or mutated live.
- No Apps Script clasp sync/deploy, Cloudflare deploy, production configuration change, or merge was performed.
- PR #105 remains open and draft.
