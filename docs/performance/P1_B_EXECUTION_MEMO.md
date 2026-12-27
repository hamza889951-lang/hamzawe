# P1-B — Execution-local memo of the Spreadsheet, the Sheet objects and the header row

Status: implemented and unit-verified (deterministic L1 counters). **Not deployed. Not live-tested.**
Stacked on P1-A (PR #122, branch `perf/p1-a-sheets-io`). Contract item: P1-B of the frozen performance contract (r2).

**Merge precondition (execution isolation): met on 2026-12-23, see Results below.**

## What changed

`Infrastructure/GoogleSheets.js`:

1. `_executionCache` holds, for the current execution only: the Spreadsheet, the Sheet objects by name, and the header row by sheet name.
   - `_openSpreadsheet()` reads `SPREADSHEET_ID` and opens the spreadsheet once per execution (the active-spreadsheet path too).
   - `_getSheet(name)` and `getOrCreateSheet(name)` fetch each sheet once per execution.
   - `_getHeaders(name, sheet)` reads row 1 once per execution (P1-A's header-only read); `getHeaders` returns a **copy**, so a caller can never corrupt the memo.
2. Never memoized: a failed open (no hidden retry), `SHEET_NOT_FOUND`, an empty sheet, a missing `getActiveSpreadsheet()`, and any data (rows are always read live).
3. The header memo is dropped by the only two functions that can change or shift row 1: `ensureHeaders` (before and after it writes) and `deleteRowsByNumbers`.
   Every other writer is bounded to data rows: the row-number updates reject row 1 (`INVALID_ROW_NUMBER`), the key-based updates scan data rows only, and an append to an empty sheet is safe because an empty sheet is never memoized.
   The test file keeps tripwire sequences for these cases, so removing one of those guards later fails a test instead of silently leaving a stale memo.
4. `_resetExecutionCache()` starts a new "execution" for tests and probes. Nothing is persisted: no `CacheService`, no Script Properties write (checked statically by a test).

`diagnostics/PerfProbes.js`: new manual function `PERF_PROBE_EXECUTION_ISOLATION()` (reads no service, writes nothing). **It is new in this PR and is not on `main`.**

The public `GoogleSheets` surface is unchanged (frozen by a test).

## Evidence (L1, deterministic)

Counter definition and the frozen baseline are the ones pinned by P1-A (`tests/fixtures/GoogleSheets.baseline.txt`, SHA-256 checked by a test).

| Scenario (SYSTEM_LOG, 8 columns, 5 string cells) | Baseline | P1-A | P1-A + P1-B |
| --- | ---: | ---: | ---: |
| First log write of an execution | 19 | 12 | 12 |
| START + END in one execution | 38 | 24 | **17** (-55.3%) |
| START + END as two separate executions | 38 | 24 | 24 |

Acceptance for P1-A + P1-B: at least 50% fewer service calls for the two log writes (met: 55.3%), the spreadsheet opened at most once per execution (met), the header row read once per sheet per execution (met).
Mixed sequences (`appendRow`, `ensureHeaders`, `appendRows`, `deleteRowsByNumbers`, `getOrCreateSheet`, updates, reads, two sheets interleaved) executed inside **one** execution end in exactly the same sheet state and return the same values or errors as the baseline.
Eight deliberate breakages (a missing invalidation, handing out the memo itself, memoizing an empty sheet, not memoizing the spreadsheet, a hidden retry of `openById`, ...) each fail at least one test.

L2/L3 timings were **not** measured.

## Execution-isolation experiment (owner, before merging)

The memo is correct only if Apps Script starts every execution with fresh global state. Prove it on staging:

1. Put the probe on staging. `PERF_PROBE_EXECUTION_ISOLATION` exists **only in this PR's version of `diagnostics/PerfProbes.js`**; it is not on `main`, and this PR must not be merged before the experiment passes. So do not wait for a merge: paste the code below into a **new file** of the staging Apps Script project, and delete that file when the experiment is over (alternatively, sync only this branch's `diagnostics/PerfProbes.js` to staging).

   ```js
   var PERF_PROBE_ISOLATION_STATE = { startedExecutions: 0 };

   function PERF_PROBE_EXECUTION_ISOLATION() {
     var before = PERF_PROBE_ISOLATION_STATE.startedExecutions;
     PERF_PROBE_ISOLATION_STATE.startedExecutions = before + 1;
     var result = {
       ok: before === 0,
       counterAtStart: before,
       counterAtEnd: PERF_PROBE_ISOLATION_STATE.startedExecutions,
       verdict: before === 0 ? 'ISOLATED_FRESH_GLOBALS' : 'GLOBAL_STATE_PERSISTED_ACROSS_EXECUTIONS'
     };
     console.log(JSON.stringify(result));
     return result;
   }
   ```

2. In the Apps Script editor choose `PERF_PROBE_EXECUTION_ISOLATION` and press Run. Read the log: expected `{"ok":true,"counterAtStart":0,...,"verdict":"ISOLATED_FRESH_GLOBALS"}`.
3. Run it again as a separate execution (close and reopen the editor first, or wait a minute). Expected: **the same** result, `counterAtStart` 0.
4. Stronger evidence: add a time-driven trigger on `PERF_PROBE_EXECUTION_ISOLATION` (every minute, staging only), let it fire three or four times, read the executions log, then delete the trigger.

Verdicts:
- `ISOLATED_FRESH_GLOBALS` every time: merge P1-B.
- `GLOBAL_STATE_PERSISTED_ACROSS_EXECUTIONS` even once: **do not merge P1-B** (and do not merge P1-D). The memo would leak between executions; the safe fallback is to keep the Spreadsheet/Sheet handles and drop the header memo, or to drop the memo.

### Results (reported by the owner)

| Run type | Where | Runs | Result |
| --- | --- | --- | --- |
| `PERF_PROBE_EXECUTION_ISOLATION` from the editor | staging | 5 | `counterAtStart: 0` every time (`ISOLATED_FRESH_GLOBALS`) |
| Time-driven trigger, every minute | staging | several (count not reported) | `counterAtStart: 0` |
| Web-app `POST` probe (separate test code, not part of this PR) | isolated environment | 5 | `counterAtStart: 0` every time |

Sample `POST` log line:

```
PERF_ISOLATION_RESULT {"test":"EXECUTION_ISOLATION","method":"POST","counterAtStart":0,"counterAtEnd":1,"timestamp":"2026-12-23T03:41:09.547Z","executionId":"852703c5-632f-4456-a9ff-41872042d559"}
```

No run reused global state, so the precondition is met.
The `POST` runs were made in an isolated environment, not in the clinic script project; that web-app requests behave the same way there is INFERRED (it is platform behavior).

In the Apps Script editor on a phone the Run button may need the browser's "Desktop site" mode.

## Risks and open items

- INFERRED: web-app executions of the clinic project behave like the isolated-environment `POST` runs (see Results).
- ASSUMPTION: a Spreadsheet or Sheet handle stays valid for the length of an execution (at most six minutes for the longest jobs). The handles carry no data.
- Accepted staleness: a header change made by another execution or by a person *during* the same execution is not seen until that execution ends. Header changes are deployment-time events, and `ensureHeaders` invalidates immediately for changes made through this module.
- UNTESTED RISK: the real Apps Script services were not exercised.

## Staging check after deployment (owner)

Deploy only after the remaining G0 items are complete (owner decision of 2026-12-16). Capture B0 before this change and B1 after it with the probe, following `docs/performance/B0_PROBE_GUIDE.md`; compare the L1 counters and the number of `openById` calls per execution.

## Rollback

Revert the pull request. No data migration, no property or trigger change.

## Files in this change

- `Infrastructure/GoogleSheets.js` (the memo)
- `diagnostics/PerfProbes.js` (`PERF_PROBE_EXECUTION_ISOLATION`)
- `tests/HardeningPerfP1A.test.js` (shared with P1-A: multi-sheet harness, baseline oracle, P1-B tests)
- `tests/fixtures/GoogleSheets.baseline.txt` (new: byte-exact baseline copy used as the oracle; a `.txt` so no JS tooling or global-name scan picks it up)
- `docs/performance/P1_A_SHEETS_IO.md` (two references updated), `docs/performance/P1_B_EXECUTION_MEMO.md` (this file)
