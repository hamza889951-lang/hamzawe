# B6 Lifecycle Re-engineering — R1 Audit & Frozen Target Contract

**Status:** R1 verified against GitHub `main`; target contract frozen for staged implementation  
**Audit baseline:** `34977876b9675a51ede530ffe28a4f43bba78151`  
**Working branch:** `refactor/b6-lifecycle-reengineering`  
**Scope:** confirmed-appointment CHANGE / CANCEL only. No deploy, clasp push, Worker deploy, Clinic B sync, or production data mutation.

## 1. Baseline and evidence

- **VERIFIED** — `main` points to `34977876b9675a51ede530ffe28a4f43bba78151`, merge commit for PR #111. Repository default branch is `main`; the branch is not protected in the GitHub branch response.
- **VERIFIED** — repository tree contains 220 blobs; B6 implementation is concentrated in `Application/B6LifecycleService.js`, `AppointmentRepository.js`, `Repositories/B6LifecycleRepository.js`, `Repositories/B6RecoveryAuditRepository.js`, `Repositories/B6RecoveryAlertRepository.js`, `Repositories/CalendarRepository.js`, `Infrastructure/GoogleCalendar.js`, `Application/CancelService.js`, and `Changeservice.js`.
- **VERIFIED** — focused tests include `tests/HardeningB6.test.js`, `tests/HardeningB6TerminalProof.test.js`, `tests/HardeningCalendarDeleteVerification.test.js`, plus M1/M2 metrics suites. `package.json` exposes only Cloudflare worker test/check scripts; it has no general test script. A full Apps Script test run has not been executed in this GitHub-only audit.
- **UNKNOWN** — local working-tree status cannot be observed through the GitHub repository API. No local checkout was used; the working branch was created from the verified main ref.

## 2. End-to-end execution map

### CHANGE (confirmed appointment)

| Order | Function / boundary | Read / decision | Mutation / evidence |
|---|---|---|---|
| 1 | `ChangeService.changeConfirmedAppointment` | Normalize and validate phone | Calls `B6LifecycleService.begin(phone, CHANGE)` |
| 2 | `B6LifecycleService.begin` | Ensures lifecycle **and recovery-audit** stores; reads latest journal by phone; rejects blocking journal; claims ownership after querying Availability confirmed rows | Writes `b6_lifecycle_claim:<phone>` in PropertiesService, then appends `OWNERSHIP_ACQUIRED` journal checkpoint |
| 3 | ChangeService | Validates old slot and inspects old Calendar event/context | Appends `OLD_APPOINTMENT_VERIFIED` |
| 4 | `CommandExecutor.execute` | Logs START before invoking callback | Callback starts; logging is not the ownership fence |
| 5 | ChangeService / SlotRepository | Reads Settings; selects and reserves replacement; fresh-read owner/status checks | Availability reservation and confirmation are separate atomic slot mutations; appends `NEW_SLOT_RESERVED` and `NEW_SLOT_CONFIRMED` checkpoints |
| 6 | `CalendarRepository.createLifecycleAppointmentEvent` → `GoogleCalendar.createLifecycleEvent` | Creates event using operation ID | Calendar event is created, then tag `operation_id` is set, then event ID is returned; journal stores event ID/calendar/correlation |
| 7 | SlotRepository | Fresh-read checks replacement still CONFIRMED and owned by patient | Persists replacement `calendar_event_id`; appends `CALENDAR_EVENT_ID_PERSISTED`; verifies slot and exactly one tagged event for operation |
| 8 | CalendarRepository / GoogleCalendar | Inspects and deletes old Calendar event; authoritative absence verification | Appends old-event deletion proof |
| 9 | SlotRepository | Fresh-read checks old slot owner/status | Frees old slot; appends `OLD_SLOT_FREED` |
| 10 | B6LifecycleService | Verifies replacement, old Calendar absence, old slot fully FREE, and exactly one confirmed appointment | Appends terminal proof, then RELEASE_PENDING, updates claim state, deletes claim, appends RELEASED |
| 11 | ChangeService | Maps Result to patient response | Returns successful CHANGE only after terminal path reports success |

### CANCEL (confirmed appointment)

