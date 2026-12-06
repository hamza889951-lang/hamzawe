# Phase 5 — Legacy Abstractions & Interfaces Architecture Audit

**Decision:** AUDIT COMPLETE — NO SAFE PRODUCTION API REMOVAL OR REPLACEMENT JUSTIFIED  
**Branch:** `refactor/operation-centric-cleanup`  
**Audit HEAD:** `bd447beba871a8557c50694ed0aefecebf0bba1d`  
**Main baseline:** `60823504cca78412169b411084c01d7c7448425d`  
**PR:** #105 — OPEN / DRAFT / NOT MERGED  
**CI:** Hardening Regression #1358 (`47629936464`) — SUCCESS on the exact audit HEAD.

## 1. Scope and method

This audit reviewed legacy/compatibility boundaries and shared interfaces rather than file size or naming. Source was read at the branch HEAD, repository tree was enumerated, and symbol-reference searches were run against the exact branch ref. The review covered:

- `AppointmentRepository.js` and its callers/tests.
- `LegacySlotTimeParser.js` and its production/test consumers.
- `Application/CommandExecutor.js` and command callers.
- `Result.js` and CAS-008.
- `Repositories/CalendarRepository.js` / `Infrastructure/GoogleCalendar.js`.
- The applicable constitution decisions ADR-010, ADR-013..016, CAS-008, CAS-011, and TD-06.

No production data, Apps Script runtime, Sheets, Calendar, secrets, or deployment environment was accessed.

## 2. Findings — AppointmentRepository

### Current responsibilities

The current repository has three materially different responsibility groups:

1. **B6 lifecycle ownership fence:** `acquireB6LifecycleOwnership`, `getB6LifecycleOwnership`, `setB6LifecycleOwnershipState`, `beginB6RecoveryOwnership`, and `releaseB6LifecycleOwnership`. These are actively called by `Application/B6LifecycleService.js` and participate in ownership, recovery, and lifecycle fencing. They are not legacy dead code.
2. **B4 migration compatibility:** `acquireChangeClaim` and `releaseChangeClaim`. The code documents them as retained for production-gated inventory/migration only. Their regression coverage is in `tests/HardeningB4.test.js`. They must not be reactivated as the normal B6 lifecycle or deleted while migration compatibility is still an explicit requirement.
3. **Appointment-shaped compatibility methods:** `findBySlotId`, `findActiveByPhone`, and `attachCalendarEvent`. Exact-ref code search found no application caller for the first two; `attachCalendarEvent` is referenced by `tests/HardeningTD01.test.js` but no production caller was found.

### Decision

Do not remove or rename these methods in Phase 5. ADR-010 explicitly freezes `AppointmentRepository` as the compatibility layer for the future Appointment entity. Lack of current application call sites is evidence of non-use today, not evidence that the constitutionally reserved compatibility surface is unnecessary. The B4 claim methods additionally have a documented migration role. No alternate owner-approved interface contract exists that would make removal safe.

This is a deliberate preserve decision, not a claim that every method is currently used at runtime.

## 3. Findings — LegacySlotTimeParser

The parser is not isolated dead code. Exact-ref reference search found 19 references in total: 14 production call sites and five test call sites, including:

- `Slotselection.js`
- `BusNumberCalculator.js`
- `Reminderservice.js`
- `Application/MaintenanceService.js`
- `AvailabilityArchiveRepository.js`
- `Changeservice.js`
- `AvailabilityHorizonMaintainer.js`
- `Application/BookingService.js`
- `Application/MetricsService.js`
- `Application/B6LifecycleService.js`
- `Application/RateFoundationService.js`
- `Application/PatientRescheduleService.js`
- `Application/PatientDisruptionService.js`
- `Application/AffectedAppointmentDiscoveryService.js`

ADR-016 identifies the parser as temporary until generator v2. However, constitution TD-06 explicitly keeps the current canonical representation `sort_key → LegacySlotTimeParser` and prohibits a second timestamp model, second sort key, second parser, migration, or generator rewrite in the deferred scope.

**Decision:** retain the parser and all callers. Removing it or replacing it with local date parsing would fragment chronological authority and violate ADR-016 / TD-06. A generator-v2 migration requires its own future contract.

## 4. Findings — CommandExecutor and Result

- `CommandExecutor.execute` is actively used by BookingService, CancelService, ChangeService, PatientRescheduleService, and DoctorScheduleCommandService. It centralizes START/END command logging, exception-to-Result conversion, and duration measurement.
- CAS-011 assigns command execution/logging responsibility to CommandExecutor. ADR-014/015 govern when command logic may be extracted; neither authorizes replacing the shared executor with service-local wrappers.
- `Result.ok` / `Result.fail` in `Result.js` implement the project-wide CAS-008 result contract. No alternate result abstraction was found or justified.

**Decision:** retain these interfaces. No duplicate executor or result wrapper should be introduced.

## 5. Findings — Calendar boundaries

`Repositories/CalendarRepository.js` owns application-facing calendar operations and Result conversion; `Infrastructure/GoogleCalendar.js` owns CalendarApp access and low-level event operations. Their separation is consistent with the project's dependency direction. Generic appointment creation/deletion and B6 lifecycle-tagged operations have distinct contracts; collapsing them would risk losing operation correlation and absence-proof semantics.

**Decision:** retain the boundary. No interface merge or bypass is justified.

## 6. Phase 5 implementation decision

The audit found no safe, constitution-compatible code deletion, rename, or abstraction replacement. The apparent candidates are either actively consumed, explicitly reserved by ADR-010, retained for B4 migration, or are canonical cross-cutting interfaces protected by the constitution.

Therefore Phase 5's correct engineering outcome is a documented preserve decision rather than a cosmetic code change. No source or test file was modified in this phase.

## 7. Evidence classification

- **VERIFIED:** exact-ref branch HEAD, repository tree, source contents, CI #1358, and the cited call-site search results.
- **VERIFIED:** B6 lifecycle ownership methods are called from B6LifecycleService.
- **VERIFIED:** CommandExecutor has five application-service consumers.
- **VERIFIED:** LegacySlotTimeParser has 19 exact-ref references across production and tests.
- **VERIFIED:** ADR-010, ADR-016, CAS-008, CAS-011, and TD-06 text supports retaining the interfaces.
- **INFERRED:** the three appointment-shaped compatibility methods may be useful to a future Appointment entity; ADR-010 establishes the compatibility boundary, but does not prove a specific future call.
- **UNKNOWN:** external scripts or undocumented consumers outside this repository.
- **UNTESTED RISK:** no live Apps Script execution or external compatibility inventory was performed.

## 8. Scope safety

No application code, tests, schema, sheet, Calendar, Apps Script project, clasp target, Worker, Hub, secret, webhook, production configuration, or deployment was changed. PR #105 remains OPEN / DRAFT / NOT MERGED.

**Phase 5 audit verdict:** ACCEPTED FOR DOCUMENTED PRESERVATION. The frozen contract records the no-change implementation decision and the conditions required before any future API removal.
