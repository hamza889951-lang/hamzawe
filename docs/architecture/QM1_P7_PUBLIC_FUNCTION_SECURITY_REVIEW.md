# QM-1 P7 — Public-function security review

Status: **source and automated-test review complete; live Apps Script verification remains open**.

Reviewed implementation: PR #113 branch `qm1/integration`. Public boundary is `QueueWebApp.js` global functions; service methods are not separate Apps Script global entry points.

## Public entry-point inventory

| Function | Server-side gate | Data / side-effect boundary | Evidence |
|---|---|---|---|
| `doGet(e)` | `QueueAccessService.verifyEntry(k)`: feature enabled + constant-time entry-key comparison. Rejection returns the same neutral text and does not create HTML output or write a log. | Reads only entry gate configuration; no patient data. | P5 entry tests: entry key, disabled gate, neutral rejection, no-side-effect cases. |
| `QUEUE_login(operatorId,pin)` | Enabled gate, normalized operator ID, enabled operator, PIN hash comparison, best-effort throttling. | Returns a signed, expiring session token and operator label; no patient data. | P1/P2 Access tests; P5 login tests. |
| `QUEUE_getBoard(token,dayKey,sinceVersion)` | Verifies signed session before calling QueueBoardService. | Read-only board DTO; phone masked; no raw sheet row. | P3 Board + P5 Entry + P8 Integration tests. |
| `QUEUE_mark(token,req)` | Verifies signed session; operatorId comes from token; enabled operator list is re-read server-side; only decision/slotId/bk/requestId are consumed. | Existing AttendanceService and SlotRepository atomic transition; no client-supplied status or identity. | P4 Attendance QM-14–QM-25; P5 real-attendance integration; P8 Integration. |
| `QUEUE_revealPhone(token,slotId,bk)` | Verifies signed session; server rereads row; only RESERVED/CONFIRMED; recomputes and constant-time compares booking token. | Returns only `{phone}` for a current active booking. No phone is logged. | P3 QM-09 and current phone-disclosure regression. |
| `QUEUE_owner*` | QueueWebApp owner guard and repeated QueueAccessService `_requireOwner`; QueueOwnerContext compares non-empty active/effective user identities and fails closed on errors. | Owner configuration only; secrets are not returned except the entry key from owner-only status for link creation. | P1/P2/P5 owner-only tests and no-side-effect tests. |

## Hardening findings and changes

1. No new PermissionService or parallel security manager was introduced.
2. Browser identity, role, status, patient identity and phone fields are not trusted by `QUEUE_mark`.
3. Session verification precedes board, mark and phone disclosure.
4. Unknown service errors collapse to `QUEUE_INTERNAL_ERROR`.
5. **Privacy hardening added:** `QueueWebApp._respond` now records only a safe error code/marker for generic and unknown failures. Arbitrary service `details` and `message` values are not copied into diagnostics, because they may contain patient data. The public response remains the existing safe envelope.
6. A negative test asserts that arbitrary patient-name/phone details and PII-bearing exceptions from HtmlService/envelope handling are absent from diagnostics.

## Residual risks

- `QueueOwnerContext` depends on Apps Script active/effective user identity behavior. Empty or unavailable identity fails closed, but the real owner workflow requires E2 staging validation.
- Cache-backed login throttling is best-effort, not durable rate limiting. It does not authenticate a PIN and is not the source of session validity.
- Real Apps Script authorization scopes, deployed web-app identity behavior and multi-execution lock behavior cannot be established by Node mocks.
- The full phone number is intentionally available to an authenticated operator through the dedicated reveal operation for RESERVED/CONFIRMED only. The clinic owner remains responsible for deciding whether that operational disclosure is appropriate for each operator's duties.

## Classification

- Server-side authorization and public-function guards: **VERIFIED in source + automated tests**.
- Diagnostics no longer forward arbitrary service details: **IMPLEMENTED + regression test added**.
- Live deployed Apps Script authorization and owner-context behavior: **UNTESTED RISK** until staging.
