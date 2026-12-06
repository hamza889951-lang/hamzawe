# Phase 4 — Architecture Audit

**Status:** AUDIT COMPLETE — CONTRACT TO BE FROZEN BEFORE IMPLEMENTATION  
**Branch:** `refactor/operation-centric-cleanup`  
**PR:** #105 — OPEN / DRAFT / NOT MERGED  
**Audit HEAD:** `84e9c5f6cce037e91876efb2f2446b78dcd16a15`  
**Main baseline:** `60823504cca78412169b411084c01d7c7448425d`  
**Baseline verification:** 2026-12-06

## 1. Verified baseline

- The branch HEAD is `84e9c5f6cce037e91876efb2f2446b78dcd16a15`; it matches the supplied last-known SHA. The latest commit is `docs(router): align lookup ownership comments`.
- PR #105 is OPEN, DRAFT, NOT MERGED; base `main`; head `refactor/operation-centric-cleanup`; 191 commits and 56 changed files at audit time.
- Hardening Regression run #1343 (`47624392339`) completed SUCCESS on the exact HEAD above.
- The latest commit list contains the P3-4 implementation and documentation commits; no commit after the verified HEAD was observed.
- PR #105 already carries the Phase 0–3 refactoring series. Continuing Phase 4 on the same branch is the least disruptive option: it preserves the single program review context and avoids a needless branch split. No history rewrite or rebase is required.

## 2. Prior decisions and constraints

Phase 0 established the project constitution and the operation-centric pragmatic architecture. Phase 1 improved Sheets range writes and safe locked maintenance operations. Phase 2 consolidated booking settings reads and staged expired-reservation cleanup while retaining freshness and partial-write reporting. Phase 3 repaired conversation persistence, doctor UX reads/mutations, channel intent seams, WhatsApp diagnostic privacy, Telegram delivery outcome reporting, reschedule persistence, and Router/BookingService lookup ownership.

The latest Phase 3 progress entry records P3-4 as VERIFIED/CLOSED on `6f805c4bc8769008e0e7901637d0837c54196e0c`, with final Hardening Regression run #1341 successful; run #1343 also succeeds on the current HEAD. Earlier contradictory Phase 3 progress snapshots are historical entries, not the latest verdict.

Preserve all existing booking lifecycle, B6, Recovery Audit, StateMachine, slot atomicity, LockService, fresh revalidation, Calendar event persistence, explicit Conversation schema, and WhatsApp/Telegram capability boundaries. No production integrations or deployment resources are in scope.

## 3. Findings inventory

| Problem | Location | Evidence | Impact / risk | Priority | Recommendation |
|---|---|---|---|---|---|
| Repeated Settings and bus-number preparation for every reminder | `Reminderservice.js`, `BusNumberCalculator.js`, `SettingsRepository.js` | **VERIFIED:** each candidate builds message and delivery options separately. Both builders independently call `BusNumberCalculator.fromSlot()` and `_getClinicWorkStartDisplay()`. `fromSlot()` calls `fromTime()`; `fromTime()` calls `SettingsRepository.getAll()` and `getSlotDurationMinutes()`, which itself calls `getAll()`. The work-start display helper adds another `getAll()`. This is six Settings reads and two bus calculations per reminder candidate in the current implementation. | Repeated Sheet reads increase execution time/quota consumption and can produce message/template metadata from different Settings snapshots within one reminder job. | HIGH (bounded, directly measurable) | Phase 4: prepare one presentation context and reuse it for message + delivery options; use one Result-based Settings snapshot for the batch and pass it explicitly to bus calculation. |
| Reminder send / sent-marker non-atomicity | `Reminderservice.js`, `SlotRepository.atomicUpdate()` | **VERIFIED:** provider send occurs before `Reminder_sent` is persisted. The source explicitly documents that marker failure can permit a later duplicate send. Existing reliability test covers send failure and marker failure separately. | A provider-accepted send followed by marker write failure can be retried on a later Scheduler run. Exactly-once is not guaranteed. | CRITICAL | Keep outside Phase 4. Requires a separate idempotency/recovery contract and provider semantics; do not invent a lease or change marker schema here. |
| Availability query and per-candidate revalidation cost | Reminder candidate discovery and `findByIdResult()` | **VERIFIED:** one candidate query is followed by a fresh point read per candidate immediately before send. | Potential Sheets cost grows with candidate count, but the fresh read prevents stale cancellation/availability/sent-marker decisions. | HIGH | DEFERRED; do not remove authoritative revalidation absent a safe locked claim protocol. |
| Global ScriptLock contention in doctor UX mutation | `ConversationRepository.js`, `Infrastructure/Lock.js` | **VERIFIED / DOCUMENTED:** Phase 3 uses the existing global ScriptLock, not a true per-phone lock. | Brief contention with other ScriptLock users; live parallel Apps Script behavior remains untested. | MEDIUM | Remains Phase 3 limitation; separate infrastructure decision needed. |
| Sheets multi-range write partial failure | `Infrastructure/GoogleSheets.js`, conversation and maintenance repositories | **VERIFIED / DOCUMENTED:** Sheets operations across multiple ranges are not transactions; earlier successful ranges cannot be rolled back if a later range fails. | Partial persistence requires operation-specific recovery. | HIGH | Retain existing Results, staged ordering, and recovery; outside Phase 4. |
| Calendar / Sheets external-effect non-atomicity | Booking, cancellation, rescheduling and Calendar boundaries | **VERIFIED / DOCUMENTED:** Calendar effects and Sheets persistence are separate operations; B6 and Recovery Audit carry the existing checkpoints. | Partial external effects remain possible; no distributed transaction exists. | HIGH | Outside Phase 4; preserve B6 and existing event-ID persistence. |
| Telegram delivery exactly-once | Telegram adapter, Worker/Hub boundary | **VERIFIED / DOCUMENTED:** explicit UNKNOWN outcome prevents immediate WhatsApp fallback but does not create durable exactly-once delivery. | Later retries may still duplicate a provider-accepted send. | HIGH | Outside Phase 4. |
| Live Apps Script concurrency and provider behavior | Runtime integrations | **UNTESTED RISK:** CI uses deterministic test doubles; no live parallel Apps Script/Sheets/Calendar/Meta/Telegram/Worker acceptance was run in this phase. | Runtime-specific lock, quota, provider ambiguity, and deployment behavior are not established by unit tests. | HIGH | Remains an explicit release/operational limitation; no live access authorized. |

