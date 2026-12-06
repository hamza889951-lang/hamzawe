# TD-01 — Reminder Delivery Reliability
## Frozen Architecture & Implementation Contract
**Status:** FROZEN FOR IMPLEMENTATION — production activation BLOCKED pending one-time legacy cutover preparation  
**Scope:** Reminder delivery only. No booking lifecycle or channel-routing redesign.

## 1. Verified baseline

- Audited ref: `refactor/operation-centric-cleanup`
- Audited HEAD: `cf5f7b95e0c349c654f698d51f2235c2763d7f2b`
- Base/main SHA reported by GitHub compare: `60823504cca78412169b411084c01d7c7448425d`
- PR #105: OPEN / DRAFT / NOT MERGED.
- CI Hardening Regression #1370 (`47675505383`) completed SUCCESS on the audited HEAD.
- This CI result is code/test evidence only. It does not prove live Apps Script concurrency or provider delivery.

## 2. Current behavior and failure

Current path:
`Scheduler.main → ReminderService.processPendingReminders → collectPendingReminders → fresh SlotRepository.findByIdResult → MessagingPolicyService.sendProactive → provider adapter → markReminderSent → Availability.Reminder_sent=TRUE`.

Verified properties:
- Candidate collection uses Result-based Availability reads.
- The canonical slot is freshly re-read before delivery.
- Current eligibility requires CONFIRMED, operational availability, future appointment time within the 240-minute lead window, and Reminder_sent not TRUE.
- The recipient phone is taken from the fresh slot.
- Reminder_sent is persisted after provider send through SlotRepository.atomicUpdate.
- Scheduler orchestration uses UserLock under a documented same-owner deployment precondition. SlotRepository.atomicUpdate uses the global ScriptLock.
- The send and marker write are separate external/local operations; there is no durable claim before send.

Existing ReminderServiceReliability tests explicitly reproduce:
- duplicate delivery after provider success and marker-write failure;
- overlapping service invocations both sending before either marker is written;
- retry after an ambiguous provider outcome causing another send.

## 3. Operational invariant

Policy: `DUPLICATE_SUPPRESSION_FIRST`.

For one logical reminder identity:
1. At most one unambiguously claimed provider-delivery attempt may be active.
2. SENT is terminal and is never sent again.
3. UNKNOWN and stale IN_PROGRESS are terminal for automatic sending and are never reclaimed merely because time elapsed.
4. FAILED is retryable only when evidence proves the provider did not accept the message.
5. Failure to persist a post-send result must leave the durable claim blocking future sends.
6. Local state must never be represented as proof that the patient device received the message.

This provides duplicate suppression / at-most-once automatic attempt semantics. It does NOT establish Exactly-Once Delivery.

## 4. Reminder identity

The logical identity is derived from:
- `slot_id` (row/slot integrity),
- `calendar_event_id` (appointment-instance identity),
- reminder kind/version (currently `REMINDER_240M_V1`),
- canonical appointment start instant derived from the current slot's `sort_key`.

The stable key is a deterministic SHA-256 digest of the canonical tuple. It must not include:
- Scheduler execution time;
- phone number;
- selected channel/provider.

Reasoning:
- A slot row can be released and reused; slot_id alone is insufficient.
- Confirmed appointments carry calendar_event_id; cancellation clears it and a later booking creates a new event identity.
- A phone or channel change must not create a second logical reminder for the same appointment.
- If a CONFIRMED candidate lacks calendar_event_id or a valid canonical appointment start, fail closed and do not send.

## 5. Persistence contract

Create a dedicated `ReminderDeliveries` sheet as the sole durable reminder-delivery state owner. This is a narrow reminder-specific ledger, not a general Outbox.

Required columns:
- `reminder_key` (unique logical key)
- `record_type` (META or DELIVERY)
- `slot_id`
- `calendar_event_id`
- `reminder_kind`
- `scheduled_for_ms`
- `state`
- `attempt_count`
- `claimed_at_ms`
- `updated_at_ms`
- `provider`
- `provider_message_id`
- `error_code`
- `retryable`
- `schema_version` (META row only; currently `1`)
- `cutover_at_ms` (META row only; UTC epoch milliseconds)

A single META row uses `reminder_key=__META__`, `record_type=META`, `state=READY`, `schema_version=1`, and `cutover_at_ms` to record schema version, readiness, and cutover timestamp. Duplicate reminder_key rows are a hard integrity failure: fail closed and do not send.

The repository must require the sheet and exact required headers to exist. Runtime code must NOT auto-create or mutate sheet structure. Missing sheet, missing header, duplicate key, or read failure means no send.

`SYSTEM_LOG` remains diagnostic only and is never the source of reminder state.

## 6. State model and transitions

