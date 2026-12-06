# Phase 3B — Conversations and Channels Implementation Contract

**Status:** FROZEN FOR IMPLEMENTATION  
**Branch:** `refactor/operation-centric-cleanup`  
**Contract baseline:** `8f830701af1ab3e30f77e56ca821c60a5defe4f0`  
**Main baseline:** `60823504cca78412169b411084c01d7c7448425d`  
**PR:** #105 — OPEN / DRAFT / NOT MERGED  
**Depends on:** `PHASE_3_ARCHITECTURE_AUDIT.md`

This contract freezes the scope and invariants for Phase 3C. It does not authorize merge, deployment, Apps Script execution, clasp operations, production data access, or external configuration changes.

---

## 1. Objective and design decision

Reduce repeated conversation/channel orchestration and repair verified integrity/privacy defects by introducing only narrow, operation-oriented contracts at existing ownership boundaries.

The phase will **not** introduce a new Conversation service merely to wrap the repository, a new StateMachine, a new Router, a generic channel framework, a global cache, or a replacement booking lifecycle.

Existing boundaries remain authoritative:

- `ConversationRepository`: explicit Conversations-sheet persistence and named conversation operations.
- `ChannelBindingRepository` + `ChannelIdentityService`: Telegram binding and identity resolution.
- `Router`: single dispatch point.
- `BookingService`: existing patient booking journey.
- `WhatsAppAdapter` / `TelegramAdapter`: transport-specific parsing, validation, rendering, and sending.
- `MessagingPolicyService`: outbound channel policy.
- `ProcessedMessagesService`: inbound idempotency claim.

The implementation is incremental. Each work package must have targeted tests before moving to the next package.

## 2. Frozen invariants

### 2.1 Booking and conversation semantics

1. Do not change Booking Engine semantics, slot lifecycle, B6, Recovery Audit, reservation/confirmation/cancellation/rescheduling behavior, or double-booking protection.
2. Do not add a Conversation StateMachine or merge Conversation state with slot state.
3. Keep Conversations fields explicit; no JSON session blob and no field removal/renaming in this phase.
4. Keep named state operations as the public repository API; callers must not construct sheet field maps.
5. A state transition is successful only when its persistence operation reports success. A missing row, false write result, or thrown write must be surfaced as a failed Result and must not be represented as a successful progression.
6. Preserve current direct BookingService entry compatibility unless repository-wide call-site evidence proves it unused and a separately tested migration is made.

### 2.2 Concurrency and freshness

1. No blanket conversation cache or cross-request in-memory state.
2. A supplied conversation snapshot may only replace a later read if the caller can prove it is the same normalized identity and the snapshot's freshness contract is sufficient for that route.
3. Never weaken the existing per-phone lock around patient reschedule session read/merge/write/read-back.
4. Doctor UX mutation must serialize the complete read → validate/merge → write → verify sequence under a compatible per-phone lock. Do not hold that lock during network sends.
5. Keep the existing LockService boundaries for booking and slot operations unchanged.
6. Do not remove read-back verification from an operation unless an equivalent integrity guarantee is demonstrated by tests.

### 2.3 Channel identity and policy

1. Telegram chat/external IDs are transport addresses, not patient identity.
2. Telegram binding remains explicit, sender-owned, exclusive, and fail-closed.
3. Unknown/unbound Telegram users never reach Router and never create a patient Conversation.
4. Doctor/admin controls remain WhatsApp-only.
5. WhatsApp `last_inbound_at_ms` remains WhatsApp-specific; Telegram must not update it.
6. WhatsApp and Telegram retain separate transport parsing, provider error handling, capabilities, and rendering.
7. Only canonical patient intent semantics may be shared, and only if this removes real duplicated logic without widening Telegram's allowlist.
8. Clinic routing remains fail-closed. No staging fallback, clinic inference, or cross-clinic identity binding is introduced.

### 2.4 Privacy and observability

1. Raw inbound request bodies, patient message text, phone numbers, access tokens, signatures, headers, and full provider payloads must not be persisted as diagnostics.
2. Parse failures must retain a bounded, non-sensitive reason code sufficient for diagnosis.
3. Telegram's existing sanitized diagnostic policy must not regress.
4. Logging failure must not alter inbound acknowledgement or business state.

## 3. Frozen work packages

### P3-1 — Conversation transition persistence integrity

**Finding:** F3-01 (VERIFIED).