## 4. Selected Phase 4 scope

**Selected domain: Reminder preparation snapshot consolidation (presentation preparation only).**

This is a narrow, source-proven inefficiency inside one existing application operation. It is safer and more verifiable than attempting to solve reminder delivery exactly-once with the current boolean marker and no provider idempotency contract. The change can reduce repeated Settings reads without touching the send/mark ordering, delivery policy, candidate eligibility, or authoritative fresh slot revalidation.

### Root cause

`collectPendingReminders()` independently constructs `message` and `deliveryOptions`. Both paths calculate the bus number and clinic work-start presentation again. Bus calculation itself performs multiple Settings reads. No single preparation context is shared across those outputs.

### Options considered

1. **Leave current implementation:** no regression risk, but six Settings reads and duplicate presentation calculations remain per candidate.
2. **Memoize Settings globally or across executions:** rejected; hidden mutable/global cache introduces freshness and invalidation complexity.
3. **One explicit batch Settings snapshot + one per-slot presentation object:** recommended. Read Settings once through `getSettingsResult()`, pass that snapshot explicitly to the existing bus calculator through an optional argument, calculate bus/work-start once per slot, then render both message and delivery options from the same result. Existing one-argument callers remain compatible.
4. **Change Reminder_sent lifecycle / add outbox or lease:** rejected for this phase; it changes delivery/recovery semantics and requires a separate contract, schema/provider idempotency analysis, and stronger concurrency proof.

### Recommended design

- Read Settings once per `collectPendingReminders()` batch using `SettingsRepository.getSettingsResult()`.
- Extend `BusNumberCalculator.fromSlot(slot, settingsSnapshot)` as an optional additive argument; one-argument callers retain current behavior. When a snapshot is supplied, derive duration through the existing `SettingsRepository.getSlotDurationInfo(settingsSnapshot)` source of truth.
- Build one internal presentation object per candidate: date display, bus calculation Result, work-start display Result, and the existing fallback mode.
- Derive the patient message and WhatsApp template options from that same object.
- If Settings cannot be read or presentation cannot be derived, preserve the existing fail-closed patient wording and `REMINDER_NO_BUS` delivery options. Do not expose exact slot time.
- Keep candidate filtering, fresh slot revalidation immediately before send, provider send call, `Reminder_sent` atomic update, Result/error handling, Scheduler stage order, and logging unchanged.
- No cache beyond the lifetime of the current collection call; no new lock, lease, schema field, state, retry, or channel fallback.

## 5. Scope boundaries

**In scope**
- Reminder presentation preparation in `Reminderservice.js`.
- Optional explicit Settings snapshot support in `BusNumberCalculator.js`.
- Focused tests in `tests/ReminderServiceReliability.test.js` and any narrowly required regression fixture updates.
- This audit, frozen contract, and progress document.

**Out of scope**
- Reminder send idempotency, duplicate suppression, marker schema, provider retry behavior, and Scheduler concurrency.
- Availability candidate query or fresh per-slot revalidation.
- Booking, confirmation, cancellation, rescheduling, B6, Recovery Audit, Calendar, Conversations, channel adapters, Worker, Meta, Telegram, or WhatsApp transport behavior.
- Sheets schema/data, production configuration, Apps Script/clasp, deployment, and live integration access.

## 6. Required proof and acceptance

- Exactly one Settings snapshot read per reminder collection batch, including empty candidate batches only if the implementation deliberately chooses to read before discovering candidates; preferred behavior is one read only when there is at least one candidate.
- Exactly one bus calculation and one work-start derivation per candidate.
- Both message and delivery options derive from the same presentation object and same Settings snapshot.
- Configured duration and fallback duration preserve the existing `getSlotDurationMinutes()` semantics.
- Settings read failure and invalid work-start preserve the existing no-bus patient-safe fallback.
- Exact slot time is never included in patient reminder text or template parameters.
- Candidate eligibility, fresh slot revalidation, send-before-marker ordering, marker atomicity, partial failure Results, and Scheduler integration remain behaviorally unchanged.
- Existing reminder reliability tests and full Hardening Regression pass on the exact final SHA.
- No live Apps Script or provider behavior is claimed.

## 7. Final audit decision

Proceed with Phase 4 under the frozen contract in `PHASE_4_IMPLEMENTATION_CONTRACT.md`. This audit does not claim the known reminder duplicate-send risk, Calendar/Sheets non-atomicity, Availability snapshot cost, global ScriptLock contention, or Telegram exactly-once limitation is resolved.
