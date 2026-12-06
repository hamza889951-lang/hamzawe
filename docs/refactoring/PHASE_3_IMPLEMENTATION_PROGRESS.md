# Phase 3 — Implementation Progress

**Status:** COMPLETED WITH DOCUMENTED LIMITATIONS  
**Branch:** `refactor/operation-centric-cleanup`  
**PR:** #105 — OPEN / DRAFT / NOT MERGED  
**Frozen contract:** `PHASE_3_IMPLEMENTATION_CONTRACT.md`

This is an execution log. It does not alter the frozen implementation contract.

## Package P3-5 — WhatsApp inbound diagnostic privacy

**Status:** IMPLEMENTED — REGRESSION VERIFIED ON PRIOR PACKAGE HEAD

- `Webhook.js` no longer stores `e.postData.contents` when WhatsApp payload parsing fails.
- The log now records the bounded diagnostic `INVALID_OR_UNVERIFIED_ENVELOPE`.
- `tests/HardeningTelegramT1.test.js` includes a sentinel payload test asserting that the raw body and phone-like sentinel do not appear in emitted logs.
- Hardening Regression run `47545057953` (#1266) completed SUCCESS on package head `6b2f7ca109e992b24afa54d22ac074ee26969432`.
- This run predates the P3-1 commits below; it is not evidence for the current branch HEAD.

## Package P3-1 — Conversation transition persistence integrity

**Status:** IMPLEMENTED — TARGETED TESTS ADDED — FINAL CI NOT YET VERIFIED

### Source changes

- `ConversationRepository.js`
  - All four named patient transition operations now return the underlying `Result`.
  - `_updateState()` validates the phone and state.
  - It validates that every requested transition field exists in the explicit Conversations schema before writing. This prevents the Sheets adapter's silent unknown-column omission from being treated as success.
  - It maps a missing row (`updateRowByColumn() === false`) to `CONVERSATION_NOT_FOUND`.
  - It maps thrown persistence errors to `CONVERSATION_STATE_WRITE_FAILED`.
  - It returns `Result.ok({ phone, state })` only after the update call reports completion.
- `Application/BookingService.js`
  - MENU_MAIN, WAITING_CONFIRMATION, BOOKED, and reset paths now stop instead of returning a successful state progression when persistence fails.
  - If reservation succeeded but the conversation transition failed, the result identifies the already-reserved `slotId`; no unsafe slot release or booking lifecycle change is attempted.
  - If appointment confirmation succeeded but BOOKED persistence failed, the operation returns an explicit synchronization failure with the `slotId`; it does not falsely claim the conversation transition succeeded.
- `Changeservice.js`
  - A successful replacement reservation followed by failed WAITING_CONFIRMATION persistence now returns an explicit failure and identifies the replacement `slotId`.
- `Application/CancelService.js`
  - A completed cancellation followed by failed MENU_MAIN persistence is surfaced distinctly; cancellation lifecycle behavior is not rewritten.
- `Application/ActiveAppointmentReconciliationService.js`
  - Stale BOOKED reconciliation now checks the reset Result before its existing read-back verification.

### Tests added / updated

- New `tests/HardeningConversationStatePersistence.test.js` covers successful transition, missing row, thrown write, missing schema columns, invalid phone, and propagation through all four named operations.
- `tests/HardeningB1.test.js` now asserts that a reservation is not reported as WAITING_CONFIRMATION when the conversation write fails.
- `tests/HardeningLiveReservationCanonicalTime.test.js` mock now honors the Result contract.
- `tests/HardeningStaleBookedReconciliation.test.js` mock now returns explicit success/failure Results and preserves the reset-failure regression.

- A third full-regression run `47545900129` (#1277) found a deeper caller of the same shared helper: `setDisruptionSession()` and `clearDisruptionSession()` ignored the new `_updateState()` Result. This made a failed M4-F proposal persistence look successful and bypassed the existing candidate cleanup path (M4F-56). This is a verified latent defect, not a test-only mismatch.
- Fixed both repository callers to propagate failure using their existing M4-F / disruption error codes. The frozen contract now records this P3-1 clarification; M4F-56 is mandatory regression coverage. No M4-F lifecycle behavior was changed.

### Important limitation

Google Sheets is not transactional. If `updateRowByColumn()` writes one discontiguous range and a later range throws, this operation reports failure but cannot roll back the already-written range. This package prevents false success; it does not claim atomic multi-range transactions. A later recovery contract may be needed if partial state writes are observed.

### CI

The last completed CI run available is `47545057953` (#1266), SUCCESS on `6b2f7ca109e992b24afa54d22ac074ee26969432`. It predates P3-1. No CI run has yet been observed for the current P3-1 HEAD; do not treat local/source-level test additions as CI evidence.

### CI iteration / fixture correction

- First P3-1 validation run `47545716707` (#1273) failed in the full regression at `HardeningB1.test.js`: two ChangeService test doubles still returned `undefined` from `moveToWaitingConfirmation`, while production now correctly requires the frozen Result contract.
- Production behavior was not the cause of those two failures. Updated both test doubles to return `Result.ok(...)`.
- The next run must validate the corrected fixtures and all P3-1 changes on its exact HEAD.

- Second P3-1 regression run `47545806281` (#1275) passed all targeted workflow steps and reached the full suite, but exposed a second set of legacy test doubles: ChangeService stubs in B1 and the B6 CancelService fixture still returned `undefined` for transition/reset operations. Updated these fixtures to return the production `Result` shape. No booking/B6 production semantics were changed. Fresh CI is required on the resulting HEAD.

## Package P3-2 — Doctor UX coherent session read

**Status:** IMPLEMENTED — TARGETED TESTS ADDED — CI PENDING

- `getDoctorControlUxSession()` now validates the union of base doctor-session and UX columns in one schema read.
- It builds the base draft and UX projection from the same Conversations row snapshot.
- The repository-internal snapshot retains the row only for a same-critical-section mutation; the public DTO does not expose storage details.
- Expected structural count: one explicit schema read + one conversation point-read for retrieval (the point-read adapter performs its own key-column/header lookup as part of its normal implementation).

## Package P3-3 — Doctor UX mutation serialization

**Status:** IMPLEMENTED WITH DOCUMENTED GLOBAL-LOCK LIMITATION — TARGETED TESTS ADDED — CI PENDING

- `updateDoctorControlUxSession()` now owns the full fresh read → patch merge → write → read-back verification sequence.
- `setDoctorControlUxSession()` and `setDoctorControlSession()` share the same serialization boundary, so no doctor-session writer bypasses it.
- Doctor UX reads use the same lock boundary to avoid observing a multi-range write in progress.
- New `tests/HardeningConversationDoctorSession.test.js` covers one-snapshot reads, schema failure, fresh patch merge, deterministic contention/retry without lost fields, lock timeout, write/read-back failures, and shared writer lock identity.
- Important infrastructure fact: `Infrastructure/Lock.js` uses the global Apps Script `ScriptLock`; its key is diagnostic only, not a true per-phone lock. The implementation therefore uses stronger script-wide serialization, held only around Sheets read/write/verify and never network I/O. This creates brief contention with unrelated operations that use ScriptLock. A real keyed lock is deferred; no unsafe PropertiesService lock emulation was added.
- The frozen contract now records this constraint explicitly. Do not describe P3-3 as per-phone locking.

## Package status snapshot

- P3-1: implemented; covered by full hardening regressions.
- P3-2 / P3-3: implemented; verified in run #1286.
- P3-4: intentionally deferred because the second BookingService lookup is a freshness guard.
- P3-5: implemented; verified by run #1266 and later regressions.
- P3-6: implemented; verified by run #1292.
- P3-7: implemented; fresh-snapshot reuse and operation-count assertions added; verified in run #1323.
- P3-8: shared patient intent catalog already existed. This follow-up derives WhatsApp doctor decoding from the outbound map and rejects inherited object keys; verified in run #1323.
- Phase 3 remains IN PROGRESS until current-head CI and package review are complete.

## Operational limits honored

No merge, deploy, Apps Script execution, clasp operation, production Sheets/Calendar access, secret/configuration change, Worker deployment, Meta/Telegram webhook change, or Phase 4 work was performed.


### P3-2 / P3-3 CI iteration

- Run `47546470317` (#1284) passed all targeted workflow steps but the full suite failed in the newly added `HardeningConversationDoctorSession.test.js` fixture: the Config stub omitted `CONVERSATION_STATE` vocabulary required by repository initialization/setup.
- Added the explicit conversation-state vocabulary to the test fixture. This was a test harness correction; production source was unchanged. A fresh CI run is required on the updated HEAD.


## P3-1 / P3-2 / P3-3 — Regression verification

**Status:** VERIFIED ON HEAD `ac66891a22ff717510fab4933616a6bebba7f01b`

- CI run `47546556192` (#1286) SUCCESS.
- Full Hardening Regression passed.
- New doctor session suite: 7/7 PASS.
- Conversation persistence suite: 6/6 PASS.
- M4F-56 cleanup/recovery regression PASS.
- WhatsApp parse-failure privacy regression T1-W6b PASS.
- This CI run predates the P3-6 changes below.

## Package P3-6 — Explicit Telegram proactive delivery outcome

**Status:** IMPLEMENTED — TARGETED TESTS ADDED — CI PENDING

- `MessagingPolicyService` now distinguishes SENT, NOT_ATTEMPTED, DEFINITELY_NOT_SENT, and UNKNOWN.
- WhatsApp fallback remains permitted when Telegram was not attempted (disabled/unconfigured/no binding/unreadable binding) or the Worker explicitly rejected a request before delivery.
- WhatsApp fallback is suppressed when the Telegram outcome is ambiguous; the caller receives `TELEGRAM_PROACTIVE_OUTCOME_UNKNOWN`.
- `TelegramAdapter` now maps explicit pre-upstream configuration/redirect rejection separately from ambiguous upstream/network outcomes. Its identical-body/requestId retry behavior is preserved.
- Added `tests/HardeningMessagingPolicyTelegramFallback.test.js` and T4-O4 adapter outcome coverage.
- No exactly-once guarantee is claimed; this only prevents cross-channel fallback after an ambiguous Telegram result.

## Package P3-4 — Router / BookingService lookup consolidation

**Status:** DEFERRED — SAFETY GUARD RETAINED

The duplicate lookup is real, but the Router lookup is used to select special conversation routes (reschedule/disruption/BOOKED/doctor), while BookingService's later lookup is a freshness check at the business boundary. The existing Sheets/Lock infrastructure has no safe way to hand off an immutable row snapshot with a freshness guarantee without either another read or holding the global ScriptLock across booking work (which can nest with slot operations and cause contention). Removing the second read now would trust stale state under concurrent inbound requests. No read was removed; the duplicate is intentionally retained until a safe dispatch-context/locking contract can be proven.



### P3-6 regression contract update

- Run `47546910905` (#1290) passed syntax and all targeted workflow steps, but full regression correctly rejected the old T5-X3 expectation that an ambiguous Telegram Worker outage should fall back to a WhatsApp template.
- Updated T5-X3 to assert the new frozen behavior: `TELEGRAM_PROACTIVE_OUTCOME_UNKNOWN`, no WhatsApp template/text send, and explicit diagnostic logging. This is a deliberate behavior-contract correction, not suppression of a legitimate failure.
- Fresh CI is required on the updated HEAD.


### P3-6 CI verification

**Status:** VERIFIED

- CI run `47547041570` (#1292) SUCCESS on `4136bd117e00aa6d9def4ac6d583e804fe6b54e7`.
- Full Hardening Regression passed, including updated T5-X3.
- T4-O4 verifies explicit pre-upstream configuration/redirect rejection is typed separately from ambiguous Worker response.
- `HardeningMessagingPolicyTelegramFallback.test.js`: 6/6 PASS.
- No exactly-once delivery claim; ambiguous Telegram outcomes no longer cause automatic WhatsApp fallback.



## Package P3-7 — Patient reschedule session operation reduction

**Status:** IMPLEMENTED — TARGETED TEST UPDATED — CI PENDING

- Added an internal fresh reschedule snapshot that carries the row read under the existing `patient-reschedule:<phone>` lock.
- `updatePatientRescheduleSession()` now reuses that snapshot for patch merge and phone-keyed write targeting.
- The same operation skips its second schema-header check because the union reschedule schema was validated in the same locked snapshot.
- The existing write-result check and `_verifyRescheduleSessionPersisted()` read-back remain.
- The rescheduling state lifecycle, old-slot ownership, candidate validation, and lock boundary are unchanged.
- Updated `tests/HardeningPatientRescheduleSessionRepository.test.js` to assert one schema read, one initial point-read plus one read-back, and one consolidated write for an update.
- This is a reduction in repository operations, not a claim of a transactional Sheets write.

## Package P3-8 — Shared patient interactive intent seam

**Status:** IMPLEMENTED — PARITY TEST ADDED — CI PENDING

- Added immutable `Domain/PatientInteractiveIntentMap.js` as the single source of truth for the 15 patient button IDs mapped to canonical application inputs.
- WhatsApp composes the shared patient map with its separate WhatsApp-only doctor-control mapping.
- Telegram resolves the shared map lazily (preserving Apps Script cross-file load-order independence) and continues to reject doctor/admin button IDs.
- Provider-specific parsing, Telegram callback syntax, WhatsApp doctor controls, labels, rendering, contact ownership, and transport errors remain in their respective adapters.
- Added `tests/HardeningPatientInteractiveIntentMap.test.js` for all shared patient mappings and WhatsApp-only doctor-control behavior; updated adapter test harnesses to load the shared catalog.



### P3-7 / P3-8 CI iteration

- Run `47547698558` (#1307) passed syntax and all earlier targeted checks, including WhatsApp doctor interactive transport. The targeted Telegram Worker transport suite then failed T3-I4 because its isolated test VM loaded `TelegramAdapter.js` without the newly extracted shared patient intent catalog; the adapter correctly resolves that catalog lazily at parse time.
- Updated `HardeningTelegramT3Worker.test.js` to load `Domain/PatientInteractiveIntentMap.js` before the adapter. This is a test harness dependency correction; Worker behavior and production transport contracts were unchanged.
- Fresh CI is required on the updated HEAD.


### P3-8 parity test fixture correction

- Run `47547808546` (#1309) passed syntax and all targeted workflow steps, including Telegram T3/T4 and WhatsApp doctor transport. The full regression then marked the new parity test as `SUITE_ERROR`.
- Root cause: the shared catalog is a top-level `const` in the VM context (correct for production), but the test attempted to read it as a sandbox object property. Exposed it explicitly from the test VM; production code was unchanged.
- Fresh full regression is required on the updated HEAD.


### P3-8 dynamic callback regression correction

- Run `47547936332` (#1313) passed syntax but the targeted WhatsApp doctor transport suite exposed a real regression: when a patient button ID was not in the shared static map, the parser retained its initial empty-string canonical value, so the existing dynamic `RESCHEDULE_SELECT_DATE:<date>` / slot callback validation was skipped.
- Fixed the adapter to set the unresolved mapping to `undefined` before the bounded dynamic callback checks. This preserves the existing dynamic reschedule callback contract; no Telegram capability was widened.
- Fresh CI is required on the updated HEAD.


### P3-7 / P3-8 current implementation notes

- P3-7 update path now performs one explicit reschedule schema validation, one locked fresh conversation point-read, one consolidated write, and the existing read-back verification. This is an operation-count reduction only; it does not make Sheets transactional.
- P3-8 refinement removes the second manually maintained WhatsApp doctor intent decoding table. Inbound WhatsApp doctor transport IDs are decoded by reversing the outbound intent map; the legacy `DOCTOR_DONE_DAYS` ID remains an explicit compatibility alias.
- WhatsApp static intent resolution now uses own-property checks. This rejects inherited keys such as `constructor`, `__proto__`, and `toString` rather than treating object prototype members as valid intents.
- The shared patient catalog remains the only patient intent catalog; Telegram continues to accept patient IDs only. WhatsApp-only doctor control remains isolated in WhatsAppAdapter.
- Dynamic `RESCHEDULE_SELECT_DATE:<date>` and `RESCHEDULE_SELECT_SLOT:<id>` parsing remains after static map lookup and is unchanged semantically.

### P3-7 / P3-8 CI history and current status

- Run `47547698558` (#1307) exposed the Telegram T3 test VM missing the shared patient catalog; the fixture was corrected.
- Run `47547808546` (#1309) exposed a test-only VM global visibility issue in the parity suite; the test now explicitly exposes the top-level catalog.
- Run `47547919186` (#1312) and follow-up run `47547936332` (#1313) exposed the dynamic reschedule callback regression caused by the new static decoder. The button branch now initializes unresolved values to `undefined` before the existing bounded dynamic callback checks.
- Current verified branch HEAD is `ddd584ac66dd5139dc30fb50cb99b37e1b2896e4`; Hardening Regression run `47548047126` (#1316) is IN_PROGRESS. No final result is claimed yet.


### P3-8 doctor mapping test contract correction

- Run `47548047126` (#1316) passed all targeted steps but the full regression found a stale structural assertion in `HardeningDoctorReportInteraction.test.js`: it expected a duplicated literal inbound doctor map, while the adapter derives inbound doctor intents from its existing outbound provider-neutral map through `_doctorIntentFromMetaId()`.
- Updated the assertion to verify the reverse-derived mapping and preserve the explicit `DOCTOR_DONE_DAYS` compatibility alias. The doctor transport behavior remains WhatsApp-only; this is a test contract alignment with the existing single-source implementation.
- Fresh CI is required on the updated HEAD.


### P3 focused-test visibility

- Run `47548153231` (#1319) passed all workflow-targeted steps but the full regression still classified `HardeningPatientInteractiveIntentMap.test.js` as `SUITE_ERROR`, without surfacing the underlying exception in the M4F aggregate output.
- Added the Phase 3 focused suites (conversation persistence, doctor session, Telegram fallback, patient intent parity, and reschedule repository) as explicit CI steps. This makes any fixture/runtime failure directly visible and keeps those tests independently gated.
- Fresh CI is required on the updated HEAD.


### P3-8 parity suite VM fixture correction

- Run `47548153231` (#1319) passed all targeted workflow steps, including WhatsApp doctor transport, then the full regression reported `HardeningPatientInteractiveIntentMap.test.js :: SUITE_ERROR`.
- Inspection found the test VM exposure string used a literal backslash+n instead of a newline before `this.PatientInteractiveIntentMap = PatientInteractiveIntentMap;`, making the appended JavaScript invalid. Corrected the fixture to use an actual newline escape.
- This is test-only. Adapter behavior and the WhatsApp-only doctor / Telegram patient-only boundary are unchanged.
- Fresh full regression is required on the new HEAD.


## P3-7 / P3-8 — Final CI verification

**Status:** VERIFIED ON IMPLEMENTATION HEAD `a658b286f79f8f52f47a8254639477d4bcf84d6e`

- Earlier Hardening Regression run `47548357776` (#1323) passed on `cd51b42d700b8a20227885505f22b5e9d46d17ac`; the final current-code verification is run #1330 below.
- All targeted workflow steps: PASS.
- Full `tests/Hardening*.test.js` regression: PASS.
- Patient reschedule repository operation test: 9/9 PASS, including the one-schema-read / one-fresh-point-read / one-write / existing-read-back contract.
- Patient interactive intent parity: 15/15 shared patient IDs PASS across WhatsApp and Telegram.
- WhatsApp-only doctor control reverse-map and legacy compatibility tests: PASS.
- Dynamic reschedule date/slot callbacks: PASS.
- Doctor report interaction contract: PASS.
- Conversation persistence: 6/6; doctor session: 7/7; Telegram proactive fallback policy: 6/6.
- M4F-56 recovery cleanup regression: PASS.
- Earlier failed CI attempts were corrected at their root causes; they are retained above as audit history, not represented as current failures.


### P3-8 shared catalog VM exposure correction

- Run `47548272415` (#1321) exposed the parity fixture's remaining VM source-append problem before the new focused suite could run. Changed the shared catalog declaration to a single global `var` (still immutable via `Object.freeze`) and simplified the test loader to use that exported VM global directly.
- The catalog remains a single source of truth and is lazily consumed by the Telegram adapter, so cross-file evaluation order remains safe.
- Fresh CI is required on the updated HEAD.


### P3-8 focused test syntax correction

- Run `47548463993` (#1326) passed syntax and earlier transport tests, then the newly explicit patient intent parity test failed at parse time because the previous VM-loader simplification left a duplicate `sandbox);` fragment.
- Removed the stray fragment. This is test-file syntax only; production map and adapters were unchanged.
- Fresh CI is required on the updated HEAD.


### P3-7 / P3-8 — Current implementation HEAD verification

**Status:** VERIFIED

- Hardening Regression run `47548589992` (#1330) on `a658b286f79f8f52f47a8254639477d4bcf84d6e`: **SUCCESS**.
- Syntax checks, every targeted workflow step, and the full `tests/Hardening*.test.js` regression: PASS.
- The explicit Phase 3 focused-test group also passed: Conversation persistence 6/6; doctor session 7/7; Telegram fallback 6/6; patient intent parity 15 shared IDs; patient reschedule repository 9/9.
- WhatsApp doctor report interaction symmetry, WhatsApp interactive transport, Telegram T3/T4, dynamic reschedule callbacks, and M4F-56 recovery proof: PASS.
- Current PR remains OPEN / DRAFT / NOT MERGED. No merge, Apps Script/clasp operation, live Sheets/Calendar access, Cloudflare deployment, or production configuration change was performed.


### P3-8 parity VM loader simplification

- Run `47548568393` (#1329) passed syntax and all prior targeted transport suites, then the explicit parity suite failed to parse due a malformed newline-escaped source concatenation in its VM loader.
- Replaced the concatenated loader with direct VM evaluation and explicit retrieval of the global map/adapters. This removes string-escaping ambiguity from the test harness.
- Fresh CI is required on the updated HEAD.


## Latest verified checkpoint — 2026-12-05

**HEAD tested:** `c48c7862b72c0594c88768a93b646dcd5195cd81`  
**CI:** Run `47548705399` (#1333) — SUCCESS  
**Workflow:** Hardening Regression  
**PR #105:** OPEN / DRAFT / NOT MERGED

Focused Phase 3 suites on this HEAD:
- Conversation persistence: 6/6 PASS.
- Doctor session coherent-read / mutation: 7/7 PASS.
- Telegram proactive fallback policy: 6/6 PASS.
- Shared patient intent parity: all 15 shared patient IDs PASS; WhatsApp-only doctor controls preserved.
- Patient reschedule repository: 9/9 PASS.
- Existing Telegram T3/T4 and WhatsApp doctor interactive transport suites PASS.
- Full Hardening Regression PASS, including M4F-56, updated T5-X3, and existing booking/channel regressions.

### Phase package status

| Package | Status | Evidence / limitation |
|---|---|---|
| P3-1 Conversation transition persistence | VERIFIED | Results propagated through ordinary and disruption state writers; failure paths covered |
| P3-2 Doctor UX coherent read | VERIFIED | One explicit schema read + one conversation point-read; same row snapshot |
| P3-3 Doctor UX mutation serialization | VERIFIED WITH LIMITATION | Global ScriptLock critical section; no true per-phone mutex in current Lock primitive |
| P3-4 Router / BookingService lookup consolidation | VERIFIED / CLOSED | Implemented one Conversation point-read on ordinary patient Router→BookingService path; special-route and BOOKED authoritative reads remain distinct |
| P3-5 WhatsApp inbound privacy | VERIFIED | Raw malformed payload no longer logged; sentinel test passes |
| P3-6 Telegram proactive outcome | VERIFIED | Ambiguous outcomes suppress WhatsApp fallback; explicit rejection/no-attempt can fall back |
| P3-7 Reschedule operation reduction | VERIFIED | One schema check + one fresh row snapshot + retained read-back; lock/lifecycle unchanged |
| P3-8 Shared patient intent seam | VERIFIED | 15 immutable shared mappings; Telegram doctor/admin remains rejected |

### Residual technical debt / untested risks

1. P3-4 duplicate Router → BookingService lookup remains intentionally. No safe snapshot/freshness handoff was demonstrated.
2. P3-3 uses the global Apps Script ScriptLock, not a per-phone lock. It can briefly contend with unrelated operations that use ScriptLock. No keyed lock emulation was introduced.
3. Real parallel Apps Script executions were not run. Lock behavior is covered by deterministic repository tests, not a live multi-execution staging test.
4. Google Sheets multi-range writes are not transactional; the conversation Result contract reports failures but cannot roll back a partially completed range write.
5. Telegram delivery is not exactly-once. Unknown provider outcomes are now surfaced and cross-channel fallback is suppressed, but retries at later application/provider layers may still require idempotency design.
6. No live WhatsApp, Telegram, Apps Script, Sheets, Calendar, Worker, Meta, or Hub integration test was performed in this phase.

### Phase verdict

**PHASE 3 COMPLETED WITH DOCUMENTED LIMITATIONS**

The implemented packages P3-1 through P3-8 are complete within the frozen Phase 3 scope. P3-4 was subsequently implemented under the existing contract clarification and verified on implementation HEAD `6f805c4bc8769008e0e7901637d0837c54196e0c` by Hardening Regression run #1341 (`47624142027`) — SUCCESS. The ordinary patient Router→BookingService path performs one Conversation point-read; special-route session reads and BOOKED Availability reconciliation remain separate authoritative checks. The complete regression was then rerun successfully on the final Phase 4 PR HEAD `e6ead7b898e15b38fe66ed35470f53633041d75a` by run #1356 (`47626306920`), which includes the Phase 3 code. Accordingly, Phase 3 is COMPLETED with the limitations below retained as debt / untested risk, not as incomplete packages.


## P3-4 final implementation — 2026-12-06

**Status: IMPLEMENTED — CI PENDING.**

- Removed Router's direct Conversation lookup.
- Added the BookingService-owned router entry and bounded special-state directive.
- Ordinary patient routes now perform one Conversation point-read instead of two.
- Preserved direct BookingService entry compatibility.
- Added stale source-state validation to reschedule entry.
- Preserved special-session reads, BOOKED Availability reconciliation, B6, LockService, and slot-level atomic updates.
- Added a focused lookup-consolidation regression test and reschedule stale-state coverage.
- No Apps Script/clasp, live Sheets/Calendar, Worker, Meta, Telegram configuration, deployment, or merge operation was performed.

Exact implementation SHA and CI result will be recorded after the final-head workflow completes.


## P3-4 final verification — 2026-12-06

**Implementation HEAD:** `6f805c4bc8769008e0e7901637d0837c54196e0c`  
**Hardening Regression:** run `47624142027` (#1341) — **SUCCESS** on that exact SHA.

- Syntax checks: PASS.
- Targeted booking, rescheduling, stale BOOKED reconciliation, doctor/channel, and other configured workflow checks: PASS.
- New `HardeningRegressionRouterBookingLookup.test.js`: PASS.
- Updated `HardeningPatientRescheduleService.test.js` stale source-state check: PASS.
- Full `tests/Hardening*.test.js` regression: PASS.
- No merge, Apps Script/clasp, deployment, live Sheets/Calendar access, Worker/Meta/Telegram configuration, or production-side operation occurred.

**P3-4: VERIFIED / CLOSED.** The ordinary patient Router→BookingService path now performs one Conversation point-read. Special-route session and Availability reads remain intentionally separate and are not classified as duplicate ordinary lookups. PR #105 remains OPEN / DRAFT / NOT MERGED.


## Phase 3 final closure reconciliation — 2026-12-06

**Final Phase 3 package:** P3-1 through P3-8 — COMPLETED.  
**P3-4 implementation HEAD:** `6f805c4bc8769008e0e7901637d0837c54196e0c`.  
**P3-4 verification:** Hardening Regression #1341 (`47624142027`) — SUCCESS on that exact SHA.  
**Subsequent full-regression revalidation:** Hardening Regression #1356 (`47626306920`) — SUCCESS on final PR HEAD `e6ead7b898e15b38fe66ed35470f53633041d75a`.

The earlier P3-4 deferral was superseded by the implementation and verification recorded in the sections above. The earlier partial-completion verdict is historical and is superseded by this closure reconciliation. No P3 package was skipped or removed from scope.

**Retained limitations:** global ScriptLock contention in doctor UX; no live parallel Apps Script execution; Sheets multi-range non-atomicity; no exactly-once guarantee for Telegram/provider delivery; no live provider/Worker/Hub/Sheets/Calendar acceptance tests. These remain OPEN / UNTESTED RISK and are not claimed resolved by Phase 3.