**Scope**
- Change the existing named ordinary conversation transition methods to return a meaningful `Result`.
- Make the internal state-update operation inspect the result from `GoogleSheets.updateRowByColumn()`.
- Return a deterministic failure for missing conversation / false update and a sanitized write failure for thrown exceptions.
- Update BookingService call sites to stop the flow when a required transition was not persisted.
- Preserve the current state names, explicit columns, and transition semantics.

**Out of scope**
- New transition rules or state machine.
- Changing when booking actions occur.
- Blanket read-back after every write. Read-back is required only if the underlying write result cannot establish the contract.

**Acceptance**
- Every ordinary state transition propagates success/failure.
- A false write result cannot produce a successful progression reply.
- Missing row and thrown write are distinguishable from success.
- Existing successful booking responses and state transitions remain behaviorally equivalent.

### P3-2 — Doctor UX session coherent read

**Finding:** F3-02 (VERIFIED).

**Scope**
- Validate the union of required base doctor-session and UX columns once.
- Read the conversation row once.
- Build the base state and UX projection from that same row snapshot.
- Preserve explicit field allowlists and fail-closed schema behavior.

**Acceptance**
- One header/schema read and one conversation point-read per UX session retrieval.
- Both projections come from the same row snapshot.
- Missing required columns and read failures return explicit failures.

### P3-3 — Doctor UX mutation serialization

**Finding:** F3-04 (VERIFIED code structure; race outcome UNTESTED RISK).

**Scope**
- Provide one repository-owned mutation operation that holds a per-phone lock across fresh read, patch validation/merge, persistence, and verification.
- Preserve the current bounded UX field allowlist.
- Use a lock key compatible with other doctor-session mutation entry points.
- Keep network I/O outside the lock.

**Acceptance**
- Deterministic interleaving test proves two independent patches do not lose each other's fields.
- Lock timeout, missing row, write failure, verification failure, and invalid patch are surfaced.
- No doctor UX write path bypasses the serialized operation.

### P3-4 — Router / BookingService conversation lookup consolidation

**Finding:** F3-03 (VERIFIED).

**Scope**
- Reduce the duplicate ordinary patient conversation lookup only after defining an explicit context contract.
- Keep Router as the only dispatcher and preserve special-state, doctor authorization, and BOOKED reconciliation routing.
- Direct BookingService calls remain supported.
- Revalidate identity and state freshness where the context is consumed; do not blindly trust an old snapshot.

**Acceptance**
- Ordinary patient route has one conversation point-read where safe.
- Special routing and BOOKED reconciliation remain unchanged.
- A stale/changed state cannot be dispatched as though it were current.
- Direct BookingService invocation retains existing behavior.

### P3-5 — WhatsApp inbound diagnostic privacy

**Finding:** F3-05 (VERIFIED).

**Scope**
- Remove raw `e.postData.contents` from WhatsApp parse-failure logs.
- Replace with bounded reason code and safe metadata only.
- Inspect adjacent WhatsApp ingress error paths for equivalent raw payload leakage.
- Keep acknowledgement behavior and channel routing unchanged.

**Acceptance**
- Tests inject sentinel phone and patient text into malformed payload and assert neither appears in any emitted log.
- Diagnostic code remains useful and bounded.
- Telegram sanitization remains unchanged.

### P3-6 — Explicit Telegram proactive delivery outcome

**Finding:** F3-06 (fallback behavior VERIFIED; duplicate outcome UNTESTED RISK).

**Scope**
- Replace ambiguous `sent/null` internal signaling with an explicit outcome that distinguishes:
  - `SENT`
  - `DEFINITELY_NOT_SENT`
  - `UNKNOWN`
  - `NOT_ATTEMPTED`
- Define cross-channel fallback only for outcomes that prove Telegram did not accept the notification.
- An `UNKNOWN` result must not trigger an automatic WhatsApp fallback.
- Preserve existing proactive kind allowlist and WhatsApp service-window/template policy.

**Acceptance**
- Definite rejection may follow the explicitly approved fallback path.
- Ambiguous timeout/Worker/provider outcome does not automatically send a duplicate through WhatsApp.
- Successful Telegram send returns without WhatsApp send.
- Existing staff/operations alerts remain WhatsApp-only.

### P3-7 — Patient reschedule repository operation review

**Finding:** F3-07 (VERIFIED operation shape; safety reads are intentional).

**Scope**
- Inspect whether row identity/header work can be carried safely within the existing lock-owned update.
- Remove an operation only if row identity, fresh-read, write targeting, and verification guarantees remain equivalent.
- No change to reschedule lifecycle or old-slot release ordering.

