# Phase 4 — Implementation Progress

**Status: CLOSED — SCOPED PHASE 4 DELIVERABLE**  
**Branch:** `refactor/operation-centric-cleanup`  
**PR:** #105 — OPEN / DRAFT / NOT MERGED  
**Baseline / pre-implementation SHA:** `84e9c5f6cce037e91876efb2f2446b78dcd16a15`  
**Final PR HEAD validated by Hardening Regression:** `e6ead7b898e15b38fe66ed35470f53633041d75a`  
**Hardening Regression:** run #1356 — `47626306920` — SUCCESS  
**Date:** 2026-12-06

This progress log records execution of the frozen contract. It does not authorize or report merge, deployment, Apps Script/clasp, production data access, or external configuration changes.

## 1. Baseline and governance

- Branch HEAD and PR #105 were re-read before implementation. The branch matched the supplied SHA `84e9c5f6cce037e91876efb2f2446b78dcd16a15`.
- PR #105 was OPEN / DRAFT / NOT MERGED, based on `main`, with the Phase 0–3 refactoring series already present (191 commits / 56 changed files at audit time).
- Hardening Regression run #1343 (`47624392339`) was SUCCESS on the exact pre-implementation SHA.
- Phase 4 continued on PR #105's existing branch. No branch split, rebase, history rewrite, merge, or force update was performed.
- The Phase 4 audit was committed as `28f632b1deddf8eb06687a7b34afabeceb13777c`.
- The frozen contract was committed as `3d30c52f07ed5118e814b3140ebc9fb1b4ecfd09` before application-code edits.

## 2. Selected scope and root cause

Selected scope: **Reminder preparation snapshot consolidation**.

**VERIFIED root cause:** each reminder candidate independently built the patient message and delivery options. Both renderers recalculated bus number and clinic work-start. Each bus calculation read Settings twice (`getAll()` plus `getSlotDurationMinutes()`, which calls `getAll()` again), and each work-start renderer read Settings once. The previous structural cost was therefore six Settings reads, two bus calculations, and two work-start derivations per reminder candidate.

This is a source-level operation count, not a live Sheets latency or quota benchmark.

## 3. Implemented packages

### P4-1 — Explicit Settings snapshot for bus calculation

**Status: VERIFIED**

- `BusNumberCalculator.fromSlot(slot, settingsSnapshot)` and `fromTime(timeValue, settingsSnapshot)` now accept an optional explicit Settings row.
- With a supplied snapshot, slot duration is resolved through the existing `SettingsRepository.getSlotDurationInfo(settingsSnapshot)` source of truth.
- Existing one-argument callers preserve their original `getAll()` / `getSlotDurationMinutes()` behavior.
- No global cache or retained mutable Settings state was introduced.

### P4-2 — One reminder presentation context

**Status: VERIFIED**

- `collectPendingReminders()` returns immediately for an empty candidate set without reading Settings.
- For a non-empty batch it reads one `SettingsRepository.getSettingsResult()` snapshot.
- A malformed successful candidate payload fails closed as `REMINDER_CANDIDATE_RESULT_INVALID`; it is not silently treated as an empty batch.
- Each candidate receives one internal presentation object containing date display, bus Result, and work-start display Result.
- Both message and delivery options render from that same object.
- Settings read failure and bus/work-start calculation failure retain the no-bus fallback and never expose exact `slot.time`.
- Existing no-argument private presentation helper behavior is retained for compatibility with existing in-repository callers/tests; the batch path always passes its explicit snapshot/context and does not invoke that fallback.

### P4-3 — Regression coverage

**Status: VERIFIED**

Updated `tests/ReminderServiceReliability.test.js` to cover:
- zero Settings reads for an empty batch;
- one Settings snapshot for multiple candidates;
- one bus calculation per candidate;
- shared presentation output for message and delivery options;
- Settings snapshot failure and no-bus fallback;
- bus calculation failure and no exact-time leakage;
- malformed candidate payload failure;
- explicit snapshot behavior and legacy one-argument calculator compatibility;
- configured and default slot-duration semantics.

The existing reminder reliability cases remain, including candidate eligibility, fresh per-slot revalidation, provider send failure, marker failure, overlapping invocations, and the documented duplicate-send behavior.

## 4. Files changed

| File | Reason |
|---|---|
| `Reminderservice.js` | Batch-scoped Settings snapshot and one presentation context per candidate; preserved delivery and helper compatibility |
| `BusNumberCalculator.js` | Optional explicit Settings snapshot with unchanged legacy call behavior |
| `tests/ReminderServiceReliability.test.js` | Operation-count, snapshot, fallback, privacy, and compatibility regression coverage |
| `docs/refactoring/PHASE_4_ARCHITECTURE_AUDIT.md` | Evidence-based Phase 4 scope and alternatives |
| `docs/refactoring/PHASE_4_IMPLEMENTATION_CONTRACT.md` | Frozen scope, invariants, tests, and acceptance |
| `docs/refactoring/PHASE_4_IMPLEMENTATION_PROGRESS.md` | This execution and verification log |

No unrelated production source, schema, configuration, Worker, adapter, or booking lifecycle files were changed.

## 5. Verification and CI history