States:
- `IN_PROGRESS`: durable claim written before any provider call.
- `SENT`: provider positively acknowledged acceptance and the ledger result was persisted.
- `FAILED`: provider non-acceptance is positively established; retryable only when `retryable=true`.
- `UNKNOWN`: a provider attempt may have been accepted, but outcome cannot be proven.
- `LEGACY_UNKNOWN`: pre-cutover appointment whose previous send history cannot be reconstructed safely.

Allowed transitions:
- absent → IN_PROGRESS (atomic claim)
- FAILED(retryable=true) → IN_PROGRESS (new attempt under the same key)
- IN_PROGRESS → SENT
- IN_PROGRESS → FAILED (only with definitive non-acceptance evidence)
- IN_PROGRESS → UNKNOWN
- legacy eligible record → LEGACY_UNKNOWN during cutover
- IN_PROGRESS observed after a prior execution → treat as UNKNOWN for recovery; persist UNKNOWN best-effort, but never reclaim it automatically.

Forbidden transitions:
- UNKNOWN → IN_PROGRESS
- LEGACY_UNKNOWN → IN_PROGRESS
- SENT → any sendable state
- stale IN_PROGRESS → NOT_STARTED based only on elapsed time or lease expiry.

A failed state write after send leaves IN_PROGRESS, which is treated as an unresolved UNKNOWN-equivalent suppression barrier and blocks duplicates. This avoids a concurrent Scheduler run prematurely changing a still-active attempt.

## 7. Atomic claim and lock boundary

- Use the existing `Lock.runExclusive` / ScriptLock boundary.
- The critical section is short: fresh Availability read, eligibility/identity validation, ledger read, duplicate-key check, and durable claim write.
- Never hold ScriptLock while calling Meta, Worker, Telebot Creator, or Telegram.
- The external send occurs only after claim persistence is confirmed.
- Re-read the slot immediately before sending; require the same slot_id, calendar_event_id, CONFIRMED status, operational availability, and unchanged scheduled instant.
- A cancellation can still race after the final read and before the network call. Do not hold the global lock over the provider call to pretend this cross-service race is atomic; document it as a residual race.
- Scheduler UserLock is not the idempotency boundary. The ledger claim under ScriptLock is.

## 8. Provider outcome contract

Normalize send outcomes into:
- `SENT`: provider returned a valid positive acceptance response and message identifier.
- `DEFINITELY_NOT_SENT`: reliable evidence proves no provider acceptance occurred.
- `NOT_ATTEMPTED`: failure occurred before any provider send request.
- `UNKNOWN`: request may have reached/been accepted by provider, or response was lost/malformed.

Classification:
- WhatsApp 2xx with a valid `wamid` means Meta accepted the API request; it does not prove delivery to the recipient device.
- WhatsApp transport exception, timeout, 5xx, malformed success response, or missing message id is UNKNOWN.
- WhatsApp preflight/configuration failures are NOT_ATTEMPTED.
- An explicit provider 4xx rejection may be DEFINITELY_NOT_SENT only after validating the actual response semantics; do not classify generic 5xx as definite failure.
- Telegram Hub/TBC success must contain a valid Telegram message identifier to count as SENT.
- Telegram timeout, Worker/Hub 5xx, malformed upstream result, or a response after an ambiguous earlier attempt is UNKNOWN.
- Only errors proven to occur before the Hub/provider send can be NOT_ATTEMPTED or DEFINITELY_NOT_SENT.
- UNKNOWN must suppress WhatsApp fallback and any later automatic retry.
- A definitive Telegram non-send may continue through the existing MessagingPolicyService WhatsApp fallback; this is still one logical reminder attempt, not a second independent reminder identity.

Do not alter Worker, Telebot Creator, Hub, Meta Webhooks, secrets, or routing as part of TD-01.

## 9. Completion ordering and compatibility

After provider acceptance:
1. Persist ledger state SENT with provider and provider_message_id.
2. Only after the ledger SENT write is confirmed, set Availability.Reminder_sent=TRUE using the existing fresh/atomic repository boundary.
3. If step 2 fails, later runs consult the ledger SENT and skip sending; marker reconciliation may be attempted without provider delivery.
4. If step 1 fails, the durable row remains IN_PROGRESS and is treated as UNKNOWN; no automatic resend.

`Reminder_sent` keeps its existing meaning: TRUE means provider acceptance was confirmed and persisted in the reminder ledger. A claim, local attempt, or UNKNOWN state must never set it TRUE.

Legacy TRUE markers remain non-sendable and are interpreted as already sent. Empty/false legacy markers cannot prove that no old send occurred.

## 10. Mandatory legacy cutover gate