| Order | Function / boundary | Read / decision | Mutation / evidence |
|---|---|---|---|
| 1 | `CancelService.cancelAppointment` | Normalize and validate phone | Calls `B6LifecycleService.begin(phone, CANCEL)` |
| 2 | `B6LifecycleService.begin` | Same store/journal/claim admission as CHANGE | Properties claim + `OWNERSHIP_ACQUIRED` journal row |
| 3 | CancelService / CalendarRepository | Requires confirmed slot with event ID; resolves Calendar context and verifies event | Appends `TARGET_APPOINTMENT_VERIFIED` |
| 4 | `CommandExecutor.execute` | Logs START/END around callback | Callback enters cancellation |
| 5 | CalendarRepository / GoogleCalendar | Appends `CALENDAR_DELETE_ATTEMPTED`; deletes event and verifies authoritative absence | Appends `CALENDAR_DELETE_CONFIRMED` with evidence |
| 6 | SlotRepository | Fresh-read checks phone owner and legal CANCEL transition | Atomically clears Availability slot to FREE; appends `SLOT_FREED` |
| 7 | B6LifecycleService | Verifies Calendar absence, full FREE slot, and zero confirmed appointments for phone | Terminal proof → RELEASE_PENDING → claim state update → claim deletion → RELEASED |
| 8 | CancelService | Resets Conversation only after successful command | Returns patient success response |

**Important boundary:** `CommandExecutor` logging is ancillary to the domain mutation but its START write occurs before the callback's try/catch. This needs explicit failure-isolation treatment; it is not a reason to weaken the slot or Calendar safety checks.

## 3. Current authority map

| Fact | Current authoritative evidence | Non-authoritative / historical evidence |
|---|---|---|
| Appointment state and slot ownership | Availability row, fresh-read under SlotRepository mutation boundary | Properties claim and B6 journal |
| Current lifecycle owner | PropertiesService claim protected by `Lock.runExclusive('b6-lifecycle-claim:'+phone)` | Journal ownership_state is a checkpoint snapshot |
| Operation progress / terminal proof | Append-only B6_LIFECYCLE checkpoints plus independent live Availability/Calendar proof | SYSTEM_LOG diagnostics |
| Calendar event existence/identity | Google Calendar event lookup in the resolved calendar; operation tag is current correlation mechanism | Stored event ID alone; journal event ID alone |
| Recovery decision history | B6_RECOVERY_AUDIT when successfully appended | Alert delivery and SYSTEM_LOG |
| Management metrics | B6_LIFECYCLE terminal proof rows plus Availability/attendance evidence according to M1/M2 contracts | B6_RECOVERY_AUDIT |

No single store is authoritative for every fact. The target design preserves this separation.

## 4. Revalidated findings from the prior study

1. **VERIFIED — Claim has no TTL or safe takeover.** `acquireB6LifecycleOwnership` rejects any existing claim; `B6-29` structurally asserts no TTL/takeover. Expiry alone would not prove the external operation ended.
2. **VERIFIED — Claim can exist before a journal row.** Admission persists the Properties claim before appending `OWNERSHIP_ACQUIRED`. A process interruption in that gap leaves a claim without a lifecycle row/case ID.
3. **VERIFIED — Recovery inventory is journal-derived.** `listRecoveryCases` reads B6_LIFECYCLE, groups latest rows by operation ID, and cannot discover a claim that has no journal row.
4. **VERIFIED — ACTIVE_PRE_EFFECT / ACTIVE_POST_EFFECT can be listed but not inspected/recovered.** Inventory includes these states, while `inspectRecoveryCase` accepts only UNRESOLVED, RECOVERY_REQUIRED, and RELEASE_PENDING; `recoverRecoveryCase` accepts only UNRESOLVED / RECOVERY_REQUIRED (or the separate RELEASE_PENDING closure).
5. **VERIFIED — RELEASE_PENDING + claim state mismatch can be stuck.** `_closeReleasePending` rejects any existing claim unless it is already HELD_RECOVERY. Thus a claim left HELD_ACTIVE or RELEASE_PENDING by a failed state update/deletion cannot be taken over by this path, even if terminal proof exists.
6. **VERIFIED — RESOLVED/terminal proof with residual claim is not a general recovery entry.** Normal admission is blocked by a present claim; recovery eligibility is restricted to unresolved/release-pending journal states. A terminal row with a stale claim does not have a supported generic cleanup route.
7. **VERIFIED — Recovery Audit store is a hard admission dependency.** `B6LifecycleService.begin` calls `_ensureStores`, and that method requires both B6_LIFECYCLE and B6_RECOVERY_AUDIT before ownership acquisition. Audit is therefore not currently best-effort for normal CHANGE/CANCEL admission.
8. **VERIFIED — Calendar event creation and tagging are not atomic.** `GoogleCalendar.createLifecycleEvent` calls `CalendarApp.createEvent` first and `event.setTag('operation_id', ...)` second. If tagging fails, the event may exist without the correlation tag and without a returned event ID. `findLifecycleEventsByOperationId` only searches tagged events.
9. **VERIFIED — Slot mutations validate patient owner and status, but not the B6 operation token at the atomic write boundary.** CHANGE/CANCEL callbacks use fresh slot owner/status checks; `SlotRepository.atomicUpdate` itself does not validate current B6 claim/token. No takeover exists today, but introducing takeover without fencing every sensitive mutation would permit stale-owner writes.
10. **VERIFIED — Metrics consume terminal journal evidence.** M1 `MetricsService` and M2 `RateFoundationService` depend on exact RESOLVED_CHANGE/RESOLVED_CANCEL plus terminal checkpoint semantics and distinct operation IDs. Their contracts must remain compatible.
11. **VERIFIED — B6 lifecycle journal is append-only and stores checkpoint snapshots.** `B6LifecycleRepository.appendCheckpoint` appends rows; latest-by-phone is selected by row order. It is not the Availability source of truth.
12. **VERIFIED — Calendar deletion has stronger proof than simple API success.** Existing deletion inspects event/tag, deletes, then checks authoritative absence through Calendar API. Preserve this guarantee.