### Final focused verification

- `node --check Reminderservice.js`: PASS in the authoritative Hardening Regression workflow.
- `node --check BusNumberCalculator.js`: PASS in the authoritative Hardening Regression workflow.
- `node --check tests/ReminderServiceReliability.test.js`: PASS in the authoritative Hardening Regression workflow.
- `node tests/ReminderServiceReliability.test.js`: **22/22 PASS** on implementation SHA `a80781e33bc99e52074105ce5ccf593b6a9cd466`.
- Existing `HardeningPatientPresentation.test.js` regressions: PASS within full Hardening Regression.
- Full `tests/Hardening*.test.js` regression: PASS.
- Hardening Regression run #1356 (`47626306920`): **SUCCESS on final PR HEAD `e6ead7b898e15b38fe66ed35470f53633041d75a`**. Run #1355 (`47626154686`) was an earlier successful validation on intermediate implementation SHA `a80781e33bc99e52074105ce5ccf593b6a9cd466`, not the final PR HEAD.

### Intermediate CI iterations

Several intermediate workflow attempts failed while the implementation and test harness were being brought into alignment. The failures exposed:
- message newline escaping in the generated edit;
- a VM Date fixture realm mismatch;
- a test fixture that did not restore its candidate-query stub between cases;
- existing patient-presentation tests calling legacy no-argument private helpers.

These were corrected at their causes. The compatibility helpers were preserved; no production behavior was weakened to make tests pass. Earlier failed runs are retained as iteration history and are not presented as final verification.

## 6. Operation-count and behavior impact

| Measure | Before | After |
|---|---:|---:|
| Settings reads per reminder candidate | 6 | 1 shared read per non-empty batch |
| Settings reads for an empty batch | N/A | 0 |
| Bus calculations per candidate | 2 | 1 |
| Work-start derivations per candidate | 2 | 1 |
| Fresh Availability point revalidation before send | 1 per candidate | unchanged |
| Provider send / Reminder_sent mutation ordering | send then marker | unchanged |

The Settings snapshot is presentation-only and scoped to one collection invocation. It does not replace fresh Availability revalidation or authorize any booking decision.

No runtime speedup, Apps Script quota saving percentage, or production integration behavior is claimed.

## 7. Acceptance matrix

| Criterion | Status | Evidence |
|---|---|---|
| Baseline SHA / PR / CI rechecked | VERIFIED | Phase 4 audit |
| Root cause established from source | VERIFIED | Phase 4 audit and existing implementation |
| Architecture audit created | CLOSED | `PHASE_4_ARCHITECTURE_AUDIT.md` |
| Frozen contract created before code | CLOSED | `PHASE_4_IMPLEMENTATION_CONTRACT.md` |
| One Settings snapshot per non-empty batch | VERIFIED | 22/22 focused tests |
| One bus calculation per candidate | VERIFIED | 22/22 focused tests |
| Empty batch does not read Settings | VERIFIED | Focused test |
| Fallback and exact-time privacy preserved | VERIFIED | Focused and patient-presentation regression tests |
| Existing calculator call compatibility | VERIFIED | Focused test |
| Candidate eligibility / fresh revalidation unchanged | VERIFIED | Existing reliability regressions |
| Send / marker / Scheduler semantics unchanged | VERIFIED | Existing reliability and full regression |
| Full Hardening Regression | VERIFIED | Run #1356 on exact final PR HEAD |
| Residual debt documented | VERIFIED | Audit and contract |
| Production-side actions avoided | VERIFIED | No Apps Script/clasp, Sheets/Calendar mutation, Worker, secrets, webhooks, or deployment |

## 8. Residual debt — remains open outside Phase 4

| Debt | Status after Phase 4 |
|---|---|
| Reminder duplicate risk after provider acceptance and marker persistence failure | OPEN — unchanged |
| Reminder overlapping Scheduler executions may both send before marker persistence | OPEN — unchanged |
| Provider ambiguous outcome / exactly-once guarantee | OPEN — unchanged |
| Availability candidate query + fresh per-candidate revalidation cost | DEFERRED — freshness guard retained |
| Sheets multi-range writes are not transactional | OPEN — existing staged recovery remains |
| Calendar / Sheets non-atomic external effects | OPEN — B6 and Recovery Audit unchanged |
| Doctor UX global ScriptLock contention | OPEN — Phase 3 limitation |
| Live parallel Apps Script / Sheets / Calendar / Meta / WhatsApp / Telegram / Worker tests | UNTESTED RISK |
| Telegram exactly-once delivery | OPEN — Phase 3 limitation |

No excluded debt is marked resolved by this phase.

## 9. Final verdict

**PHASE 4: CLOSED — WITHIN THE FROZEN REMINDER-PREPARATION SCOPE.**

All scoped code, compatibility, patient-presentation, operation-count, and full regression criteria passed on the implementation SHA above. The reminder duplicate-send risk and other listed operational debts remain open and documented.

PR #105 remains OPEN / DRAFT / NOT MERGED. No merge, Apps Script/clasp action, Clinic B modification, live Sheets/Calendar mutation, Worker deployment, secret/webhook/Meta/Telegram change, or Phase 5 work was performed.
