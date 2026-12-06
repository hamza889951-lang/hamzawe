# Phase 5 — Legacy Abstractions & Interfaces Frozen Contract

**Status:** FROZEN — PRESERVE CURRENT CONTRACTS; NO SOURCE CHANGE AUTHORIZED BY AUDIT  
**Audit:** `docs/refactoring/PHASE_5_ARCHITECTURE_AUDIT.md`  
**Branch:** `refactor/operation-centric-cleanup`  
**Contract baseline:** `caa0bb15a17e698cc8f22ca70c59f768f84beb74`  
**Main baseline:** `60823504cca78412169b411084c01d7c7448425d`  
**PR:** #105 — OPEN / DRAFT / NOT MERGED

## 1. Objective

Resolve the Phase 5 question—whether legacy abstractions or interfaces can safely be removed, consolidated, or replaced—using exact-ref call-site evidence and the project constitution. The audit found no safe destructive change. This contract freezes that result; it does not create permission to redesign the listed boundaries.

## 2. Frozen decisions

### 2.1 AppointmentRepository

- Retain the file and its ADR-010 compatibility-layer role.
- Retain all B6 lifecycle ownership and recovery methods; B6LifecycleService actively consumes them.
- Retain B4 `acquireChangeClaim` / `releaseChangeClaim` as migration-only compatibility. Do not wire them into normal B6 execution and do not delete their migration support without a separately approved production inventory/migration contract.
- Retain `findBySlotId`, `findActiveByPhone`, and `attachCalendarEvent` despite no current production call site being found for these wrappers. Their present non-use is documented; ADR-010 compatibility remains the governing reason not to delete them in this phase.
- No method rename, signature change, or delegation change.

### 2.2 LegacySlotTimeParser

- Retain `sort_key → LegacySlotTimeParser` as the sole canonical conversion path under ADR-016 / TD-06.
- Do not add a parallel parser, timestamp field, sort key, local date parser, migration, or generator rewrite.
- A future generator-v2 transition must have a separate architecture audit, migration plan, compatibility window, and regression contract.

### 2.3 CommandExecutor and Result

- Retain `CommandExecutor.execute` as the shared command logging/execution boundary under CAS-011 and ADR-014/015.
- Do not create service-local command wrappers or move command logging into Router.
- Retain `Result.ok` / `Result.fail` as the CAS-008 result contract.
- No return-shape changes or compatibility adapters.

### 2.4 Calendar boundary

- Retain `CalendarRepository` as the application-facing Result/operation boundary.
- Retain `GoogleCalendar` as the only low-level CalendarApp adapter.
- Do not collapse generic event operations with B6 lifecycle-correlated operations.
- Preserve operation-id correlation, fresh inspection, delete verification, and partial-failure reporting.

## 3. Invariants

No Phase 5 work may weaken or bypass:

- CAS-001..003 dependency direction and infrastructure isolation.
- CAS-004 StateMachine ownership of slot transitions.
- CAS-008 Result contracts.
- CAS-009 Clock.now.
- CAS-010 Router single dispatch.
- CAS-011 CommandExecutor ownership.
- CAS-012 no unmeasured caching.
- CAS-014 PROJECT_CONSTITUTION as source of truth.
- ADR-006 Sheets/Calendar non-atomicity.
- ADR-010 AppointmentRepository compatibility boundary.
- ADR-013..015 service and command extraction boundaries.
- ADR-016 canonical temporary sort_key parser.
- ADR-017 background best effort.
- ADR-018 owner validation before atomic slot mutation.
- ADR-019 SlotSelection policy ownership.
- ADR-020 Scheduler orchestration.
- ADR-023 webhook idempotency.

All booking, B6, recovery, reservation, cancellation, rescheduling, channel, and provider contracts remain unchanged.

## 4. Required evidence for any future removal

A future proposal to remove or alter one of these APIs must first provide:

1. Exact branch/HEAD inventory and repository-wide call-site search, including tests and dynamic/global references.
2. A list of all consumers and external/runtime compatibility assumptions.
3. A specific replacement owner and frozen method/result contract.
4. Proof that B4 migration state and B6 ownership/recovery behavior are unaffected.
5. Proof that chronological ordering remains canonical and no second time model is introduced.
6. Targeted regression tests and full regression on the exact final SHA.
7. A separate contract revision if the change conflicts with any ADR or CAS decision.

Absence of a static reference alone is insufficient where ADR-010 or migration compatibility explicitly reserves the interface.

## 5. Implementation scope

The accepted Phase 5 implementation is documentation-only: record the audit, freeze the preserve decisions, and explicitly mark the candidate interfaces as retained. No source, tests, runtime behavior, data schema, or deployment changes are included.

**Acceptance:** all candidates are classified; no unexplained deletion or abstraction replacement remains; all preserve decisions are traceable to consumers or constitutional constraints.