## 5. Design options

| Criterion | A — patch current design | B — focused re-engineering | C — broad storage/orchestration redesign |
|---|---|---|---|
| Safety | Repairs isolated gaps but retains split state transitions | Retains Availability + Properties + journal authority by fact, closes admission/recovery gaps | Can be strong but migration and cross-system failure risk are highest |
| Concurrency | Existing claim semantics remain restrictive | One patient-scoped owner with enforced fencing at each sensitive mutation | Requires broader locking/data migration |
| Recovery | Adds special-case handlers to current states | Recovery reconciles claim + journal + Availability + Calendar before safe release/takeover | Could centralize state but needs new persistence contract |
| Complexity | Lower immediate diff, growing branches | Moderate, removes dead-end recovery paths and makes ownership transitions explicit | Highest conceptual and migration complexity |
| Performance | Similar | Similar or modestly higher per mutation due to owner validation | Potentially higher reads/writes and migration |
| Testability | Patch-oriented tests | Explicit invariants and fault-injection matrix | More integration infrastructure required |
| Metrics compatibility | Must preserve existing journal rows | Preserve terminal rows and old schema; add no metric meaning changes | Requires migration/versioning |
| Risk / scope | Leaves root causes distributed | Bounded to existing repositories/services and Calendar boundary | Highest blast radius |

**Decision: Option B.** It addresses the verified root causes without adding a datastore, booking engine, router, or lifecycle parallel to CHANGE/CANCEL. Option C is not justified by current evidence; Option A would leave ownership and recovery structurally split.

## 6. Frozen target contract

### 6.1 Authority and storage
- Availability remains the sole authority for appointment/slot state and patient ownership.
- PropertiesService remains the live admission/ownership fence, not appointment state or terminal proof.
- B6_LIFECYCLE remains append-only operation evidence and the compatibility source for existing M1/M2 metrics.
- B6_RECOVERY_AUDIT remains historical decision evidence, but cannot be a prerequisite for ordinary admission or successful CHANGE/CANCEL.
- Google Calendar remains authoritative for external event existence/identity; the journal and Availability event ID are correlation hints/evidence, not proof by themselves.
- SYSTEM_LOG and alerts remain diagnostics/notifications, not transaction prerequisites.

### 6.2 Ownership and fencing
- Keep one patient-scoped B6 claim for mutual exclusion of CHANGE and CANCEL.
- Admission must atomically inspect existing claim and current confirmed Availability rows under the existing ScriptLock discipline.
- Claim identity must include operation ID and unforgeable owner token; a monotonic generation/fencing value may be introduced only if the generation is checked atomically inside every sensitive Availability mutation.
- Every B6-owned mutation of old/new slot state or Calendar reference must validate current claim operation/token (and generation if adopted) in the same critical section as fresh-read + write. Patient/slot ownership checks remain mandatory.
- A stale owner must fail closed and must not write, release, or overwrite a newer claim.
- No TTL-only takeover. Safe takeover is allowed only after reconciliation proves the previous operation is terminal/no-effect and its external effects are known; ambiguous Calendar or Availability evidence retains a blocking fence.
- Release remains conditional on exact current owner identity and verified terminal/no-effect evidence. Cleanup of terminal-but-stale claims must be a first-class recovery outcome.

