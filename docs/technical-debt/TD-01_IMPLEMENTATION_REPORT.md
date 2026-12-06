# TD-01 — Reminder Delivery Reliability Implementation Report

**Status:** IMPLEMENTED IN CODE / CI VERIFIED / TD-01 NOT CLOSED — PRODUCTION CUTOVER + LIVE CONCURRENCY VALIDATION BLOCKED  
**Work branch:** `fix/td-01-reminder-delivery-reliability`  
**Target branch:** `refactor/operation-centric-cleanup` (dependent on PR #105; PR #105 remains OPEN / DRAFT / NOT MERGED)

## 1. Baseline and scope

The implementation was performed on top of the refactoring branch rather than directly on `main`, because PR #105 is still open and its 220-commit refactor has not been merged. The initial implementation/test/config/workflow/contract change set contained seven files plus this report. After the explicitly authorized Telegram retry-suppression amendment and focused regression additions, the PR contains eleven changed files.

No changes were made to Scheduler orchestration, BookingService, Router, Booking Lifecycle, WhatsApp routing, Telegram Hub/Worker, Telebot Creator, Meta Webhooks, secrets, live Sheets/Calendar, or deployment configuration. The authorized scope amendment changed only the Apps Script Telegram adapter retry policy for reminder sends and the corresponding MessagingPolicyService call policy.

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

Code/test HEAD after the Telegram reminder retry-suppression implementation and both reminder-kind policy assertions:
`4b3c00b757557c98c133c7eb0ef8da35dc89c405`.

The documentation-only validation snapshot at PR HEAD `d94fef7c3ec4c04c2ae72f4903e5e7ba5922434d` contains no runtime or test changes after the code/test HEAD.

GitHub Actions:
- Code/test push run #1457 (`47683706259`) — SUCCESS on `4b3c00b757557c98c133c7eb0ef8da35dc89c405`.
- Code/test pull-request run #1458 (`47683713715`) — SUCCESS on the same SHA.
- Latest PR-head push run #1459 (`47683718957`) — SUCCESS on `b790eb650962b641a9ae5eed9b43b99b298d2bc8`.
- Latest PR-head pull-request run #1460 (`47683725062`) — SUCCESS on the same SHA.
- Validation-snapshot push run #1463 (`47683843362`) — SUCCESS on `d94fef7c3ec4c04c2ae72f4903e5e7ba5922434d`.
- Validation-snapshot pull-request run #1464 (`47683850045`) — SUCCESS on the same SHA.
- All four runs completed syntax checks, targeted reminder tests, the full hardening regression, and Cloudflare Worker unit tests.

Targeted tests:
- `tests/ReminderDeliveryRepository.test.js`: 15/15 PASS.
- `tests/ReminderServiceReliability.test.js`: 27/27 PASS.
- `tests/HardeningTelegramT4.test.js`: 16/16 PASS.
- T4-O6 verifies that transport exceptions and ambiguous 5xx outcomes produce one Apps Script Worker/Hub POST for opted-in reminder sends, preserving `TELEGRAM_HUB_UNREACHABLE`.
- T4-O7 verifies that both `REMINDER` and `REMINDER_NO_BUS` pass `retryAmbiguous:false`, while `DISRUPTION_PROPOSAL` retains the default behavior.
- Syntax checks, full `tests/Hardening*.test.js` regression, and Cloudflare Worker unit tests: PASS.

## 4. Independent implementation review

Reviewed the final change set against the target refactor branch:
- Eleven files changed after the authorized amendment.
- Changes remain confined to the original TD-01 files plus `Infrastructure/TelegramAdapter.js`, `Application/MessagingPolicyService.js`, and focused Telegram T4 tests.
- No Scheduler/Booking/Router/Lifecycle or external integration files changed.
- No live configuration, secrets, or deployment files changed.
- No second booking or reminder engine was introduced.
- SYSTEM_LOG remains diagnostic only.
- The repository does not claim provider idempotency or Exactly-Once Delivery.

The claim is persisted before the provider call; terminal state is committed after its evidence fields; and failures during state persistence leave IN_PROGRESS as a duplicate-suppression barrier.

## 5. Remaining risks and blockers

**RESOLVED AT THE APPS SCRIPT ADAPTER BOUNDARY — Telegram ambiguous internal retry for reminders**
- `TelegramAdapter.sendMessage` now accepts an optional `sendPolicy` argument. When `retryAmbiguous:false` is supplied, a transport exception or ambiguous 5xx returns immediately; no second Worker/Hub POST is issued.
- `MessagingPolicyService` supplies this option only for `REMINDER` and `REMINDER_NO_BUS`. Other proactive kinds preserve the existing default retry behavior.
- Explicit pre-upstream configuration/redirect rejections retain their existing classifications. Ambiguous results remain UNKNOWN and continue to suppress WhatsApp fallback.
- T4-O6 and T4-O7 pass. This removes the known duplicate path within one reminder adapter call; it does not prove durable deduplication inside Hub/TBC or end-to-end at-most-once delivery.

**BLOCKER — production cutover not authorized or performed**
- The `ReminderDeliveries` sheet and META row do not yet exist in the live spreadsheet.
- Existing rows have not been seeded.
- Therefore the new sender must not be deployed or activated yet.

**PROVIDER STATUS LIMITATION**
- Meta's documented send response provides a message ID on acceptance, while later sent/delivered/read/failed status is reported through webhooks. The current Cloudflare WhatsApp gateway logs `META_STATUS_EVENTS_IGNORED` and returns the status count without persisting or reconciling those events. Therefore the current system cannot use Meta status webhooks to resolve a previously UNKNOWN reminder.
- The reviewed public Meta send contract did not expose an idempotency-key parameter. Telegram Bot API `sendMessage` documents a returned `Message` / `message_id`, not the TBC wrapper's `requestId`; no durable TBC idempotency guarantee or retention period was verified.

**UNTESTED RISK**
- **UNTESTED RISK:** real Apps Script LockService contention and Google Sheets visibility under truly concurrent executions were not exercised. The unit harness stubs Lock.runExclusive synchronously; the nested invocation test verifies the durable IN_PROGRESS barrier after claim, not simultaneous claim contention.
- Actual Meta acceptance/delivery and Telegram Hub/TBC acceptance were not tested.
- The cancellation/reschedule race between the final fresh read and the external provider request cannot be made atomic across Sheets and provider APIs.
- Provider acceptance is not proof of patient-device delivery.

**DEFERRED**
- Manual/operator reconciliation of UNKNOWN or stale IN_PROGRESS after independent provider evidence.
- Provider-side durable idempotency, if later supported and documented by Meta or the Telegram Hub.
- Any external Worker/Hub/Meta change.

## 6. Closure decision

TD-01 implementation and CI regression are complete, but TD-01 is **not CLOSED**. The Telegram adapter's known internal second-POST path for reminder sends has been removed and regression-tested. Closure remains blocked by the mandatory one-time legacy cutover, live Apps Script/Sheets validation, and the lack of a true concurrent Apps Script LockService contention test. The cutover-window guard suppresses legacy appointments already eligible at cutover even if an individual LEGACY_UNKNOWN seed row is absent; it does not replace seeding historical `Reminder_sent=TRUE` records as SENT. No Apps Script deployment, clasp push, Cloudflare deployment, production migration, or live data write has occurred.

**Delivery guarantee:** the ledger suppresses later Scheduler executions for SENT, UNKNOWN, and unresolved IN_PROGRESS records. For `REMINDER` and `REMINDER_NO_BUS`, Apps Script issues no second Worker/Hub POST after an ambiguous first outcome. This is a bounded adapter-level duplicate-suppression guarantee only; no durable end-to-end idempotency guarantee is established, and Exactly-Once Delivery is not claimed.
