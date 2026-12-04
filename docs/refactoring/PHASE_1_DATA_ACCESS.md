# Phase 1 — Data Access Layer

**Decision: COMPLETED (scoped data-access phase).**  
**Branch:** `refactor/operation-centric-cleanup`  
**Baseline:** `60823504cca78412169b411084c01d7c7448425d`  
**Validated implementation HEAD:** `35efc3a95fad3987be20873320167b16e6cb245d`  
**PR:** #105 (open Draft; not merged)

## Scope

This phase improves existing Sheets access and repository paths without changing business lifecycle, schema, Calendar behavior, channel routing, or production configuration.

Reviewed: `Infrastructure/GoogleSheets.js`, `Repositories/SlotRepository.js`, `AvailabilityArchiveRepository.js`, `LogArchiveRepository.js`, `ConversationRepository.js`, `SettingsRepository.js`, and `Application/MaintenanceService.js`.

No broad rewrite of Conversation or Settings repositories was justified by the focused findings. Their contracts remain unchanged.

## Findings and changes

### GoogleSheets.updateRowByColumn

Before: each requested field used an individual `setValue()`.  
After: requested columns are resolved/sorted once and consecutive columns use one `setValues()` call per contiguous run. Non-adjacent fields remain isolated.

Preserved: unrelated cells/formulas excluded from write ranges; missing target rows cause no write; string values retain literal-text formatting; first-match key lookup semantics remain unchanged.

### Explicit physical-row column writer

Added `updateColumnValuesByRowNumbers()`. It writes one named column only, validates physical row bounds and rejects duplicates before writing, sorts rows and coalesces consecutive physical rows. It does not include unrelated columns or rows.

Tests cover adjacent/non-adjacent row runs, duplicate/invalid/out-of-bounds rows, missing columns, and preservation of unrelated/formula cells.

### Passed FREE-slot expiration

Before: Maintenance read the Availability candidate set, then issued a separate `updateBatch()` keyed by `slot_id`.  
After: `SlotRepository.expirePassedFreeSlots(nowMs)` takes the script-wide lock, reads one fresh Availability snapshot, rejects malformed row identity/row numbers and duplicate slot IDs, selects only passed `FREE` rows, and updates only their `status` cells through the batched physical-row writer.

Reservation cleanup, ownership, StateMachine, and booking transitions are unchanged.

Static operation shape for expiration: one Availability snapshot read inside the lock; no per-candidate key lookup; contiguous target rows coalesce into a single-column range write. This is a code-path count, **not** a measured production latency claim.

### Availability retention deletion

Review found that physical row numbers from a fresh Availability snapshot could be invalidated by a concurrent structural mutation between reread and delete. The final fresh-read, exact-snapshot revalidation, row-number collection, delete, and post-delete verification now execute under `Lock.runExclusive()`.

The callback captures repository context explicitly as `repository`. This fixed the CI-discovered `SHEET_NOT_FOUND: undefined` failure.

Known structural mutation paths reviewed:
- `AvailabilityHorizonMaintainer` wraps materialization in `Lock.runExclusive()`; it is the discovered production caller of `SlotRepository.insertBatch()`.
- Slot lifecycle updates use the script-wide lock through `SlotRepository.atomicUpdate()`.
- Retention deletion now uses the same script-wide lock.
- `SlotRepository.insert()` remains a legacy repository method; repository search found no production call site in inspected source. It was not removed or behaviorally changed.

## Efficiency evidence (static, not runtime benchmark)

| Operation | Before | After |
|---|---|---|
| Update N adjacent fields in one row | N cell writes | 1 range write |
| Update fields in K separated column runs | N cell writes | K range writes |
| Expire P passed FREE rows | candidate read + key-based updateBatch | 1 fresh snapshot + contiguous status-column range writes |
| Retention row-number delete | fresh read/delete without shared lock | fresh read/revalidation/delete/post-verification under script lock |

No runtime speedup percentage is claimed. No live spreadsheet benchmark or production data access was performed.

## Tests and validation

Added/updated:
- `tests/HardeningGoogleSheetsBatchWrites.test.js`
- `tests/HardeningSlotExpiration.test.js`
- `tests/HardeningMaintenanceService.test.js`
- `tests/HardeningRetentionArchive.test.js`
- `tests/HardeningGoogleSheetsPointLookup.test.js`
- targeted slot-expiration CI step in `.github/workflows/hardening-regression.yml`

**VERIFIED:** GitHub Actions Hardening Regression run `47371315629` on implementation HEAD completed with conclusion `success`. All targeted steps, including Retention / Archive and locked slot expiration, passed; the full `tests/Hardening*.test.js` regression also passed.

**Separate PR checks:** Cloudflare check-runs `Workers Builds: clinicb`, `Workers Builds: hamzawe`, and `Workers Builds: hamzawe-whatsapp-gateway` reported failure on this SHA. Their detailed build diagnostics were not available in the check-run summaries inspected. No Worker source/configuration was changed in this phase. These remain visible PR-level failures and are not represented as successful.

## Risks and limits

- ScriptLock serializes executions using the same Apps Script project's script lock. It cannot coordinate external spreadsheet editors or unrelated Apps Script projects mutating the same spreadsheet independently.
- The archive/delete flow spans Sheets operations, not a database transaction. Archive-first, exact verification, fresh revalidation, and post-delete verification remain necessary.
- `updateColumnValuesByRowNumbers()` is a low-level primitive; callers must own synchronization and fresh row mapping. Never use stale row numbers.
- No schema migration, live spreadsheet operation, clasp sync, production deployment, or merge occurred.

## Git and deployment state

- PR #105 remains open Draft and unmerged.
- No merge to `main`.
- No Apps Script sync/deploy.
- No Cloudflare deploy.
- No production Sheets mutation.

## Phase decision

**PHASE 1 — COMPLETED** for the scoped data-access improvements and regression evidence. The separate failed Cloudflare PR checks remain an explicitly unresolved PR-level gate, not a hidden success and not a reason to misstate the Hardening Regression result. Continue with Phase 2 under the owner's staged-refactoring authorization, keeping PR #105 unmerged and undeployed.