### 6.3 Lifecycle evidence
- Preserve existing terminal checkpoint names and their meaning for M1/M2 compatibility.
- Keep only evidence needed to reconstruct operation identity, old/new slot references, Calendar correlation, pre/post-effect boundary, terminal proof, recovery decision, and ownership release.
- Do not infer terminal success from journal state alone. Terminal proof continues to require fresh Availability and Calendar evidence.
- Existing historical rows remain readable; no destructive rewrite or production migration.

### 6.4 Recovery
- Recovery inventory must reconcile journal rows and claim inventory, including claim-without-journal. Do not rely solely on journal rows.
- ACTIVE_PRE_EFFECT and ACTIVE_POST_EFFECT must be inspectable. Automatic recovery is permitted only when evidence proves a deterministic no-effect or terminal outcome; otherwise retain ownership and expose an actionable doctor case.
- RESOLVED/RELEASE_PENDING with residual claims must have a safe terminal-claim cleanup path.
- RELEASE_PENDING with absent claim must be closable only after re-verifying terminal proof and recording the closure.
- Recovery must acquire its own fenced execution ownership only after validating the prior owner and snapshot; it must not silently replace an active owner.
- Repeated recovery must be idempotent. No patient slot is freed and no Calendar event is created/deleted based on guesswork.

### 6.5 Calendar correlation
- Correlation identity is operation-scoped and must be written as part of event creation where the available API supports it, rather than relying solely on a post-create tag call.
- Before retrying an uncertain create, search the correct calendar/time window for all supported operation correlation evidence; zero, one, and multiple matches have distinct outcomes.
- Exactly one matching event may be adopted after identity/context validation; multiple matches remain unresolved and must not be silently deleted.
- Event ID persistence to Availability and journal remains separately verified. Preserve authoritative delete-absence proof.
- Calendar event correlation must remain backward compatible with legacy tagged events.

### 6.6 Audit, alerts, metrics
- Recovery Audit and alert delivery are best-effort side effects. Their failure is diagnostic and must not block normal admission or a proven terminal operation.
- A manual recovery decision must be durably recorded before the operation is declared closed; if that durable decision write fails, the recovery mutation must not be reported as fully closed.
- Preserve M1/M2 terminal row shape, terminal states, checkpoint names, operation IDs, timestamp semantics, and distinct-operation counting. Add regression fixtures for legacy rows.

## 7. Implementation sequence and acceptance gates

1. **R2 Ownership/Fencing:** establish claim inventory/reconciliation primitives and enforce token/generation validation at each sensitive slot mutation. Do not enable takeover until all mutation boundaries are fenced.
2. **R3 Journal/Admission:** remove Audit store from ordinary admission prerequisites; close the claim-before-journal discovery gap; keep journal append-only and preserve metrics.
3. **R4 Calendar correlation:** make operation correlation discoverable after create/tag/response failures; add duplicate detection and backward-compatible lookup.
4. **R5 Recovery:** cover active states, claim-only cases, terminal claims, release-pending claim/no-claim variants; idempotent decisions.
5. **R6 Audit/Alerts:** best-effort operational side effects with durable manual decision recording.
6. **R7 Metrics:** compatibility tests for M1/M2 and legacy journal fixtures.
7. **R8 Final hardening:** concurrency/failure injection, full regression, independent review.

A stage is not complete until its own regression suite and all dependent tests pass. If a proposed change cannot satisfy the frozen contract without changing patient-visible semantics or metric meaning, stop and amend this contract before implementation.

## 8. R2 implementation status — Ownership & Fencing

**Implementation branch:** `refactor/b6-lifecycle-reengineering`

- Added `AppointmentRepository.withB6LifecycleOwnership(phone, operationId, ownerToken, mutationFn)`. It reads the current claim while holding the same ScriptLock used by claim state changes, verifies phone + operation ID + current owner token, and permits only `HELD_ACTIVE` or `HELD_RECOVERY`.
- Added `AppointmentRepository.atomicUpdateB6OwnedSlot(...)`. It holds the claim fence and delegates the fresh-read / decision / checked Availability write to `SlotRepository.atomicUpdateWithinScriptLock`; it does not nest LockService acquisition or introduce a reverse repository dependency.
- Routed confirmed CHANGE's replacement reservation, confirmation, Calendar event ID persistence, and old-slot release through `AppointmentRepository.atomicUpdateB6OwnedSlot`.
- Routed confirmed CANCEL's target-slot release and B6 Recovery's owned-slot release through the same `AppointmentRepository.atomicUpdateB6OwnedSlot` boundary.
- Left the separate unconfirmed/reserved change path on ordinary `atomicUpdate`; it is not a B6 confirmed-appointment lifecycle and must not require a B6 claim.
- Kept Calendar API calls outside ScriptLock. No safe takeover or TTL was introduced. A future takeover must reconcile external Calendar effects before changing ownership; the new fence ensures an old owner cannot perform a later Availability mutation after its token is replaced.
- Added `B6-R2-1` in `HardeningB6.test.js` to inject an ownership-token change between reservation and confirmation and assert the stale owner cannot confirm the slot or proceed to Calendar creation.
- Added `HardeningB6OwnershipFencing.test.js` to exercise the real AppointmentRepository + SlotRepository mutation boundary: current owner success, stale token rejection, operation mismatch rejection, unresolved-state rejection, and recovery-owner token behavior.