Before the new sender is enabled in a live deployment, a one-time controlled cutover must:
- create the ReminderDeliveries sheet with the exact header contract;
- record the cutover instant in the META row;
- seed SENT for existing confirmed rows with Reminder_sent=TRUE;
- seed LEGACY_UNKNOWN for existing confirmed rows whose reminder was already inside the 240-minute eligibility window at cutover but whose Reminder_sent marker is false/empty;
- leave future appointments outside the 240-minute window unseeded so they can become eligible after cutover;
- verify unique keys and counts before enabling the new sender.

This intentionally sacrifices some potentially unsent legacy reminders in the active cutover window rather than risk duplicates. The migration must be reviewed and run separately. It is NOT authorized or executed by this task. Until the sheet and cutover metadata are verified, the new sender must fail closed.

## 11. Scope

Allowed implementation files (subject to final diff review):
- `Config.js` (sheet vocabulary only)
- `Repositories/ReminderDeliveryRepository.js` (new narrow repository)
- `Reminderservice.js`
- `Application/MessagingPolicyService.js` (only explicit outcome classification if needed)
- `Infrastructure/WhatsAppAdapter.js` (only normalized delivery outcome metadata if needed)
- `Infrastructure/TelegramAdapter.js` (only a narrowly scoped option to suppress a second POST after an ambiguous outcome for reminder sends; no Worker/Hub/TBC changes)
- `Application/MessagingPolicyService.js` (pass the no-ambiguous-retry option only for `REMINDER` and `REMINDER_NO_BUS` proactive kinds)
- `tests/HardeningTelegramT4.test.js` (focused adapter/policy regression coverage only)
- `.github/workflows/hardening-regression.yml` (register the focused regression test)
- this contract and a TD-01 progress/closure report.

Out of scope:
- Scheduler orchestration redesign / TD-02
- Booking Engine, Router, Booking Lifecycle, StateMachine
- WhatsApp routing redesign
- Telegram Hub, Worker, Telebot Creator, Meta Webhooks, secrets
- Availability/Conversations schema mutation
- live Sheets/Calendar writes or migrations
- Apps Script deployment, clasp push, Cloudflare deployment.

## 12. Required regression matrix

- successful provider acceptance + ledger SENT + Reminder_sent marker;
- ledger SENT write failure after provider acceptance → durable IN_PROGRESS blocks retry;
- marker write failure after ledger SENT → retry skips provider and may reconcile marker;
- provider definite rejection → FAILED retryable and subsequent attempt only under same key;
- preflight NOT_ATTEMPTED → safe retry;
- timeout/network exception/5xx/malformed response → UNKNOWN and no retry;
- stale IN_PROGRESS → UNKNOWN and no retry regardless of age;
- duplicate reminder_key rows → fail closed;
- missing ledger sheet/header/read/write failure → fail closed;
- two overlapping claim attempts → exactly one claim winner;
- same slot_id reused with new calendar_event_id → new reminder identity;
- same appointment with changed phone/channel → same reminder identity;
- missing calendar_event_id → no send;
- cancellation/reschedule before final revalidation → no send;
- legacy TRUE and legacy cutover UNKNOWN suppress sending;
- WhatsApp and Telegram paths preserve existing routing/fallback semantics;
- full existing hardening and reminder regression suites.

## 13. Closure criteria

TD-01 may be CLOSED only when:
- stable appointment-specific reminder identity is implemented;
- duplicate claim prevention is proven by behavioral concurrency tests;
- SENT/UNKNOWN/LEGACY_UNKNOWN cannot be automatically resent;
- retry is possible only from positively established non-acceptance;
- marker persistence failure cannot trigger a duplicate;
- old Reminder_sent semantics remain intact;
- legacy cutover gate is implemented and documented;
- targeted and full CI pass on exact HEAD;
- independent diff review is clean.

Live Apps Script concurrency, actual Google Sheets atomicity under the deployed identity, Meta delivery, Telegram Hub/TBC delivery, and patient-device delivery remain UNTESTED RISK until separately validated.

**No Exactly-Once Delivery claim is permitted. SENT means provider acceptance, not confirmed patient-device delivery.**


## 14. Implementation review addendum — 2026-12-06

### Legacy cutover defense-in-depth

The repository additionally checks the META `cutover_at_ms` when no delivery row exists. If the appointment instant was already inside the configured reminder lead window at cutover, the repository writes a `LEGACY_UNKNOWN` suppression row and does not claim or send it. This protects against an incomplete per-slot legacy seed for that cutover window. The controlled cutover must still seed historical `Reminder_sent=TRUE` rows as `SENT` and validate counts; the runtime guard does not replace that migration review.

### Newly verified Telegram adapter limitation — BLOCKER

The existing `Infrastructure/TelegramAdapter.js` performs up to two Worker/Hub POST attempts with the same `requestId` after transport exceptions or 5xx responses. Its own code comments state that the Telebot Creator request ring is bounded and that a send accepted but not persisted by TBC can still be repeated.

