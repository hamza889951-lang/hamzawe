# QM-1 — Reconstructed decisions 1D–10D

Status: **RECONSTRUCTED FROM THE CURRENT IMPLEMENTATION AND TESTS**. This document does not claim to recover the missing original decision contract or Consent Model §13.1 verbatim.

Baseline reviewed: PR #113, branch `qm1/integration`, HEAD `e37306c79e2e32391f1250f8aa43bc8ccd9d7ed9`, base `86de6b5067acd833b9c4abb8b8cc4e58521e811e`.

## Evidence labels

- **VERIFIED** — directly implemented and covered by an automated test or CI evidence.
- **INFERRED** — strongly implied by the implementation/tests, but not an independently approved original decision.
- **ASSUMPTION** — adopted only to make a bounded implementation choice; must not override safety.
- **UNKNOWN** — repository evidence is insufficient.
- **UNTESTED RISK** — code/test evidence exists, but required live Apps Script/device evidence is absent.

## Reconstructed decisions

| ID | Reconstructed decision | Classification | Evidence / boundary |
|---|---|---|---|
| 1D | QM-1 is an additive queue-operator interface. It reads the existing Availability data and delegates attendance decisions to the existing AttendanceService; it does not create a booking or appointment lifecycle. | VERIFIED | `QueueWebApp.js`, `Application/QueueBoardService.js`, `Application/AttendanceService.js`; `HardeningQM1Integration.test.js`, `HardeningQM1Attendance.test.js`. |
| 2D | The board is scoped to one clinic day and includes only the existing RESERVED, CONFIRMED, COMPLETED and NO_SHOW states. Derived booking/attendance labels are presentation values, not persisted lifecycle states. | VERIFIED | `QueueBoardService._isBoardStatus`, `_bookingStateOf`, `_attendanceStateOf`; QM-02 in `HardeningQM1Board.test.js`. |
| 3D | Attendance accepts only MARK_COMPLETED and MARK_NO_SHOW. The only successful appointment transitions are existing CONFIRMED → COMPLETED and CONFIRMED → NO_SHOW transitions through SlotRepository.atomicUpdate and Validators/StateMachine. | VERIFIED | `AttendanceService._applyAttendanceBySlot`, `_commitAndAudit`; QM-14 in `HardeningQM1Attendance.test.js`. |
| 4D | A client cannot assert its own operator identity or authority. The server verifies the signed session, derives operatorId from it, and constructs the trusted enabled-operator list server-side. | VERIFIED | `QueueWebApp.mark`, `QueueAccessService.verifyToken`, `AttendanceService._validateQueueOperator`; QM-15 in `HardeningQM1Attendance.test.js` and P5 entry tests. |
| 5D | Operator access is PIN-based and limited to enabled queue operators. Owner-only management functions separately check QueueOwnerContext; no client role or owner flag is trusted. | VERIFIED | `QueueAccessService.login`, `verifyToken`, `_requireOwner`; `QueueOwnerContext.js`; P1/P2/P5 tests. |
| 6D | Sessions are signed, time-limited and invalidated by the existing epoch and operator sessionsNotBefore checks. Multiple independently issued sessions are compatible with the implementation; revoking the epoch invalidates all existing sessions. | VERIFIED | `QueueAccessService.login`, `verifyToken`, `ownerRevokeSessions`; P2 Access tests. Exact UX persistence behavior is separately approved under 1E–9E. |
| 7D | Cache is a best-effort login-throttling aid only. Cache failure may weaken throttling but must not authenticate an incorrect PIN or bypass signed-token verification. | VERIFIED | `QueueAccessService._readThrottle`, `_recordFailure`, `verifyToken`; P1/P2 Access tests. This is not a claim that Cache provides durable rate limiting. |
| 8D | The ordinary board exposes patient name and masked phone only. Full phone disclosure is a separate server-side action requiring a current booking token and an eligible active booking state; phone must not be included in ordinary board DTOs or diagnostics. | VERIFIED | `QueueBoardService._entryFromRow`, `revealPhone`; `QueueWebApp.revealPhone`; QM-02/QM-09 and current phone-disclosure regression. |
| 9D | A queue attendance request is bound to the booking the operator saw using the booking token (slot_id + phone + calendar_event_id); slot_id alone is insufficient because it can be reused. Stale requests fail closed. | VERIFIED | `QueueBookingToken.js`, `AttendanceService._applyAttendanceBySlot`; attendance and board tests. |
| 10D | B6 lifecycle ownership must be checked against the fresh slot while the existing shared ScriptLock is held, before the StateMachine transition/write. Ownership read failure or an active/unknown claim blocks attendance. Queue attendance must not call Calendar. | VERIFIED (code path); UNTESTED RISK (live contention) | `AttendanceService._checkLifecycleOwnershipWithinScriptLock`, `_applyAttendanceBySlot`, `SlotRepository.atomicUpdate`; B6 ownership/fencing tests in the QM-1 attendance suite. A deterministic unit test is not proof of cross-execution contention behavior in Apps Script. |