**R2 safety boundary:** the ScriptLock is global and non-reentrant in Apps Script. Therefore the fenced callback must remain a short Availability read/decision/write only; it must not call Calendar, messaging, or another lock-taking repository. Existing Calendar effects remain outside the critical section and are not claimed to be atomically fenced by LockService.

**Verification — VERIFIED:** GitHub Actions run `48064623454` completed `success` for commit `d0488e0fb63dde386434f5cb9b207432b9525cc8`. `HardeningB6.test.js` passed 39/39; `HardeningB6OwnershipFencing.test.js` passed 6/6; `HardeningB6TerminalProof.test.js` passed 4/4; the complete `tests/Hardening*.test.js` regression and the Cloudflare WhatsApp Worker unit-test step both passed. No production migration, deployment, clasp push, Worker deployment, or Clinic B sync was performed.

## 9. Explicit non-goals and deployment boundary
- No new Booking Engine, Router, StateMachine, booking lifecycle, tenant datastore, or channel-specific business rules.
- No changes to WhatsApp/Telegram business semantics.
- No merge to `main`, Apps Script deployment, `clasp push`, Worker deployment, secrets/settings change, Clinic B sync, or production Sheets edit under this task.


## 10. R3 implementation note — claim/journal inventory gap

- **VERIFIED** — admission persists the B6 Properties claim before appending OWNERSHIP_ACQUIRED; the two stores cannot be committed atomically.
- **VERIFIED** — the previous recovery inventory was derived only from B6_LIFECYCLE rows, so a process interruption in that window was invisible to the doctor inventory.
- **R3 change** — AppointmentRepository.listB6LifecycleOwnershipClaims() reads only the B6 claim namespace under the existing ScriptLock and returns a redacted operational projection. Owner tokens and raw property values are not exposed.
- **R3 change** — B6LifecycleService.listRecoveryCases() merges claim inventory with journal-derived cases. Claims without a matching blocking journal, malformed claims, and claims associated with terminal/non-blocking journal rows are surfaced as reconciliationRequired and explicitly non-actionable. This is discovery only; it does not release, replace, or mutate ownership.
- **Safety boundary** — no automatic takeover or cleanup is introduced. The inventory fails closed if PropertiesService cannot be read.
- **Compatibility** — no B6_LIFECYCLE or B6_RECOVERY_AUDIT schema change; existing journal rows and M1/M2 terminal semantics remain unchanged.
- **Tests added** — B6-R3-2 proves a seeded claim-without-journal is visible and non-actionable; B6-R3-3 injects failure of the initial lifecycle journal append after durable claim creation, then proves the resulting HELD_UNRESOLVED claim remains discoverable and read-only inspectable without token rotation.

## 11. R4 implementation note — Calendar create correlation and retry

- **VERIFIED gap** — the previous lifecycle create path created a Calendar event and then wrote its operation tag. If tagging failed after event creation, the event existed without a discoverable tag; a repeated create could create a duplicate.
- **R4 change** — each lifecycle event now carries a stable operation marker in its description as part of the initial Calendar create request, before the separate tag write.
- **R4 change** — correlation lookup accepts either the explicit operation tag or the immutable description marker. This allows reconciliation of an event created before a tag-write failure.
- **R4 change** — lifecycle create first searches the operation/time window. Exactly one match is reused; multiple matches fail closed as B6_CALENDAR_CORRELATION_AMBIGUOUS; zero matches permits creation.
- **No external calls under LockService** — Calendar lookup/create remains outside the B6 slot-mutation critical section.
- **Compatibility** — legacy events remain readable through the existing operation tag. No Sheets schema or historical row migration was introduced.
- **Tests added** — HardeningB6CalendarCorrelation.test.js covers create-success/tag-failure/retry, idempotent reuse, duplicate ambiguity, and description-marker discovery.
- **Residual limitation** — this preflight+marker design prevents sequential retry duplicates and recovers tag-write failures. CalendarApp does not provide an atomic compare-and-create primitive here; simultaneous external creates outside the same B6 owner execution remain a risk to be assessed in R8 and the operational recovery contract.

