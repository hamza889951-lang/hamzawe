# QM-1 — E1–E10 staging acceptance matrix

Status: **PRE-DEPLOYMENT TEST PLAN — NOT EXECUTED**. The original §9 acceptance text is not present in the repository reviewed for PR #113. E1–E4, E9 and E10 labels below are transcribed only to the extent preserved in `QUEUE_MANAGEMENT_RUNBOOK_v1.md`; E5–E8 are explicitly reconstructed test slots, not claims about the missing original wording.

No staging deployment, Apps Script sync, production read, patient-data access or live lock-contention test was performed while preparing this document.

## Preconditions (owner-operated, staging only)

1. Use a separate Apps Script staging project and a non-production spreadsheet with synthetic patients/appointments.
2. Use the same reviewed commit as the code under test; record Apps Script project version, deployment ID, commit SHA and manifest timezone.
3. Ensure the operator and owner test accounts are controlled test identities. Do not use a real patient phone number or production PIN.
4. Prepare a rollback path and confirm the existing Calendar Add-on fallback remains available.
5. Do not test a public deployment until the owner has explicitly authorized the staging deployment. Do not use production writes.

## Matrix

| ID | Test scope | Exact execution | Pass criteria | Current evidence / classification |
|---|---|---|---|---|
| E1 | Public global-function exposure | In Apps Script editor, enumerate global functions in the deployed staging version. Confirm only the documented `doGet`, four operator RPCs and six owner RPCs are exposed; inspect HTML global object for `QueueUI.app`, tokens or session state. | No unreviewed public entry point; owner functions remain owner-guarded; `window.QueueUI.app` and session internals absent. | Static source + UI/P5 tests: **VERIFIED**. Deployed Apps Script surface: **UNTESTED RISK**. |
| E2 | Google owner identity | Open owner-only functions as the designated staging owner, then as a non-owner and a context where active/effective email is unavailable. | Owner can perform owner setup; non-owner and missing identity fail closed with no property mutation or secret disclosure. | Source + Access/Entry tests: **VERIFIED**. Actual Apps Script identity semantics: **UNTESTED RISK**. |
| E3 | doGet entry gate on shared deployment | Open staging URL without `k`, with incorrect `k`, with correct `k`; repeat with feature disabled. Inspect response and server logs. | Rejections return the same neutral text, no QueueUI HTML and no sensitive diagnostics; correct key serves QueueUI; feature gate behaves as specified. | Node integration tests IT-11 and P5 tests: **VERIFIED in mock**. Shared deployment behavior: **UNTESTED RISK**. |
| E4 | 6,500 Availability rows | Populate staging with 6,500 synthetic rows including mixed days/states and a known target day. Measure board load and Apps Script execution duration/memory using the deployed web app. Repeat at least 10 times and record p50/p95/max. | Correct target-day DTO and ordering; no PII leakage; no timeout/quota exception; record actual duration and memory if Apps Script exposes it. Do not set a performance threshold retroactively—compare against the owner-approved service objective before release. | Existing synthetic performance claim is not live Apps Script evidence. Live performance: **UNTESTED RISK**. |
| E5* | Operator authentication and session lifecycle | On staging, test valid PIN, wrong PIN, disabled operator, repeated failures/throttle, refresh/session restore, expiry, owner revoke and operator PIN reset. Repeat on two independent test browsers. | Only enabled operator with valid PIN obtains a session; throttle failure cannot authenticate; expiry/revoke hides patient data; independent sessions follow the approved 1E–9E interpretation. | P1/P2/P5 automated tests: **VERIFIED in Node harness**. Deployed identity/sessionStorage behavior: **UNTESTED RISK**. |
| E6* | Daily board, privacy and malformed rows | With synthetic data, open board without a date, then select a previous/future valid date. Include optional missing patient name/calendar ID, and separate malformed rows (missing slot/phone, invalid sort key, unknown status, duplicate slot ID). | Default is current Baghdad clinic day; explicit valid dates work; optional fields do not break the board; malformed appointment candidates fail closed with a generic message and no PII. | Board tests including malformed-row regressions: **VERIFIED in Node harness**. Real sheet data and Apps Script timezone: **UNTESTED RISK**. |
| E7* | Attendance lifecycle and audit | On synthetic CONFIRMED rows, record present and no-show; repeat same request; try conflicting final decision and stale booking token; force audit append failure and post-write verification failure. Inspect Availability and ATTENDANCE_AUDIT. | Only existing CONFIRMED → COMPLETED/NO_SHOW transitions; duplicate same decision is idempotent; stale/invalid transition rejected; no false success before verification; audit failure is surfaced without undoing a persisted attendance. No Calendar call. | Attendance and integration tests: **VERIFIED in Node harness**. Live persistence semantics: **UNTESTED RISK**. |
| E8* | B6 ownership race and multi-execution locking | Use two independently executing staging invocations and the same synthetic patient: one attempts to acquire a B6 lifecycle claim while the other attempts attendance. Repeat with the claim acquired first, released, malformed, and ownership read failure. Capture timestamps and final row/claim/audit. | Shared ScriptLock serializes claim acquisition and attendance. If B6 owns the patient, attendance does not write. If attendance obtains the lock first, claim acquisition waits/fails and cannot interleave. Malformed/unknown/read-failure claims fail closed. Exactly one valid state transition and no duplicate audit success. | QM-20a–e deterministic tests: **VERIFIED in Node harness**. Actual cross-execution Apps Script contention: **UNTESTED RISK**. |
| E9 | Production read-only smoke check | Only after separate owner authorization: read the deployed production page gate and verify no configuration or data writes occur. Do not submit attendance, reveal phone, initialize owner settings, or change feature flags. Prefer no patient-bearing page load; if that is unavoidable, use a synthetic/non-sensitive account and record the privacy implications. | Read-only request causes no Sheet/Properties/Calendar mutation; no secrets or PII in response/logs. | Not run. Production read-only access itself requires separate authorization. **UNTESTED RISK**. |
| E10 | OAuth scopes and HtmlService/CacheService | In staging, inspect actual deployment authorization prompt and Apps Script execution logs. Exercise doGet/HtmlService, CacheService throttling and the four RPCs under the intended deployment identity. Compare actual granted scopes with tracked `appsscript.json`. | Required services work under the deployment's actual authorization model; no hidden consent prompt or missing scope; Cache failure affects throttling only and never authentication. | Manifest and Node tripwire tests reviewed. Actual OAuth grant/HtmlService/CacheService behavior: **UNTESTED RISK**. |

`*` E5–E8 are reconstructed test slots created because the original E5–E8 wording was not located. They are not attributed to the missing original contract.

## QM-54 — real-device acceptance

Perform only after authorized staging deployment:

- iOS Safari and Android Chrome, viewport width 390 CSS px.
- Desktop browser at 1280 CSS px.
- Test sign-in, current-day default, scrolling, search/filter, reveal/hide phone, present/no-show confirmation countdown, undo, network loss/recovery, session expiry, refresh and keyboard/focus behavior.
- Confirm no horizontal overflow, clipped controls, accidental double submission, stale patient details after logout/expiry, or exposed session state.
- Record device model, OS/browser version, viewport, deployment version, screenshots with synthetic data only, and each pass/fail result.

QM-54 remains **UNTESTED RISK** until actual devices are exercised.

## Release evidence record

For each execution, record: test ID, UTC timestamp, operator/test account alias (never credentials), staging deployment ID/version, commit SHA, fixture identifier, steps, expected result, actual result, logs with secrets/PII removed, pass/fail, and reviewer.

A Node mock, GitHub Actions run, static source inspection or synthetic benchmark must never be reported as a live Apps Script, production, or real-device test.