## Owner-approved interpretations (separate from 1D–10D)

The owner explicitly approved the nine review-derived operational interpretations 1E–9E in PR #113 comment dated 2026-12-09. They are not represented as recovery of the original wording:

1. Page shell may load; queue data requires a valid operator session.
2. Enabled operators manage attendance; owner manages operators/settings.
3. Valid session may be restored from sessionStorage after refresh.
4. One operator may hold independent concurrent sessions on multiple devices; revoking one does not revoke others.
5. Full phone disclosure is separate and operationally authorized, not part of ordinary board data.
6. Attendance validates booking token and rejects stale booking actions.
7. Queue-load failure offers retry and never presents stale data as current.
8. Attendance failure is not reported as success before persistence is verified.
9. Session expiry hides patient data and returns to sign-in.

Usability constraint: keep the interface simple for non-technical clinic staff; security and lifecycle details remain server-side.

## Explicitly unresolved

- **Consent Model §13.1: UNKNOWN.** No original text or repository artifact was found in the reviewed tree. The queue implementation contains no consent-capture or consent-state persistence contract. Do not infer patient consent, legal basis, retention, or disclosure permission from operator login or the existence of a booking.
- **Malformed-row policy (D-03 implementation):** a board-state row must have a non-empty `slot_id`, non-empty `phone` (booking identity / B6 ownership key), and a valid `sort_key` with a real `YYYYMMDDHHmm` date/time. Duplicate `slot_id` values within the requested day and unknown status values fail the board closed. Known non-board states FREE/CANCELLED/EXPIRED are excluded. `patient_name` and `calendar_event_id` remain optional; missing Calendar correlation is surfaced by the existing board flag and must not hide a valid appointment. Failures expose only a stable generic code/reason, never row content or PII.
- **Live B6 concurrency:** the current code places the ownership read in the atomic callback; real concurrent Apps Script execution remains an UNTESTED RISK until exercised in a controlled staging environment.
- **OwnerContext on a deployed web app:** active-user email availability depends on Apps Script execution context. It fails closed; the real owner workflow requires E2 staging verification.
- **E1–E10 / QM-54:** real Apps Script and physical-device checks remain separate from local mocks and GitHub Actions.

## Change control

This reconstruction documents observable behavior. It does not authorize changes to booking semantics, patient consent, access policy, deployment, production data, or the original Calendar Add-on path. Any future change to one of those boundaries requires a separate explicit decision and tests.

## Subsequent additive decision — QM-11D (day navigation)

This is a new additive policy, not a recovered 1D–10D clause. See [QM1_DAY_NAVIGATION_READ_ONLY_CONTRACT.md](QM1_DAY_NAVIGATION_READ_ONLY_CONTRACT.md).

- **VERIFIED implementation intent**: current clinic day remains the default; previous/next arrows select a day; selected-day identity is retained by polling and refresh; cross-day `sinceVersion` reuse is prevented.
- **OWNER-REVIEWABLE ASSUMPTION**: permitted window is 30 calendar days before and after the current clinic day.
- **VERIFIED safety boundary in source**: non-current days are read-only; attendance and full-phone disclosure are guarded server-side; current-day Settings are not reused to calculate bus numbers for another day.
- **UNTESTED RISK**: deployed Apps Script and real-device validation remain required; no deployment is performed by this change.
