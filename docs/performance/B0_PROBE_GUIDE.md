# B0 Performance Probe — staging operator guide

Status: diagnostic utility only; no B0 measurements have been captured by adding this file.

## Safety contract

- The probe is not called from any production entrypoint. It has no trigger and is not wired to Webhook, TelegramWebhook, Scheduler, Retention, or Queue UI.
- It does not write Sheets, Script Properties, CacheService, SYSTEM_LOG, or external services. It stores no sample between executions.
- It does not record callback arguments, return values, message text, patient names, phone numbers, slot IDs, tokens, stack traces, or exception messages.
- It temporarily wraps supported Apps Script service methods during one explicit callback and restores them in a `finally` block.
- If a required root service is missing or a method cannot be wrapped, it fails closed rather than silently claiming complete counts.
- A callback exception is represented only by `status: THREW` and the error class name. The exception text is intentionally discarded.
- Samples are returned to the caller; export them manually after checking that no metadata contains personal data.

## 1. Verify the diagnostic harness

In the Apps Script editor, run `PERF_PROBE_SELF_TEST`.

Expected result:

```json
{
  "ok": true,
  "firstExecutionCalls": 8,
  "secondExecutionCalls": 2,
  "stateIsolated": true,
  "wrappersRestored": true,
  "noPersistence": true
}
```

This is a synthetic in-memory test. It does not connect to Sheets or measure staging.

## 2. Capture one explicitly selected callback

The API is intentionally callback-based so the probe cannot choose or trigger a business operation by itself.

Example shape only:

```javascript
var sample = PerfProbes.measure({
  scenario: 'S5',
  channel: 'Queue',
  coldWarm: 'warm',
  version: 'STAGING_VERSION_LABEL',
  sha: '7da341b9d84b0479e4803040d0c09464dec01ed0',
  sheetRows: {
    Availability: 1670,
    SYSTEM_LOG: 380,
    Settings: 1,
    AttendanceAudit: 0
  }
}, function() {
  // Call only a separately approved, safe, read-only diagnostic operation here.
});
```

The callback must run in the same Apps Script execution as the probe. Do not call `PerfProbes.measure` around a separate webhook request; it cannot observe another execution.

Metadata values above are examples based on the supplied staging export / repository SHA, not a claim that they are current live staging values. Replace them with the actual deployment version, SHA, and row counts recorded for the measurement window.

## 3. Required scenario matrix

Contract r3 defines:

| Scenario | Description | Operational caution |
|---|---|---|
| S1 | List / welcome | Use a controlled test identity; no patient text in sample. |
| S2 | Choose appointment / temporary booking | Mutates Availability; do not run against staging without a separate controlled fixture and cleanup approval. |
| S3 | Confirm | Mutates booking / calendar state; do not run against staging without separate approval. |
| S4 | Cancel | Mutates booking / calendar state; do not run against staging without separate approval. |
| S5 | `QUEUE_getBoard` | Read-only request path; requires a valid test token and controlled date. |
| S6 | `QUEUE_login` | Authentication/session path; may update properties. Do not run without a controlled test operator and cleanup plan. |

For every approved scenario, collect WhatsApp and Telegram separately where applicable, plus Queue for S5/S6; capture cold and warm samples independently; start with n=30 per cell. Do not combine channels, scenarios, or cold/warm states in one percentile calculation.

The helper accepts only the exact scenario labels `S1`–`S6`, channels `WhatsApp`, `Telegram`, or `Queue`, and states `cold` or `warm`.

## 4. L1, L2, and L3 are separate evidence

- **L1:** `totalCalls`, per-service-group `counts`, per-method `methods`, and summed wrapper time `methodDurationMs`. These are same-execution counters only. The groups and methods actually reached are listed under `coverage.patchedGroups`.
- **L2:** Apps Script Executions duration. Record independently from the Apps Script Executions interface, with timestamp, deployment version, SHA, channel/scenario/cold-warm label, and sheet sizes.
- **L3:** user-observed send-to-reply duration. Capture separately with a controlled client stopwatch / timestamp method. Do not substitute Web App execution duration for user-visible latency.

`PerfProbes.summarize(samples)` calculates P50/P90/P95/Max and average service-group counts for a supplied array of samples. It requires same-cell samples; inspect `allSamplesSameScenario` and do not accept a mixed cell.

## 5. Interpretation limits

- The probe can measure only calls made inside its callback and only methods successfully wrapped in that execution. It does not trace external Meta, Telegram, Worker, TBC, Calendar, or network time.
- This helper does not provide P1-O phase tracing and does not measure `claimMs`, `lockWaitMs`, `routerMs`, or `sendMs`.
- It does not automatically instrument a live inbound WhatsApp/Telegram request. Do not add hooks to Webhook/TelegramWebhook or authorize P1-O implicitly.
- If the platform prevents wrapping a service method, treat the sample as invalid and do not compare its counts.
- Never infer cold-start status from a single first-in-container flag; record cold/warm according to a documented, repeatable staging procedure.

## 6. Current baseline caveat

The existing PDF export is a staging snapshot, not a live measurement. The owner reported the latest main was deployed, but the exact deployed version and direct Apps Script UI evidence still need to be recorded. Do not label a sample B0 until those metadata and the required n>=30 scenario cells are captured.