**Acceptance**
- Existing per-phone lock remains held for the full critical section.
- Stale/missing row cannot be silently retargeted.
- Existing read-back verification remains or is replaced with a proven equivalent.
- If no safe reduction is demonstrated, document as intentionally retained rather than forcing a change.

### P3-8 — Shared inbound and intent seams

**Findings:** F3-08 and F3-09 (VERIFIED structure; consolidation value to be proven).

**Scope**
- Extract only small, truly channel-neutral orchestration/intent semantics where tests demonstrate reduced duplication.
- Keep parser, identity binding, provider-specific IDs, interactive rendering, and channel-only capabilities inside the respective adapters/services.
- Keep WhatsApp inbound metadata and Telegram identity/contact-binding policy explicit.

**Acceptance**
- Shared patient intents map to equivalent canonical application semantics.
- Telegram cannot invoke doctor/admin intents.
- No adapter accesses the other adapter's internals.
- If the abstraction does not reduce complexity, leave the duplication and document why.

## 4. Implementation order and change sizing

Required order:

1. P3-1 and P3-5: state persistence integrity and inbound privacy.
2. P3-2 and P3-3: doctor-session coherent read and serialized mutation.
3. P3-4: routing lookup consolidation.
4. P3-6: proactive delivery outcomes.
5. P3-7 and P3-8: only where measurable and safe.

Each package must be implemented in a narrow commit or clearly isolated commit group, with tests added/updated in the same change. Do not combine unrelated architectural responsibilities in one patch.

## 5. Required test contracts

| Area | Required evidence |
|---|---|
| State transitions | success, false update, missing row, thrown write; callers stop after failed persistence |
| Doctor UX read | exact header/row read counts; one-snapshot projection; missing schema/read failure |
| Doctor UX mutation | deterministic concurrent patch interleaving; lock timeout; write/read-back failure |
| Router handoff | one lookup on safe ordinary path; stale-state guard; special-state and direct-service parity |
| WhatsApp privacy | sentinel phone/text absent from logs; bounded diagnostic code |
| Telegram delivery | SENT / DEFINITELY_NOT_SENT / UNKNOWN / NOT_ATTEMPTED behavior; safe fallback |
| Reschedule | lock held across full mutation; row identity/freshness/read-back preserved |
| Channel parity | shared patient intent parity; doctor controls rejected on Telegram |
| Regression | booking, confirm, cancel, reschedule, B6, Recovery Audit, reminders, doctor controls, Telegram T5 |

Mocks must assert meaningful cross-layer contracts, not only implementation call counts. Count-based tests may be used to prove operation reduction but cannot replace state/freshness/concurrency assertions.

## 6. Measurement protocol

Capture source/test-level baseline and post-change counts for:
- Conversation point-reads per ordinary patient inbound route.
- Header/schema reads per doctor UX session retrieval.
- Writes per ordinary state transition.
- Doctor UX mutation critical-section operations.
- Shared intent mapping duplication.

Do not claim latency, quota, or production performance improvements without live measurements. Do not reduce reads if the result weakens freshness, identity validation, locking, or write verification.

## 7. Explicitly deferred / not part of Phase 3

- Exactly-once provider delivery or durable outbox/idempotency infrastructure.
- Cross-resource Sheets/Calendar transactionality and Calendar event recovery debt from Phase 2.
- Availability snapshot optimization from Phase 2.
- Reminder exactly-once delivery debt from Phase 2.
- Live Apps Script parallel execution and real provider acceptance tests.
- Multi-clinic SaaS identity/routing redesign.
- Any changes to Cloudflare Worker, Hub, Meta, Telegram webhook, secrets, or deployment configuration.
- Any change to Apps Script deployment targets or clasp configuration.

If a required fix cannot be completed without one of these deferred systems, surface the dependency and stop that package rather than implementing an unsafe approximation.

## 8. Phase 3C completion gates

A work package is complete only when:
1. Source change is narrow and within this contract.
2. Targeted tests prove both intended behavior and preserved invariants.
3. Relevant regression tests pass.
4. The code review shows no unintended cross-channel or booking-lifecycle changes.
5. Documentation records the exact change and residual risk.

Phase 3 cannot be marked COMPLETED until all applicable packages are complete, regression passes on the final HEAD, and the final CI run for that exact SHA succeeds. Any deferred package must be explicitly reported and the phase verdict must reflect partial completion.

---

## 9. Execution authorization and operational limits

This contract is frozen from the owner's Phase 3 task instructions and the verified Phase 3A audit. It authorizes narrow repository changes, tests, documentation, commits, and PR updates only.