## 12. R3/R5 implementation note — stable recovery identity and active inspection

- **R3 change** — each newly acquired B6 claim now receives a recovery-case identifier in the same PropertiesService write as operation ID and owner token. The initial OWNERSHIP_ACQUIRED journal checkpoint carries that same identifier.
- **R5 change** — recovery inventory marks journal-backed active pre-effect and post-effect cases as inspectable while keeping them non-actionable for recovery mutation.
- **R5 change** — doctor-only read-only inspection now accepts ACTIVE_PRE_EFFECT and ACTIVE_POST_EFFECT as well as unresolved/release-pending states. This exposes the live Availability/Calendar evidence without taking over ownership.
- **Safety boundary** — inspection does not grant permission to recover or release. Active states remain non-actionable; no TTL or automatic takeover is introduced because a running Apps Script execution cannot be proven dead merely from elapsed time or a missing checkpoint.
- **Compatibility** — the existing recovery_case_id journal column is reused; no schema migration or change to M1/M2 terminal states.
- **Test added** — B6-R5-1 proves an ACTIVE_PRE_EFFECT case appears as inspectable/non-actionable and inspection leaves lifecycle rows unchanged.

## 13. R3 lifecycle transition matrix and checkpoint decision

| Current evidence/state | Permitted next state | Required proof | Automatic resource release |
|---|---|---|---|
| No confirmed appointment | No B6 lifecycle operation is admitted | Availability query succeeds and returns zero confirmed rows | No claim and no lifecycle journal row are created; the application returns NO_CONFIRMED_APPOINTMENT |
| Claim acquired, initial journal absent | Reconciliation required / inspect only | Current claim identity plus read-only Availability and Calendar evidence | Never automatic; execution may still be in flight |
| ACTIVE_PRE_EFFECT | ACTIVE_POST_EFFECT or UNRESOLVED | Each subsequent Availability/Calendar side effect is preceded/followed by its own checkpoint; ambiguity becomes UNRESOLVED | No TTL takeover |
| ACTIVE_POST_EFFECT | Terminal proof or UNRESOLVED | Fresh Availability ownership/state + authoritative Calendar evidence | Only after complete terminal proof and RELEASE_PENDING |
| UNRESOLVED / RECOVERY_REQUIRED | HELD_RECOVERY then terminal proof or remain unresolved | Trusted Doctor context, matching operation/case, recovery owner fence, live Availability/Calendar reconciliation | Only after full terminal proof |
| RESOLVED_CHANGE / RESOLVED_CANCEL | RELEASE_PENDING | Independent terminal proof | No release before RELEASE_PENDING |
| RELEASE_PENDING + matching claim | RELEASED after exact token release | Re-verified terminal proof and current claim identity | Conditional release only |
| RELEASE_PENDING + absent claim | RELEASED after trusted closure | Re-verified terminal proof and closure record | No slot mutation |
| RELEASED | Terminal | Journal terminal evidence; no live claim | No further mutation |

**Checkpoint minimization decision (VERIFIED from current call sites):** keep the distinct CHANGE checkpoints for replacement reservation, replacement confirmation, Calendar create attempt, Calendar create result, Calendar ID persistence, old Calendar delete attempt/result, and old slot release. Each brackets a different Availability or external Calendar side effect and closes a distinct crash/timeout window. CANCEL similarly retains target verification, Calendar delete attempt/result, and slot release. Collapsing these into fewer writes would erase whether a side effect was attempted, acknowledged, or durably attached to Availability; no safe reduction is justified by current evidence. The R3 simplification is instead to allocate one recovery identity with the claim, remove Recovery Audit from admission, and make claim/journal disagreement visible.

## 14. R7 metrics contract verification

