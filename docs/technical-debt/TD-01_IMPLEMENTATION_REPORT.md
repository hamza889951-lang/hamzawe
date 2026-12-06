# TD-01 — Reminder Delivery Reliability Implementation Report

**Status:** IMPLEMENTED IN CODE / CI VERIFIED / TD-01 NOT CLOSED — TELEGRAM RETRY BLOCKER + PRODUCTION CUTOVER BLOCKED  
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
`073e3456ce6a434775a5f1911382d71d504480f2` (runtime repository guard); latest test update `1acf97a95620b449b88f660c4e86697660e805dc`; latest code/test CI-verified HEAD `ae2c9e52fa519197565c6296292d8a2e3266d303`. Subsequent commits `14570b95049575b04ee61551e8412530b155d8e5` and `b8b7c3e3e019cbeb847299867fed5e9899884152` are documentation-only.

Subsequent commits only aligned documentation and PR metadata; they did not alter runtime code.

GitHub Actions:
- Workflow: Hardening Regression
- Push run: `47682568448` (#1430) — SUCCESS on HEAD `ae2c9e52fa519197565c6296292d8a2e3266d303`.
- Pull-request event run: `47682574401` (#1431) — SUCCESS on the same HEAD.

Targeted tests:
- `tests/ReminderDeliveryRepository.test.js`: 15/15 PASS.
- `tests/ReminderServiceReliability.test.js`: 27/27 PASS.
- Syntax checks: PASS.
- Full `tests/Hardening*.test.js` regression: PASS.
- Existing WhatsApp/Telegram, Router, booking, and Cloudflare Worker regression steps in the workflow: PASS.

The tests include claim suppression, duplicate keys, missing schema/META, legacy cutover-window suppression, stale IN_PROGRESS, UNKNOWN no-retry, SENT no-retry, definitive 4xx/429 handling, provider success without ID, post-send state-write failure, marker reconciliation, slot reuse, cancellation, and a nested second invocation that observes the first durable claim.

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

**BLOCKER — Telegram adapter retries an ambiguous send internally**
- The unchanged `Infrastructure/TelegramAdapter.js` can issue a second Worker/Hub POST after a transport exception or 5xx, using the same `requestId`.
- Its code comments explicitly acknowledge that Telebot Creator's request ring is bounded and that a send accepted but not persisted by TBC can be repeated.
- The Reminder ledger suppresses later Scheduler retries, but cannot suppress this second POST inside the same adapter call.
- This violates the strongest no-duplicate objective for Telegram unless the adapter is changed to stop after an ambiguous attempt or TBC documents durable idempotency covering the case.
- `TelegramAdapter.js` was outside the frozen file allowlist and was not modified. Contract amendment / scope authorization is required before changing it.
- Until resolved, do not claim at-most-once provider request semantics for Telegram.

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

TD-01 implementation and CI regression are complete, but TD-01 is **not CLOSED**. Closure is blocked by the Telegram adapter's internal retry after ambiguous outcomes, and separately by the unperformed legacy cutover plus live Apps Script/Sheets validation. The cutover-window guard added to the repository suppresses legacy appointments already eligible at cutover even if their individual LEGACY_UNKNOWN seed row is absent; it does not replace seeding historical Reminder_sent=TRUE records as SENT. No Apps Script deployment, clasp push, Cloudflare deployment, production migration, or live data write has occurred.

**Delivery guarantee:** the Reminder ledger suppresses later Scheduler executions for SENT, UNKNOWN, and unresolved IN_PROGRESS records; the ReminderService does not automatically retry UNKNOWN. This is not a system-wide at-most-once provider-request guarantee because TelegramAdapter can issue an internal second POST after an ambiguous first POST. Exactly-Once Delivery is not established.
