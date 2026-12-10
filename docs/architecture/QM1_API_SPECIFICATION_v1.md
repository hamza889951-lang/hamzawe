# QM-1 API Specification — API1-QM v1 (implementation-aligned)

Status: **FROZEN BASELINE SPECIFICATION FOR REVIEW**. This specification is reconstructed from the current `QueueWebApp.js`, `QueueAccessService.js`, `QueueBoardService.js`, `AttendanceService.js`, `QueueUI.html`, and tests. It replaces the missing standalone artifact for the current PR; it does not claim to reproduce the missing original PDF/contract verbatim.

Reviewed baseline: PR #113, branch `qm1/integration`, HEAD `e37306c79e2e32391f1250f8aa43bc8ccd9d7ed9`.

## 1. Transport and envelope

Browser transport is Apps Script `google.script.run`. These are global server functions, not REST routes. Calls are asynchronous.

Success envelope:

```json
{ "ok": true, "data": {}, "serverNowMs": 0 }
```

Failure envelope:

```json
{ "ok": false, "code": "STABLE_ERROR_CODE", "message": "Arabic user-safe message", "retryable": false }
```

`retryAfterSec` is present only for `QUEUE_LOGIN_LOCKED` when a valid bounded retry delay is available. The server does not expose Result.details, stack traces, raw storage errors, PINs, session tokens in diagnostics, or full phone numbers in ordinary board responses.

## 2. Browser-callable functions

### 2.1 `QUEUE_login(operatorId, pin)`

- `operatorId`: string; normalized server-side against the operator ID pattern.
- `pin`: string; 6–64 characters.
- Success `data`: `{ token, expiresAtMs, operator: { id, label } }`.
- Token is returned only to the authenticated browser session and stored by the UI in sessionStorage. Never log or persist it in repository artifacts.
- Invalid credentials are deliberately non-specific.

### 2.2 `QUEUE_getBoard(token, dayKey?, sinceVersion?)`

- `token`: required signed session token.
- `dayKey`: optional canonical `YYYYMMDD`; omitted/null/empty means current clinic day derived from `Clock.now()` and clinic timezone (manifest: `Asia/Baghdad`, UTC+3).
- `sinceVersion`: optional string; if equal to the current boardVersion, response is unchanged and omits entries/stats.
- Success data (changed):
  `{ dayKey, generatedAtMs, boardVersion, entries, stats, degraded }`.
- Success data (unchanged):
  `{ dayKey, generatedAtMs, boardVersion, unchanged: true }`.
- Each entry is a DTO: `{ slotId, busNumber, patientName, phoneMasked, status, bookingState, attendanceState, bk, flags }`. It must not contain raw Availability columns, full phone, row numbers, Calendar internals, or messaging identifiers.
- Stats: `{ total, awaiting, present, noShow, incomplete, lastPresent }`.
- Degraded values currently include `BUS_SETTINGS_UNAVAILABLE` and `AUDIT_READ_FAILED`; these are non-fatal, explicitly surfaced degradations.

### 2.3 `QUEUE_mark(token, req)`

- `token`: required signed session token.
- `req`: object; only the following properties are consumed:
  - `decision`: exactly `MARK_COMPLETED` or `MARK_NO_SHOW`.
  - `slotId`: non-empty string, maximum 128 characters.
  - `bk`: non-empty booking token string, maximum 128 characters.
  - `clientRequestId`: optional diagnostics-only string matching `[A-Za-z0-9._:-]{1,64}`; invalid values are ignored.
- Client-supplied operator identity, role, authority, status, phone, and other fields are ignored.
- Success data:
  `{ status, applied, alreadyApplied, auditRecorded, entry }`.
- The write path is the existing AttendanceService → SlotRepository.atomicUpdate/ScriptLock → ownership guard → Validators/StateMachine → one status write → post-write verification → append-only attendance audit.
- No Calendar API call is made by this Queue path.

### 2.4 `QUEUE_revealPhone(token, slotId, bk)`

- Requires a valid signed session.
- `slotId`: non-empty string.
- `bk`: current booking token.
- Server rereads the row, permits disclosure only for RESERVED or CONFIRMED, recomputes the booking token, and returns exactly `{ phone }`.
- Does not log the phone. COMPLETED/NO_SHOW and stale/mismatched booking tokens are rejected.

## 3. Owner-only Apps Script functions

These are not browser UI operations. Each requires `QueueOwnerContext.isOwnerContext() === true` at the entry boundary and again in the access service:

- `QUEUE_ownerInit()` → initialize missing secrets/key/epoch; never returns secret values.
- `QUEUE_ownerSetOperator(id, label, pin)` → create/update operator and invalidate that operator's prior sessions.
- `QUEUE_ownerDisableOperator(id)` → disable operator and invalidate its sessions.
- `QUEUE_ownerSetEnabled(flag)` → global feature gate.
- `QUEUE_ownerRevokeSessions()` → advance epoch and invalidate issued sessions.
- `QUEUE_ownerStatus()` → non-secret configuration status; entry key is returned only through this owner-only function for link setup.