- **VERIFIED** — M1 `MetricsService` counts only exact terminal pairs: RESOLVED_CANCEL + TERMINAL_CANCEL_PROVEN and RESOLVED_CHANGE + TERMINAL_CHANGE_PROVEN, deduplicated by non-empty operation_id.
- **VERIFIED** — M2 `RateFoundationService` reconstructs appointment episodes from distinct terminal operation IDs and Availability evidence; it treats conflicting identities as period-scoped unavailable evidence rather than guessing or using last-row-wins.
- **VERIFIED** — M1 tests (`HardeningM1.test.js`, `HardeningM1B.test.js`) cover terminal-pair filtering, duplicate operation IDs, missing identities, and source-read failures. M2 tests (`HardeningM2.test.js`, `HardeningM2Rules.test.js`) cover duplicate terminal operations and conflicting operation/slot identity.
- **R7 decision** — no MetricsService or RateFoundationService behavior change is justified. R3/R4 additions preserve the existing terminal state/checkpoint pairs and operation_id identity; intermediate, unresolved, recovery, and release-pending rows remain excluded from terminal counts.

## 15. R6 audit and alert isolation

- **VERIFIED** — B6_RECOVERY_AUDIT is no longer created/validated by ordinary CHANGE/CANCEL admission; B6LifecycleService._ensureStores() requires only the lifecycle journal.
- **VERIFIED** — normal CHANGE completes when the recovery-audit sheet cannot be initialized (B6-R3-1).
- **VERIFIED** — when a lifecycle enters UNRESOLVED, failure of the recovery audit append is recorded diagnostically and does not remove the ownership fence or convert the operation to success.
- **R6 boundary** — recovery decision audit remains a precondition for doctor-directed recovery mutation/release. The lifecycle journal records the accepted recovery decision and operator context before the mutation; the separate audit ledger is retained as an independent durable review record. This is a deliberately narrower exception than normal booking admission.
- **R6 alert behavior** — alert delivery is best-effort. Its Result is captured in diagnostics; it does not release ownership, change lifecycle state, or turn a safe unresolved outcome into a false business success.
- **Test added** — B6-R6-1 injects alert transport failure during Calendar-create failure and proves the patient operation remains unresolved, the old/new appointment evidence remains intact, and the ownership fence is retained.
- **Privacy** — alert payload contains operation/case identifiers and a reason only; no patient phone, name, appointment data, secret, or token is included in the alert message.

## 16. R5 terminal-claim reconciliation

- **R5 change** — recovery can now classify a residual Properties claim whose journal is already RESOLVED_CHANGE, RESOLVED_CANCEL, or RELEASED as a terminal-claim cleanup candidate.
- **R5 change** — the trusted doctor decision CLEANUP_TERMINAL_CLAIM re-reads and matches the claim's operation_id/recoveryCaseId, acquires a recovery execution token, hydrates the original journal, and re-proves the complete terminal state against live Availability and Calendar before releasing the claim.
- **R5 change** — cleanup records RELEASE_PENDING before changing/releasing the claim and appends RELEASED after successful deletion. A failed proof leaves the recovery fence in place; an ambiguous final append leaves a journal RELEASE_PENDING case for the existing closure path.
- **Ownership hardening** — beginB6RecoveryOwnership now rejects a claim whose operation_id differs from the lifecycle being recovered, even if its recoveryCaseId/operator metadata is absent or stale.
- **No unsafe takeover** — this path is available only for already-terminal journal states; ACTIVE_PRE_EFFECT, ACTIVE_POST_EFFECT, and claim-without-journal remain inspection-only and cannot be taken over based on age.
- **Tests added** — B6-R5-2 proves a residual claim after a completed CHANGE is released only after terminal proof and without creating another Calendar event; B6-R5-3 proves an operation-mismatched claim is not taken over.

## 17. R5 — residual terminal-claim reconciliation

- **VERIFIED gap closed** — a RELEASE_PENDING lifecycle with a matching residual HELD_ACTIVE/RELEASE_PENDING claim could not enter CLOSE_RELEASE_PENDING because the prior guard rejected every claim except HELD_RECOVERY. This stranded the exact claim left by an interrupted claim-state update/release.
- **Implementation** — CLOSE_RELEASE_PENDING now accepts only an absent claim or a claim whose operation_id and recoveryCaseId match the RELEASE_PENDING journal case. The existing `beginB6RecoveryOwnership` rotates the token under the claim lock; terminal CHANGE/CANCEL proof is then re-run before release. A claim belonging to another operation/case still fails closed.
- **Idempotency / safety** — no slot or Calendar mutation is performed by this closure path. A matching claim is only fenced to the recovery owner, then re-verified terminal proof and the existing recovery-audit approval precede RELEASE_PENDING release and RELEASED checkpoint.
- **Audit accuracy** — closure evidence records whether a prior claim was present and matched; it no longer incorrectly asserts `claimAbsent` for the residual-claim case.
- **Test added** — B6-R5-2 injects PropertiesService deletion failure after terminal proof, confirms the residual RELEASE_PENDING claim, then retries closure and verifies exact claim removal without changing the already-correct appointment state.