Therefore:
- The Reminder ledger prevents a later Scheduler execution from retrying an `UNKNOWN` operation.
- It does **not** prevent the Telegram adapter's internal second POST within the same call from reaching Telegram twice if the first request was accepted but the Hub/TBC deduplication record was not durably retained.
- A repeated `requestId` is not proven to provide durable provider idempotency.
- This limitation is outside the frozen implementation file allowlist; no TelegramAdapter, Worker, Hub, or TBC code was changed.



### Lock verification boundary — UNTESTED RISK

The repository-level test harness substitutes `Lock.runExclusive` with a synchronous direct-call stub. The service test that previously used the phrase "overlapping invocations" is a nested second invocation after the first durable claim has already been written; it proves the ledger suppression barrier, not simultaneous Apps Script execution or LockService contention. Production code does call the existing `Lock.runExclusive`, whose implementation obtains `LockService.getScriptLock()`, but real concurrent Apps Script executions and Sheets visibility under contention have not been exercised. Do not describe the current unit tests as proof of live atomic concurrency.

**Closure blocker:** before claiming the no-duplicate objective for Telegram, the implementation contract must be amended to permit a narrow TelegramAdapter change that suppresses internal retries after an ambiguous outcome, or Telebot Creator must provide a documented durable idempotency guarantee covering this case. No such external guarantee is currently verified. TD-01 remains NOT CLOSED, and production activation remains blocked.


### Provider capability verification

- **Meta WhatsApp Cloud API:** Meta's documented successful `POST /messages` response contains `messages[0].id`. This is the provider message identifier available to persist after API acceptance; it is not itself proof of delivery to the patient's device. Meta documents message-status webhooks as the mechanism for observing later status changes. The current Cloudflare WhatsApp gateway explicitly logs `META_STATUS_EVENTS_IGNORED` and returns `ignoredStatuses`; it does not persist or reconcile those status events. Therefore HAMZAWE currently has no status-webhook recovery path for a previously UNKNOWN WhatsApp send. No idempotency-key parameter was identified in the public send request contract reviewed; do not assume provider-side idempotency.
- **Telegram Bot API:** the documented `sendMessage` success response is a `Message` containing `message_id`; the documented Bot API method does not expose the Hub's `requestId` as a Telegram-side idempotency key. The requestId is an integration-layer value passed through the TBC Hub. No authoritative TBC documentation establishing durable deduplication or a retention period was verified. The bounded request-ring behavior is currently supported by the existing adapter's own code comments only.


## 15. Authorized scope amendment — Telegram ambiguous retry suppression (2026-12-06)

The user explicitly approved a narrow TD-01 scope amendment after review identified that `TelegramAdapter.sendMessage` can issue a second Worker/Hub POST after an ambiguous transport exception or upstream 5xx response.

Implementation is limited to:
- Add an optional send-policy argument to `TelegramAdapter.sendMessage`; preserve existing behavior for all callers that omit it.
- When `retryAmbiguous: false` is supplied, return the first ambiguous outcome immediately and issue no second Worker/Hub POST. This applies to transport exceptions and ambiguous 5xx responses, including malformed 5xx responses.
- `MessagingPolicyService` supplies this option only for `REMINDER` and `REMINDER_NO_BUS` proactive Telegram sends. Disruption and other non-reminder sends retain the existing default retry behavior.
- Definitive pre-upstream failures (for example configuration/redirect rejection) retain their existing classification. This amendment does not reinterpret ambiguous responses as definite failures and does not enable WhatsApp fallback after UNKNOWN.
- Add focused regression tests proving one POST for ambiguous reminder outcomes, preservation of the ambiguous error, and unchanged default retry behavior for non-reminder sends.

Explicit exclusions remain unchanged: no Telegram Worker, Hub, Telebot Creator, Meta, secrets, routing, Booking Engine, Scheduler orchestration, live Sheets/Calendar, clasp, or deployment changes. This amendment removes one known duplicate-request path at the Apps Script adapter boundary; it does not establish end-to-end at-most-once delivery or Exactly-Once Delivery.


## 16. Additional fail-closed validation — cutover timestamp (2026-12-06)

Independent review identified that a syntactically valid but future-dated META `cutover_at_ms` could otherwise pass readiness validation. The repository now rejects any claim when `cutover_at_ms > nowMs` with `REMINDER_LEDGER_CUTOVER_IN_FUTURE`, before reading/reclaiming a delivery row or creating a new claim. This is a narrow validation hardening within the existing frozen ledger contract; it does not create or alter the live META row. A focused regression test proves that no DELIVERY row is appended for a future cutover timestamp.