It does **not** authorize:
- merge or deployment;
- Apps Script execution or clasp push/pull/sync;
- production Sheets or Calendar access;
- secret/settings changes;
- Cloudflare, Meta, Telegram, or webhook configuration changes;
- Phase 4 or later work.

**Phase 3B: FROZEN.**  
**Phase 3C: authorized to proceed within the scope above.**


## Contract clarification — P3-1 internal state-writer propagation (2026-12-05)

The P3-1 implementation exposed two additional callers of the shared `_updateState()` helper inside `ConversationRepository`: `setDisruptionSession()` and `clearDisruptionSession()`. They previously ignored the helper's outcome and returned their own success Result. Because M4-F depends on a failed proposal write being visible to `PatientDisruptionService` so it can release the uncommitted candidate and report recovery, this was a verified integrity defect within the same persistence contract.

P3-1 therefore includes propagating the helper's failed Result from both methods, mapped to their existing public error codes. This does not change M4-F lifecycle semantics; it restores the failure signal required by the already-frozen M4-F cleanup path. The full M4F-56 regression is a mandatory acceptance test for this clarification.


## Contract clarification — Doctor session serialization primitive (2026-12-05)

The repository's frozen `Infrastructure/Lock.js` explicitly documents that `Lock.runExclusive(key, ...)` uses `LockService.getScriptLock()`; the key is diagnostic only and does **not** provide a true per-phone mutex. P3-3 therefore uses the existing ScriptLock for the complete doctor-session read → merge → write → read-back critical section, and all three doctor-session writers (`setDoctorControlSession`, `setDoctorControlUxSession`, `updateDoctorControlUxSession`) share that boundary. Doctor UX reads use the same boundary to avoid observing an in-progress multi-range write. No network I/O occurs while held.

This is deliberately stronger serialization than a per-phone lock but has a known contention cost: doctor-session reads/writes can briefly contend with unrelated script operations that use the same ScriptLock. The implementation and tests must not describe this as per-phone locking. A true keyed lock is deferred until the infrastructure provides a safe keyed primitive; no PropertiesService pseudo-lock or unsafe lease protocol is introduced in this phase.


## Contract clarification — P3-7 reschedule snapshot reuse (2026-12-05)

Within `updatePatientRescheduleSession()`, the existing `patient-reschedule:<phone>` ScriptLock critical section already protects the fresh session read, merge, write, and read-back. The operation now carries the row snapshot returned by that fresh read into the writer and marks the schema as already validated, avoiding a second `findByPhone()` and second schema-header check in the same critical section. The write still targets by the normalized phone key, checks the write result, and performs the existing persistence read-back. The lock boundary and rescheduling lifecycle are unchanged.

The repository primitive is still a global ScriptLock despite the phone-labelled key; this package does not claim a true per-phone lock. The reduction is accepted only with the read-back and existing lock retained.

## Contract clarification — P3-8 patient intent catalog (2026-12-05)

The duplicated patient interactive button-ID → canonical-input mapping is moved into an immutable, provider-neutral `Domain/PatientInteractiveIntentMap.js`. WhatsApp composes that patient map with its own WhatsApp-only doctor intent map. Telegram consumes only the shared patient map and continues to reject doctor/admin identifiers. Provider parsing, callback syntax, contact ownership, button labels, rendering, and transport capabilities remain in their respective adapters.


## P3-4 implementation clarification — single application-owned lookup (2026-12-06)

- Router remains the only dispatcher and retains the doctor authorization gate.
- Router calls `BookingService.handleIncomingMessageFromRouter(phone, message)`.
- BookingService owns phone normalization/validation and performs one fresh Conversation lookup.
- Ordinary states are processed immediately from that same row.
- Special states return only `{ _routerDispatch: { conversationState } }`; BookingService does not call other services or pass a reusable row snapshot.
- Reschedule/disruption services continue loading their own authoritative persisted sessions. A new reschedule entry additionally verifies the expected ordinary Conversation state before persisting a session.
- BOOKED retains authoritative Availability reconciliation. Slot-level LockService/atomic-update, B6, recovery, and write verification remain unchanged.
- Direct `BookingService.handleIncomingMessage(rawPhone, rawMessage)` remains supported.
- No global cache, cross-request state, new lock, PropertiesService lock, or lifecycle was introduced.
- Router fails closed if the new BookingService handoff boundary is unavailable.

P3-4 acceptance is measured on the ordinary patient path: exactly one Conversation point-read across Router→BookingService. Special-route session and Availability reads remain intentionally separate because they validate different authoritative state.
