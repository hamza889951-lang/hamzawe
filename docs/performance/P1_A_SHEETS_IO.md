# P1-A — Header-only reads and batched text format for `GoogleSheets.appendRow` / `getHeaders`

Status: implemented and unit-verified (deterministic L1 counters). **Not deployed. Not live-tested.**
Base: `main` @ `ce95df5`. The contract's frozen baseline was `91bf7c1`; `main` has since merged the B0 probe work of PRs #117-#120, which does not touch `Infrastructure/GoogleSheets.js` (the file is byte-identical to `91bf7c1`).
Contract item: P1-A of the frozen performance contract (r2).

## What changed

`Infrastructure/GoogleSheets.js` only (plus the guard, CI, test and doc files listed at the end):

1. `_readHeaderRow(sheet)` reads row 1 only: `getRange(1, 1, 1, getLastColumn())`.
   It is equivalent to `getDataRange().getValues()[0]` without transferring any data row.
   - An empty sheet keeps the historical result `['']` (the owner decision of 2026-12-14: the empty-sheet behavior stays literally as it is today).
   - An adapter without `getLastColumn` keeps the original full-range path.
2. `_setTextFormatForStringCells(sheet, row, values)` marks every string cell (empty strings included) as plain text with **one** `getRangeList([...]).setNumberFormat('@')` call; contiguous string cells are grouped into one A1 range.
   - It still runs **before** `setValues`, so ISO-like and digit-only strings stay strings.
   - Only string cells are formatted; numbers, booleans, Dates and `null` are untouched, exactly as before.
   - If `getRangeList` does not exist (lightweight mocks) or the RangeList call throws, the original per-cell path runs (idempotent, same final state). A failure of that path is **not** swallowed.
3. `appendRow` and `getHeaders` use the helpers. Public names, signatures and return shapes are unchanged (frozen by a test).

Out of scope and untouched: `ensureHeaders`, `updateBatch` and every other function that still calls `getDataRange()`; any cross-execution cache; `LogRepository`; `Lock`; settings; gateway code.

## Evidence (L1, deterministic)

Counter definition (pinned here for all later P1 items): every function call on `PropertiesService`, `Properties`, `SpreadsheetApp`, `Spreadsheet`, `Sheet`, `Range` and `RangeList` counts once.
The "before" numbers come from a frozen copy of the pre-P1-A implementation (identical at `91bf7c1` and `ce95df5`) kept in `tests/fixtures/GoogleSheets.baseline.txt` (byte-exact, SHA-256 checked by the test).

| Scenario (SYSTEM_LOG, 8 columns, 5 string cells) | Before | After |
| --- | ---: | ---: |
| One `appendRow` (one log write) | 19 calls | 12 calls (-36.8%) |
| START + END as two separate executions (two log writes) | 38 calls | 24 calls (-36.8%) |
| `getHeaders` alone | 6 calls | 7 calls (+1) |
| Cells transferred by the header read (200 data rows) | 1,608 | 8 |

Acceptance for P1-A alone: at least 35% fewer service calls for one log write (met: 36.8%) and zero full-range reads in `appendRow` / `getHeaders` (met).
`getHeaders` costs one extra call (`getLastColumn`) but transfers one row instead of the whole sheet; for a growing sheet the transferred data, not the call count, dominates the latency.
The 38 -> 17 figure in the contract needs P1-B (execution-local spreadsheet/sheet/header memo) as well; P1-A alone gives 38 -> 24.

L2 (Executions) and L3 (staging end-to-end) timings were **not** measured: this change has not been deployed anywhere.

## Behavior preserved (proved by `tests/HardeningPerfP1A.test.js`)

- Final sheet state (values, types, text-formatted cells) is identical to the baseline for: a typical log entry, missing keys, extra keys, null/number/boolean/Date cells, ISO-like and digit strings, an empty sheet, headers-only sheets, numeric header cells, mixed string/non-string columns, a 30-column sheet (letters beyond `Z`), and a row without any string cell.
- Text format precedes `setValues` (mutation-checked: moving it after `setValues` fails nine tests).
- Fallbacks: no `getRangeList`, a throwing `RangeList`, no `getLastColumn`; a failing per-cell path still raises the same error as the baseline.
- `SHEET_NOT_FOUND` still propagates; `appendRows` still reads no header and no body.

## Risks and open items

- UNTESTED RISK: the real `RangeList.setNumberFormat('@')` on a non-contiguous list was never run against a live sheet in this change. The documented API supports it, and the fallback covers an exception, but not a silent wrong format.
- UNTESTED RISK: a row beyond the sheet grid (the sheet is exactly full). The baseline formats such a cell through `getRange`; whether `RangeList` behaves the same there is unverified. The fallback covers an exception.
- ASSUMPTION: Apps Script `getDataRange()` of a non-empty sheet returns row 1 with exactly `getLastColumn()` cells, so the two header reads are equal.

## Staging check after deployment (owner)

Deploy only after the remaining G0 items are complete (owner decision of 2026-12-16: no deployment before the B0 snapshot, the Triggers/deployment check and the open-PR inventory).
Then trigger one command that writes SYSTEM_LOG and confirm on the sheet: the `phone` and `slotId` cells are still text, the `timestamp` cell is still a date, `success` / `durationMs` are unchanged in type, and a new row is appended at the end.
Capture B0 **before** this deployment and B1 after it, with `PerfProbes` as described in `docs/performance/B0_PROBE_GUIDE.md`, and compare the L1 counters.

## Rollback

Revert the pull request. No data migration, no property or trigger change is involved.

## Files in this change

- `Infrastructure/GoogleSheets.js` (the change)
- `tests/HardeningPerfP1A.test.js` (new: L1 counters, equivalence, interface freeze)
- `.github/workflows/hardening-regression.yml` (syntax check and a targeted "Perf P1" step)
- `tests/HardeningQM1Integration.test.js` (one allowlist entry, see below)
- `docs/performance/P1_A_SHEETS_IO.md` (this file)

## Process note: one file outside the P1 ownership list

`tests/HardeningQM1Integration.test.js` (IT-12) asserts that the set of baseline files whose bytes differ from `tests/qm1/_baseline_manifest.json` equals `ALLOWED_MODIFIED` exactly.
`Infrastructure/GoogleSheets.js` is a manifest file, so any P1 change to it fails IT-12 unless it is allow-listed. The only edit is adding `'Infrastructure/GoogleSheets.js'` to that sorted list.
It is a one-line change in the diff and can be reviewed or reverted on its own. P1-B reuses the same entry; P1-C and P1-D will each need their own entry for `ProcessedMessagesRepository.js` and `SettingsRepository.js`.