## 18. R6 recovery-audit data minimization

- **R6 change** — new B6_RECOVERY_AUDIT rows store only the last four phone digits in the existing phone column; the full phone is not duplicated into the secondary audit ledger.
- **R6 change** — the raw phone string is also redacted from evidence_summary before append. Recovery case ID and operation ID remain the join keys to the authoritative lifecycle journal.
- **Compatibility** — no column/schema migration; historical rows remain unchanged and readable. New rows are intentionally less identifying.
- **Test added** — B6-R6-2 verifies that the new audit row contains only the phone suffix and that neither full phone nor ownerToken appears in evidence_summary.

## 19. R5 reconciliation result contract

- Claim-only inspection returns the explicit `reconciliationStatus: NEEDS_RECONCILIATION` together with `reconciliationRequired: true` and remains non-actionable. The doctor UI receives an unambiguous state rather than inferring it from an internal lifecycle label.
- Journal-backed active inspection is explicitly `INSPECTION_ONLY`; it does not imply permission to take over or mutate the operation.
- Test coverage asserts the explicit result and confirms inspection leaves the original claim/token unchanged.

## 19. R4/R5 Calendar create-response reconciliation

- **R4 correction** — a durable operation marker alone was insufficient if Calendar created the event but the later tag write/response failed: Availability could still have an empty calendar_event_id, preventing terminal CHANGE proof.
- **R4/R5 change** — verifyReplacementAppointment now accepts a confirmed replacement slot with no persisted event ID only under HELD_RECOVERY. It searches the operation/time window, requires exactly one correlated event, inspects that event against the operation ID, and persists its ID through atomicUpdateB6OwnedSlot using the recovery owner fence.
- **R4/R5 change** — after the fenced Availability repair, recovery appends CALENDAR_EVENT_ID_PERSISTED when the previous durable checkpoint was CALENDAR_CREATE_ATTEMPTED or CALENDAR_CREATE_CONFIRMED. It never calls Calendar create during reconciliation.
- **Safety** — zero or multiple correlated events, a different pre-existing Availability event ID, wrong slot owner/status, or a non-recovery caller all fail closed. Calendar lookup remains outside ScriptLock; only the short Availability write is fenced.
- **Test added** — B6-R4-2 injects a Calendar create-success/post-create response failure, then proves doctor recovery correlates the event, persists its ID, deletes the old event, frees the old slot, and does not create a duplicate.

## 20. R8 regression and final verification

- The hardening workflow runs syntax checks, the targeted booking/calendar/recovery/reschedule/retention/reminder/channel tests, then iterates every `tests/Hardening*.test.js` file. The repository has 79 `*.test.js` files: 77 are included by the full Hardening glob and the two non-Hardening reminder repository/service tests are explicitly run earlier in the workflow.
- The full Hardening glob includes the B6 suite, Calendar correlation, ownership fencing, terminal proof, M1 metrics, M1B/M1C, and M2/M2Rules suites; no metrics behavior change was made because those contracts already satisfy the lifecycle evidence requirements.
- R8 structural guard verifies the single B6LifecycleService owner, the R2 owner-token fence, no Calendar/Messaging call inside the fenced slot mutation, no B6 logic in WhatsApp/Telegram adapters, and no LockService use inside GoogleCalendar.
- The workflow also runs the Cloudflare WhatsApp Worker unit test. A successful CI run is test evidence only; it does not authorize or imply any Worker deployment or Apps Script deployment.

## 21. R8 channel-parity boundary verification

- **VERIFIED** — Router is the shared inbound dispatch boundary. Both WhatsApp and Telegram adapters remain transport/payload boundaries and contain no direct B6LifecycleService, ChangeService, or CancelService invocation.
- **VERIFIED** — confirmed-appointment rescheduling enters the same PatientRescheduleService.begin path from Router; PatientRescheduleService has two call sites for ChangeService.changeConfirmedAppointment: the normal confirmed reschedule and RESCHEDULE_PROCESSING re-entry. Both invoke the same application service and pass no channel-specific B6 argument.
- **VERIFIED** — cancellation is dispatched by the same Router call to CancelService.cancelAppointment(phone).
- **Regression guard** — B6-R8-1 now asserts these structural convergence points in addition to the owner fence and Calendar lock boundary. Existing Telegram/WhatsApp engine parity suites remain part of the full hardening workflow.
- **Scope note** — presentation may differ by channel; operation admission, ChangeService/CancelService, B6 ownership/fencing, and terminal proof remain shared.
