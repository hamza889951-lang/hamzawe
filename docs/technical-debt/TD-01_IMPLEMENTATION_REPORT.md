# TD-01 — Reminder Delivery Reliability Implementation Report

**Status:** IMPLEMENTED IN CODE / CI VERIFIED / PRODUCTION ACTIVATION BLOCKED  
**Work branch:** `fix/td-01-reminder-delivery-reliability`  
**Target branch:** `refactor/operation-centric-cleanup` (dependent on PR #105; PR #105 remains OPEN / DRAFT / NOT MERGED)

## 1. Baseline and scope

The implementation was performed on top of the refactoring branch rather than directly on `main`, because PR #105 is still open and its 220-commit refactor has not been merged. The implementation/test/config/workflow/contract change set is seven files; this report is the eighth PR file.

No changes were made to Scheduler orchestration, BookingService, Router, Booking Lifecycle, WhatsApp routing, Telegram Hub/Worker, Meta Webhooks, secrets, live Sheets/Calendar, or deployment configuration.

## 2. Implemented behavior

### Reminder identity

A SHA-256 key is derived from:
- `slot_id`
- `calendar_event_id`
- `REMINDER_240M_V1`
- canonical appointment start milliseconds derived from `sort_key`

Phone number, channel, provider, and Scheduler execution time are excluded. Missing event identity or invalid appointment time fails closed.

### Durable ledger

Added `Repositories/ReminderDeliveryRepository.js` for the reminder-specific `ReminderDeliveries` sheet.

- Runtime requires the exact schema and one valid META row.
- Runtime never creates or migrates the sheet.
- META must have `reminder_key=__META__`, `record_type=META`, `state=READY`, schema version 1, and a positive cutover timestamp.
- A bounded point lookup detects duplicate META/current-operation keys.
- Schema validation is cached only within one ReminderService execution.
- All claim and state transitions use the existing ScriptLock through `Lock.runExclusive`.
- No lock is held across provider network I/O.

### State and send behavior

- First claim writes durable `IN_PROGRESS` before calling a provider.
- Existing `IN_PROGRESS`, `SENT`, `UNKNOWN`, and `LEGACY_UNKNOWN` records are not automatically reclaimed.
- Only `FAILED` with `retryable=true` may be retried.
- Provider evidence and retry metadata are written before the terminal state; the state column is the final commit point.
- A provider success without a valid provider message ID becomes `UNKNOWN`.
- A transport exception, timeout, ambiguous response, 5xx, or state-persistence failure cannot cause an automatic resend.
- A definitive 429 is retryable; other explicit 4xx rejections are non-retryable by default.
- The existing WhatsApp/Telegram proactive policy remains the send path. Ambiguous Telegram outcomes continue to suppress WhatsApp fallback.
- `Reminder_sent=TRUE` is written only after ledger `SENT` is persisted.
- If the marker write fails, a later Scheduler run can reconcile the marker from `SENT` without calling the provider again.
- Marker writes verify the same appointment identity, preventing an old send from marking a reused slot's new appointment.

### Legacy safety gate

The new sender remains disabled by design until a separately authorized one-time cutover creates the sheet, validates the headers, seeds old TRUE markers as SENT, and seeds ambiguous already-eligible legacy reminders as LEGACY_UNKNOWN.

No production sheet was created or modified. With a missing/unready ledger, the sender fails closed.

## 3. Tests and CI evidence

Latest code-bearing SHA:
`e97c9c18846e8c431dacf420deecf51f719bf615`

Subsequent commits only aligned documentation and PR metadata; they did not alter runtime code.

GitHub Actions:
- Workflow: Hardening Regression
- Run: `47679322939` (#1412)
- Result: SUCCESS on PR HEAD `154f1ebf6a871e5ebf79a5339c442be279f69bb2`.
- Pull-request event run: `47679328816` — SUCCESS on the same PR HEAD.

Targeted tests:
- `tests/ReminderDeliveryRepository.test.js`: 14/14 PASS.
- `tests/ReminderServiceReliability.test.js`: 27/27 PASS.
- Syntax checks: PASS.
- Full `tests/Hardening*.test.js` regression: PASS.
- Existing WhatsApp/Telegram, Router, booking, and Cloudflare Worker regression steps in the workflow: PASS.

The tests include claim suppression, duplicate keys, missing schema/META, stale IN_PROGRESS, UNKNOWN no-retry, SENT no-retry, definitive 4xx/429 handling, provider success without ID, post-send state-write failure, marker reconciliation, slot reuse, cancellation, and nested overlapping invocations.

## 4. Independent implementation review

Reviewed the final change set against the target refactor branch:
- Exactly seven files changed.
- No Scheduler/Booking/Router/Lifecycle or external integration files changed.
- No live configuration, secrets, or deployment files changed.
- No second booking or reminder engine was introduced.
- SYSTEM_LOG remains diagnostic only.
- The repository does not claim provider idempotency or Exactly-Once Delivery.

The claim is persisted before the provider call; terminal state is committed after its evidence fields; and failures during state persistence leave IN_PROGRESS as a duplicate-suppression barrier.

## 5. Remaining risks and blockers

**BLOCKER — production cutover not authorized or performed**
- The `ReminderDeliveries` sheet and META row do not yet exist in the live spreadsheet.
- Existing rows have not been seeded.
- Therefore the new sender must not be deployed or activated yet.

**UNTESTED RISK**
- Real Apps Script LockService behavior and Google Sheets concurrent writes were not exercised against the live Apps Script runtime.
- Actual Meta acceptance/delivery and Telegram Hub/TBC acceptance were not tested.
- The cancellation/reschedule race between the final fresh read and the external provider request cannot be made atomic across Sheets and provider APIs.
- Provider acceptance is not proof of patient-device delivery.

**DEFERRED**
- Manual/operator reconciliation of UNKNOWN or stale IN_PROGRESS after independent provider evidence.
- Provider-side durable idempotency, if later supported and documented by Meta or the Telegram Hub.
- Any external Worker/Hub/Meta change.

## 6. Closure decision

TD-01 code implementation and CI regression are complete, but TD-01 is **not CLOSED** operationally. Closure requires the separately authorized legacy cutover and a live Apps Script/Sheets validation plan. No Apps Script deployment, clasp push, Cloudflare deployment, production migration, or live data write has occurred.

**Delivery guarantee:** duplicate suppression / at-most-once automatic sending for ambiguous outcomes. Not Exactly-Once Delivery.
