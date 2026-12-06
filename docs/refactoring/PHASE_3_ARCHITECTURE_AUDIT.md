# Phase 3A — Conversations and Channels Architecture Audit

**Status:** PHASE 3A AUDIT COMPLETE — IMPLEMENTATION NOT STARTED  
**Audit branch:** `refactor/operation-centric-cleanup`  
**Audit baseline HEAD:** `b566678b617e041e212d49a6477116cce1a91db3`  
**Base branch / SHA:** `main` / `60823504cca78412169b411084c01d7c7448425d`  
**PR:** #105 — OPEN / DRAFT / NOT MERGED  
**CI evidence:** Hardening Regression run `47541170458` (#1263), SUCCESS on audit baseline HEAD.

> This document records source-level findings and a proposed direction only. It does not authorize or implement Phase 3C. No application code, tests, schemas, deployment configuration, secrets, or external systems were changed during this audit.

---

## 1. Executive summary

The current system already has useful separation boundaries: channel adapters normalize transport payloads, `ChannelIdentityService` resolves Telegram chat bindings to the canonical patient phone, `Router` is the single dispatch point, application services own patient/doctor workflows, and `ConversationRepository` owns explicit Conversations-sheet fields.

The main opportunity is not to introduce a new conversation state machine or a generic channel framework. It is to remove duplicated orchestration and persistence work while preserving the existing workflow-specific safety boundaries.

The strongest source-verified findings are:

1. **Conversation state writes can fail silently.** The legacy `ConversationRepository._updateState()` discards the boolean result from `GoogleSheets.updateRowByColumn()`; its public transition helpers return no `Result`. Callers such as `BookingService` therefore cannot reliably distinguish a persisted transition from a missing target row.
2. **Doctor UX session reads are duplicated.** `getDoctorControlUxSession()` calls `getDoctorControlSession()` and then performs a second schema check and second `findByPhone()`. One logical read can therefore issue two header reads and two conversation-row lookups, and the returned state/draft can be assembled from two different snapshots.
3. **Ordinary patient inbound messages can read the same conversation twice.** `Router.dispatch()` loads the conversation to choose the route, then its default handoff calls `BookingService.handleIncomingMessage()`, which normalizes/validates and loads the same row again. This is a real repeated read, but eliminating it requires a freshness-safe contract rather than passing an unchecked stale snapshot.
4. **Doctor UX read-modify-write is not serialized in the repository methods.** `updateDoctorControlUxSession()` reads a session, merges a patch, then writes the complete bounded session without a lock spanning the read/merge/write. Concurrent updates could overwrite one another. The race is a code-level risk; a real concurrent Apps Script reproduction has not been run.
5. **WhatsApp parse failures log the raw inbound body.** `Webhook.js` writes `e.postData.contents` into `SYSTEM_LOG.error` on parse failure. This can persist phone numbers and patient message content. Telegram's path explicitly avoids raw-body logging, so the two ingress paths have inconsistent privacy behavior.
6. **Telegram proactive send failure falls back to WhatsApp for the same notification.** `MessagingPolicyService._tryProactiveViaTelegram()` returns `null` after any send failure, and `sendProactive()` then continues down the WhatsApp path. If Telegram accepted the message but the response was lost or ambiguous, the same notification may be delivered through both channels. This is a verified fallback behavior with an untested duplicate-delivery risk, not a proven live duplicate.

The existing patient rescheduling repository path deliberately holds its per-phone lock across read/merge/write/read-back verification. That boundary must be preserved. Reducing operations must not weaken this serialization or the fresh-read / verify behavior.

---

## 2. Verified baseline

| Item | Verified state |
|---|---|
| Repository | `hamza889951-lang/hamzawe` |
| Main | `60823504cca78412169b411084c01d7c7448425d` |
| Phase branch | `b566678b617e041e212d49a6477116cce1a91db3` |
| Branch comparison | 96 commits ahead of main; 0 behind |
| PR #105 | Open, draft, unmerged |
| Latest workflow evidence for baseline | Run `47541170458`, #1263, completed SUCCESS |
| Phase 0 | Completed; `docs/refactoring/PHASE_0_BASELINE.md` |
| Phase 1 | Completed; `docs/refactoring/PHASE_1_DATA_ACCESS.md` |
| Phase 2 | Completed with residual debt documented; `docs/refactoring/PHASE_2_BUSINESS_OPERATIONS.md` |

The branch HEAD was resolved directly from the branch ref and matches the previously reported final Phase 2 HEAD. The main-to-branch comparison confirms that the phase branch contains the Phase 0–2 work and is not behind main.

No Phase 3 implementation files were changed as part of this audit.

---

## 3. Current message and identity flows

### 3.1 WhatsApp inbound

```text
Webhook.doPost
  → WhatsAppAdapter.parseIncomingPayload
      → gateway envelope verification
      → canonical phone + message normalization
  → ProcessedMessagesService.claim
  → Router.dispatch
      → phone normalization
      → DoctorAuthorizationService gate (WhatsApp only)
      → ConversationRepository.findByPhone
      → reschedule / disruption / cancel special routing
      → otherwise BookingService.handleIncomingMessage
          → phone normalization + validation
          → ConversationRepository.findByPhone (second read)
  → ConversationRepository.recordInboundMessage
      → per-phone lock
      → schema/read/update of last_inbound_* metadata
  → MessagingPolicyService.sendReply
      → WhatsAppAdapter send path
```

Important semantic difference: WhatsApp records `last_inbound_at_ms` for the WhatsApp 24-hour service-window policy. This metadata write occurs after Router processing. It must not be moved or removed without a specific ordering and failure contract.

### 3.2 Telegram inbound

```text
Webhook.doPost (?channel=telegram)
  → TelegramWebhook.handle
      → TelegramAdapter.isEnabled
      → TelegramAdapter.parseIncomingPayload
          → signed gateway envelope + bot identity verification
          → normalized Telegram event
      → ProcessedMessagesService.claim
      → ChannelIdentityService.resolve
          → ChannelBindingRepository lookup / exclusive bind
          → canonical patient phone (or contact-required response)
      → Router.dispatch(phone, message, channel=TELEGRAM)
          → shared patient routing / booking logic
      → MessagingPolicyService.sendReply(channelContext)
          → TelegramAdapter.sendMessage
          → Cloudflare Worker /hub_send
```

Telegram deliberately does **not** call `recordInboundMessage()`: the WhatsApp 24-hour window timestamp is not Telegram policy. This difference is intentional and must remain explicit in any shared orchestration contract.

### 3.3 Proactive outbound

```text
MessagingPolicyService.sendProactive
  → eligible patient-facing kind?
      → Telegram enabled + active phone binding?
          → TelegramAdapter.sendMessage
          → success: return
          → any failure: log + return null
  → WhatsApp service-window decision from Conversations.last_inbound_at_ms
  → WhatsApp text or configured template
```

The current failover policy treats every Telegram send failure as permission to continue through WhatsApp. That is not equivalent to proving Telegram did not deliver.

---

## 4. Component responsibility inventory

| Component | Current responsibility | Audit observation |
|---|---|---|
| `Infrastructure/WhatsAppAdapter.js` | Verify/normalize WhatsApp inbound transport and send WhatsApp messages | Owns WhatsApp-specific payload/button mapping and provider details |
| `Infrastructure/TelegramAdapter.js` | Verify/normalize Telegram gateway envelope and send via Worker | Owns Telegram-specific chat IDs, contact/button mapping, keyboard constraints and Worker request |
| `Application/ChannelIdentityService.js` | Resolve Telegram external chat identity to canonical phone; accept only sender-owned contact | Despite its generic name, current implementation is Telegram-specific; it does not touch Conversations |
| `Repositories/ChannelBindingRepository.js` | Persist exclusive Telegram phone↔external_id binding | Lock-protected, fail-closed schema, active binding lookup |
| `TelegramWebhook.js` | Telegram ingress orchestration, claim, identity, Router, reply, sanitized send diagnostics | Shares broad orchestration shape with WhatsApp but has intentional policy differences |
| `Webhook.js` | WhatsApp ingress orchestration, claim, Router, inbound timestamp metadata, reply | Contains raw-body logging on parse failure |
| `Core/Router.js` | Single message dispatch point | Reads conversation before routing; default booking handoff causes another read |
| `ConversationRepository.js` | Ordinary patient state, doctor session, patient reschedule session, inbound metadata | Large multi-workflow repository; several methods have inconsistent Result/write contracts |
| `Application/BookingService.js` | Ordinary booking journey and booking state handling | Reads the conversation again after Router already loaded it |
| `Application/DoctorControlInteractionService.js` | Doctor interaction and UX orchestration | Reads doctor UX session on each interaction |
| `Application/PatientRescheduleService.js` | Patient reschedule workflow | Uses bounded session contract and repository lock-protected updates |
| `Application/MessagingPolicyService.js` | Channel-aware reply/proactive policy | Contains cross-channel proactive fallback policy |

No standalone `ConversationService.js` was found at `Application/ConversationService.js`; the current persistence operations are concentrated in the root-level `ConversationRepository.js`. This is not by itself a reason to create a new service.

There is intentionally no Conversation StateMachine in the current repository contract. `StateMachine.js` remains the sole Slot-state transition authority; Phase 3 must not create a second booking or conversation lifecycle.

---

## 5. Findings

### F3-01 — Silent failure in ordinary conversation state transitions

**Status:** VERIFIED  
**Severity:** P1 — data/state integrity  
**Evidence:**
- `ConversationRepository._updateState()` calls `GoogleSheets.updateRowByColumn()` and does not inspect its return value.
- `GoogleSheets.updateRowByColumn()` returns `false` when the sheet has no data row or the key is not found.
- `moveToWaitingName()`, `moveToWaitingConfirmation()`, `moveToBooked()`, and `resetToMenuMain()` do not return a Result from `_updateState()`.
- `BookingService` calls these transitions as ordinary operations and cannot reliably observe a false write result.

**Failure scenario:** A conversation row is missing or disappears between the caller's read and the update. The infrastructure returns `false`; the repository discards it; the application flow may continue as though the state transition completed.

**Impact:** The user can receive a response based on a state transition that was not durably persisted. The next message may resume from an old or missing state.

**Proposed direction:** Introduce a Result-returning, explicit conversation mutation contract for ordinary patient state transitions. Preserve the existing named semantic methods; do not expose raw sheet field maps to application callers. Callers must stop and return the failure if persistence is not confirmed. Decide whether read-back verification is required per operation; do not blindly add a read after every write.

**Required tests:** missing row; update returns false; thrown Sheets write; successful transition; caller does not report successful progression after failed persistence.

### F3-02 — Duplicate reads in doctor UX session retrieval

**Status:** VERIFIED  
**Severity:** P2 — avoidable I/O and inconsistent snapshot risk  
**Evidence:**
- `getDoctorControlUxSession()` calls `getDoctorControlSession()`.
- The base method performs `_doctorSchemaCheck()` (header read) and `findByPhone()` (row lookup).
- The UX method then performs `_doctorUxSchemaCheck()` (another header read) and another `findByPhone()`.
- The UX method combines `exists/state` from the first snapshot with UX fields from the second snapshot.

**Failure scenario:** A single doctor interaction reads the same Conversation twice. If the row changes between reads, the returned state/base draft and UX draft may represent different moments.

**Proposed direction:** Validate the union of required doctor + UX columns once, load one row once, and project both bounded field groups from that same row. Keep fail-closed schema behavior and explicit fields.

**Required tests:** exact header-read and row-read counts; missing base/UX columns; absent conversation; one coherent snapshot; read failure. No production schema assumptions.

### F3-03 — Router-to-BookingService repeated conversation lookup

**Status:** VERIFIED  
**Severity:** P2 — repeated I/O on ordinary inbound path  
**Evidence:**
- `Router.dispatch()` loads `ConversationRepository.findByPhone(phone)` to determine state.
- The default route invokes `BookingService.handleIncomingMessage(phone, message)`.
- `BookingService.handleIncomingMessage()` independently normalizes/validates the phone and calls `findByPhone(phone)` again.

**Failure scenario:** Ordinary MENU_MAIN / WAITING_NAME / WAITING_CONFIRMATION patient messages can perform two point lookups of the same conversation in one inbound request.

**Proposed direction:** Design one explicit routing context/snapshot contract or narrow the Router's need to load ordinary states. Do not pass a stale object merely to save a read. The design must specify freshness, validation, and what happens if the row changes between ingress and application handling. Keep direct BookingService entry compatibility if it is used elsewhere.

**Required tests:** one lookup for the selected ordinary path; state change between read and dispatch; Router special-state behavior; direct BookingService invocation; parity of booking responses and persistence.

### F3-04 — Doctor UX read-modify-write has no enclosing per-phone lock

**Status:** VERIFIED code structure; race outcome is an UNTESTED RISK  
**Severity:** P1/P2 — concurrent session integrity  
**Evidence:**
- `updateDoctorControlUxSession()` reads the current UX session, merges a patch, then calls `setDoctorControlUxSession()`.
- The read/merge/write sequence is not enclosed in one `Lock.runExclusive()`.
- `setDoctorControlUxSession()` itself performs a read (to decide append/update), a write, and a read-back verification, but does not own a lock spanning the whole operation.
- Patient rescheduling uses a separate explicit per-phone lock around its read/merge/write path; that is an important contrast and a boundary to preserve.

**Failure scenario:** Two doctor interaction executions overlap. Each reads the same prior draft, each applies a different patch, and the later full-session write can overwrite the earlier patch.

**Proposed direction:** Define one lock-owned doctor-session mutation operation that performs fresh read → patch validation/merge → write → verification under the same per-actor lock. Keep network sends outside the lock. Confirm lock key compatibility with any other Conversation mutation paths before implementation.

**Required tests:** deterministic interleaving of two patches; lock timeout; write failure; verification failure; idempotent replay; no lost field updates. Real Apps Script parallel execution remains a separate live verification.

### F3-05 — WhatsApp parse-failure logging persists raw inbound payload

**Status:** VERIFIED  
**Severity:** P1 — privacy / data minimization  
**Evidence:**
- In `Webhook.doPost()`, the `WEBHOOK_PARSE_FAILED` log row stores `e.postData.contents` as the error value.
- The same codebase explicitly avoids raw-body logging in `TelegramWebhook` because payloads may contain phone numbers and patient text.

**Failure scenario:** A malformed or rejected WhatsApp envelope is copied in full into `SYSTEM_LOG.error`, where it can persist beyond the request and be included in operational log access/archives.

**Impact:** Unnecessary retention of patient text and transport identifiers in diagnostic storage.

**Proposed direction:** Replace raw-body logging with a bounded diagnostic code and non-sensitive metadata only (e.g. parse stage / safe reason code). Do not log message body, access tokens, signatures, headers, or raw envelope. Audit adjacent error paths for the same issue.

**Required tests:** malformed payload containing a sentinel patient string/phone; assert neither value appears in any log; retain useful diagnostic classification.

### F3-06 — Telegram proactive failure can fall through to WhatsApp

**Status:** VERIFIED fallback behavior; duplicate delivery is an UNTESTED RISK  
**Severity:** P2 — cross-channel duplicate notification  
**Evidence:**
- `sendProactive()` tries Telegram for configured patient-facing kinds.
- `_tryProactiveViaTelegram()` returns `null` on any send failure after logging.
- `sendProactive()` interprets `null` as permission to continue with WhatsApp.
- The Telegram adapter/Worker request is an external side effect; a failed or ambiguous response does not prove the provider did not accept the message.

**Failure scenario:** Telegram accepts a message but the response is lost or the Worker reports an ambiguous error; the application then sends the same notification through WhatsApp.

**Proposed direction:** Replace the binary `sent/null` result with an explicit delivery outcome contract that distinguishes NOT_ATTEMPTED / DEFINITELY_NOT_SENT / SENT / UNKNOWN. Define fallback policy for UNKNOWN separately; do not blindly retry through another channel. Preserve owner-approved channel priority and staff/operations notification routing.

**Required tests:** definite Telegram rejection; transport timeout after provider acceptance; unknown Worker outcome; fallback allowed/blocked by outcome; idempotency/request identity across retries. A real provider acceptance test is outside source-level CI.

### F3-07 — Repeated lookup work in patient reschedule session update

**Status:** VERIFIED operation shape; safety boundaries are intentional  
**Severity:** P2 — candidate for careful consolidation  
**Evidence:**
- `updatePatientRescheduleSession()` holds `Lock.runExclusive('patient-reschedule:' + phone, ...)`.
- Inside the lock it reads the current session, prepares/validates the bounded schema, persists by looking up the row again, writes, then reads back to verify.
- Schema checks also read the Conversations headers during preparation.

**Assessment:** This is multiple reads, but some are purposeful: fresh state under lock, row resolution for update, and persistence verification. It is not safe to label all of them waste or remove them without preserving the same lock and failure guarantees.

**Proposed direction:** Evaluate an internal repository operation that carries a verified row identity/snapshot through the lock-owned mutation and uses a write primitive that cannot silently retarget a different row. Only remove a read if tests prove row identity, freshness, and read-back semantics remain intact. No change to reschedule lifecycle or B6.

### F3-08 — Inbound channel orchestration is duplicated, but policies differ

**Status:** VERIFIED structure; refactoring value requires contract decision  
**Severity:** P3 — maintainability  
**Evidence:**
- `Webhook.js` and `TelegramWebhook.js` both implement claim → Router → reply orchestration.
- WhatsApp additionally records `last_inbound_at_ms` for its service-window policy.
- Telegram deliberately skips that metadata write.
- Telegram has contact-binding identity resolution and sanitized diagnostics; WhatsApp has a different trusted-envelope and identity contract.
- Doctor control is available only through the WhatsApp path.

**Proposed direction:** If useful, extract only the truly shared orchestration seam (e.g. dispatch a normalized, already-authenticated event and handle a Result). Keep channel policy hooks explicit. Do not force both channels through one parser, identity model, logging policy, or outbound formatter.

### F3-09 — Transport-to-intent mappings are duplicated across adapters

**Status:** VERIFIED  
**Severity:** P3 — mapping drift risk  
**Evidence:** Both adapters map patient actions to canonical application messages, including confirmation/cancel and patient rescheduling actions. Their transport IDs and supported capabilities differ; WhatsApp additionally maps doctor-control intents, while Telegram intentionally exposes patient buttons only.

**Proposed direction:** Keep provider-specific IDs, validation, and rendering in each adapter. Consider a small shared canonical patient-intent vocabulary only if it reduces duplicated semantic mapping without importing provider details into Application or weakening Telegram's patient-only allowlist. Add parity tests for shared patient intents and negative tests for channel-exclusive intents.

---

## 6. Existing safety boundaries to preserve

1. **Single Router:** `Core/Router.js` remains the only message-dispatch point (CAS-010).
2. **No new Conversation StateMachine:** current Conversation states remain explicit values in Config and the existing service/repository contracts.
3. **Booking lifecycle:** no changes to Booking Engine, B6 lifecycle, Recovery Audit, Slot StateMachine, double-booking protection, reservation/confirmation/cancellation/rescheduling semantics.
4. **Patient rescheduling lock:** preserve the per-phone lock around fresh read, patch, persist, and verification.
5. **Channel identity:** Telegram `externalId/chat_id` is an address, not patient identity. A verified sender-owned contact binds to the canonical phone. Unknown/unbound Telegram users must not reach Router or create a Conversation.
6. **Doctor control:** authorization remains WhatsApp-only; Telegram adapter's patient button allowlist must not admit doctor actions.
7. **WhatsApp service window:** `last_inbound_at_ms` remains WhatsApp-specific. Telegram must not write it.
8. **Clinic model:** the repository constitution describes a single-clinic-per-deployment model. Do not add multi-tenant clinic identity to Conversation or ChannelBindings as part of cleanup. Do not add a staging fallback. Worker clinic binding and deployment configuration remain outside this source-only audit.
9. **Sheets and locks:** `GoogleSheets` remains the only SpreadsheetApp boundary; do not move Sheets access into Router/Application. Do not weaken ScriptLock/per-phone lock boundaries for fewer calls.
10. **Explicit schemas:** retain explicit Conversations columns and bounded doctor/reschedule field sets; no generic JSON session blob.

---

## 7. Proposed Phase 3 implementation contract direction (NOT FROZEN)

The following is a proposal for review and approval. It is not an implementation authorization.

| Work package | Proposed operation-level change | Required invariant |
|---|---|---|
| P3-1 Conversation mutation integrity | Make ordinary named state transitions Result-based and observable; handle false writes explicitly | No caller reports progress after an unpersisted transition |
| P3-2 Doctor session read | Read union schema + one row once for UX session context | One coherent row snapshot; fail-closed schema |
| P3-3 Doctor session mutation | Lock-owned read/merge/write/verify operation | No lost updates; no network call inside lock |
| P3-4 Patient routing read | Define a single, freshness-safe conversation context handoff | No stale-state dispatch; direct service compatibility retained |
| P3-5 Inbound privacy | Remove raw WhatsApp envelope from logs; sanitize all ingress diagnostics | No patient body/phone/token/signature in parse-failure logs |
| P3-6 Outbound delivery outcome | Represent Telegram proactive send outcomes explicitly and define safe cross-channel fallback | UNKNOWN is not treated as DEFINITELY_NOT_SENT |
| P3-7 Repository operation consolidation | Reduce reschedule/session metadata lookups only where lock/freshness/identity guarantees remain | Preserve current lock and read-back guarantees |
| P3-8 Channel contract cleanup | Share canonical semantics only where genuinely common; retain adapter-specific transport contracts | WhatsApp/Telegram parity without capability leakage |

### Recommended order

1. P3-1 and P3-5 first (state integrity and privacy).
2. P3-2 and P3-3 together (doctor session snapshot and concurrency contract).
3. P3-4 after proving the route/snapshot freshness model.
4. P3-6 with explicit delivery-outcome tests.
5. P3-7 and P3-8 only after operation counts and regression coverage are in place.

### Explicitly not proposed

- No new Booking Engine.
- No Conversation StateMachine.
- No replacement Router.
- No generic channel super-adapter.
- No blanket cache.
- No bulk directory moves.
- No new multi-clinic model.
- No weakening of B6, ScriptLock, per-phone locks, fresh reads, or persistence verification.

---

## 8. Required Phase 3 test plan

### Conversation persistence
- Every ordinary transition returns a meaningful Result.
- A false update result is treated as failure.
- Missing conversation row and write exception do not produce a success reply.
- Doctor UX read performs one schema/header validation and one row lookup.
- Doctor UX concurrent patches cannot overwrite one another.
- Reschedule session update retains lock ownership and fresh-read behavior.
- Inbound metadata update remains monotonic by timestamp and WhatsApp-only.

### Identity and channel isolation
- Telegram unbound chat cannot reach Router or create Conversations.
- Contact ownership mismatch is rejected.
- One canonical phone can use WhatsApp and Telegram while resolving to the same patient conversation.
- Different external chat IDs cannot cross into another phone's data.
- Doctor-control intents remain inaccessible on Telegram.
- Unknown channel/identity remains fail-closed.

### Inbound / outbound
- Raw WhatsApp request body is absent from logs on every parse failure.
- Telegram diagnostics remain sanitized.
- Duplicate inbound claims never re-enter Router.
- WhatsApp and Telegram shared patient intents produce equivalent application semantics.
- Telegram proactive DEFINITELY_NOT_SENT / UNKNOWN / SENT outcomes drive distinct fallback behavior.
- No cross-channel duplicate after an ambiguous Telegram result.

### Regression
- Booking, confirm, cancel, reschedule, B6 recovery, doctor schedule commands, reminders, and existing Telegram T5 parity tests.
- Full hardening regression on the final implementation HEAD.
- Live Apps Script parallel-execution and provider-delivery checks remain separately UNTESTED unless explicitly run in a permitted staging environment.

---

## 9. Measurements and evidence gaps

| Measure | Current evidence | Next measurement |
|---|---|---|
| Router + BookingService conversation lookups | Two source-level lookups on default patient path | Instrumented unit test asserting lookup count and race behavior |
| Doctor UX session reads | Two `findByPhone` + two schema checks per call | Counting repository/Sheets mock |
| Doctor UX update | Read → merge → write → verify, no enclosing lock | Deterministic concurrent interleaving test |
| Reschedule session update | Lock + read + prepare/schema + lookup + write + verify | Count operations while asserting lock remains held |
| Telegram proactive failover | Any failed send falls through to WhatsApp | Simulate accepted-but-response-lost Worker outcome |
| WhatsApp parse-failure privacy | Raw request body is written to log | Sentinel PII absence assertion |
| Production latency/quota | No live measurements available | Not claimed; source-level operation counts only |

No runtime, latency, quota, or production Sheets performance improvement is claimed by this audit.

---

## 10. Phase 3A conclusion

**PHASE 3A: COMPLETED.** The audit has identified verified source-level defects, repeated operations, intentional safety reads, and untested risks. The findings are separated from hypotheses, and a proposed work-package direction is included above.

**PHASE 3B: NOT FROZEN / AWAITING OWNER REVIEW.** The proposal must be converted into a frozen implementation contract before any application-code changes.

**PHASE 3C: NOT STARTED.** No code, tests, schema, deployment configuration, secrets, Sheets, Calendar, Worker, or webhook settings were modified.

### Final safety confirmation

- Booking Engine semantics unchanged.
- No new StateMachine or lifecycle introduced.
- WhatsApp and Telegram source unchanged.
- Clinic isolation configuration unchanged.
- No merge or deployment.
- No Apps Script execution or clasp operation.
- No production Sheets/Calendar access.
- No Cloudflare or Meta/Telegram configuration changes.


## P3-4 implementation resolution — 2026-12-06

**Status: RESOLVED — ordinary-path duplicate lookup removed.**

Router no longer reads Conversations directly. It calls `BookingService.handleIncomingMessageFromRouter()`, which validates the phone and owns one fresh Conversation lookup. Ordinary patient states are handled immediately from that same row. Router-owned special states return only a bounded `_routerDispatch.conversationState` directive; Router remains the sole dispatcher.

The handoff is not a reusable row snapshot. Reschedule/disruption application services retain their fresh persisted-session reads and state/phase checks. `PatientRescheduleService.begin()` now verifies that the current Conversation state matches RESERVED→WAITING_CONFIRMATION or CONFIRMED→BOOKED before opening a new session. BOOKED retains authoritative Availability reconciliation. Direct `BookingService.handleIncomingMessage()` remains backward compatible.

| Path | Before | After |
|---|---:|---:|
| Ordinary patient inbound | Router + BookingService point-read (2) | BookingService point-read (1) |
| Reschedule/disruption special path | route read + authoritative session read | route read + authoritative session read |
| BOOKED special path | route read + Availability reconciliation | route read + Availability reconciliation |

The remaining special-path reads are intentional and have different responsibilities. No global cache, cross-request snapshot, new lock, or lifecycle was introduced.