Owner errors are passed through only on owner functions; on non-owner functions unknown/internal errors collapse to `QUEUE_INTERNAL_ERROR`.

## 4. Error contract

Browser-visible error codes and retry semantics are sourced from `QueueWebApp.MESSAGES`:

| Code | Retryable |
|---|---:|
| `QUEUE_DISABLED` | no |
| `QUEUE_LOGIN_FAILED` | no |
| `QUEUE_LOGIN_LOCKED` | no (optional `retryAfterSec`) |
| `QUEUE_TOKEN_INVALID` | no |
| `QUEUE_TOKEN_EXPIRED` | no |
| `QUEUE_BOARD_READ_FAILED` | yes |
| `QUEUE_DAY_INVALID` | no |
| `QUEUE_ENTRY_ROW_INVALID` | no |
| `QUEUE_ENTRY_ROW_INVALID` | no |
| `ATTENDANCE_BOOKING_CHANGED` | no |
| `INVALID_TRANSITION` | no |
| `ATTENDANCE_BLOCKED_BY_LIFECYCLE` | yes |
| `ATTENDANCE_LIFECYCLE_CHECK_FAILED` | yes |
| `ATTENDANCE_WRITE_NOT_CONFIRMED` | no; verify state before retry |
| `LOCK_TIMEOUT` | yes |
| `ATTENDANCE_OPERATOR_UNAUTHORIZED` | no |
| `ATTENDANCE_TRUST_POLICY_UNCONFIGURED` | no |
| `ATTENDANCE_SLOT_CONTEXT_INVALID` | no |
| `ATTENDANCE_DECISION_INVALID` | no |
| `ONLY_OWNER` | no |
| `QUEUE_INTERNAL_ERROR` | yes |

Owner-only codes: `QUEUE_NOT_CONFIGURED`, `QUEUE_OPERATOR_ID_INVALID`, `QUEUE_OPERATOR_LABEL_INVALID`, `QUEUE_PIN_INVALID`, `QUEUE_ARGUMENT_INVALID`, `QUEUE_OPERATOR_NOT_FOUND`, `QUEUE_OPERATORS_STORAGE_FULL`.

Internal errors not explicitly mapped to the public message table must be collapsed to `QUEUE_INTERNAL_ERROR`; do not add raw repository or exception details to the public contract.

## 5. Security and data rules

1. Signed token is the only source of operator identity.
2. Verify token before board, attendance, or phone-disclosure service calls.
3. Rebuild enabled operator trust from repository state server-side.
4. Never trust client status, patient identity, phone, role, or operatorId.
5. Booking token binds a request to the booking currently occupying the slot.
6. B6 lifecycle ownership is read inside the existing atomic ScriptLock callback; failures and unknown claims fail closed.
7. Queue attendance does not call Calendar and does not write appointment state directly.
8. Ordinary board DTO contains masked phone only; phone reveal is a separate authorized call.
9. No raw error details, stack traces, session material, PINs, or full phone in diagnostics.
10. No new storage, lock, permission manager, router, or lifecycle manager is introduced by this contract.

Implementation: `tests/qm1/SharedMockServer.js`; consumed by `tests/HardeningQM1Integration.test.js`. The helper exposes the `google.script.run` object contract directly, deep-clones the call boundary, and schedules deterministic callbacks through the test clock.

## 6. Mock-server conformance

The shared Node test mock is implemented in `tests/qm1/SharedMockServer.js` and consumed by `tests/HardeningQM1Integration.test.js`. It is a deterministic `google.script.run` transport adapter, not an Apps Script emulator. It must:
- expose only the four browser API methods listed in §2;
- deep-clone arguments and responses to mimic the Apps Script serialization boundary;
- support deterministic latency and callback failure injection;
- record method/argument calls for assertions without storing secrets in logs;
- delegate to real QueueWebApp global functions in the integration test, while Apps Script services are replaced by explicit in-memory adapters/tripwires;
- never be described as a live Apps Script or real-device test.

## 7. Versioning and change policy

API1-QM v1 is frozen against the reviewed implementation baseline above. Any signature, envelope, DTO, error-code, authorization, ownership, or state-transition change requires:
1. update this specification;
2. update/add positive, negative, and no-side-effect tests;
3. run the targeted QM-1 suite and full hardening regression;
4. review the PR diff and CI evidence.

## 8. Known limits

- No original API PDF or Consent Model §13.1 source was found in the reviewed repository.
- Apps Script deployment behavior, OAuth scope sufficiency, active-user identity behavior, real lock contention, and physical-device behavior are not established by this mock specification.
- No live patient or production data is part of the test fixture.
