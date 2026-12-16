# HAMZAWE message latency trace (staging-only)

## Purpose

Measure one inbound message from Cloudflare Worker receipt until Apps Script finishes
its synchronous webhook work and returns its acknowledgement. Correlate the Worker
round trip with the Apps Script execution duration using one random trace ID.

This directly answers whether Apps Script accounts for most of the measured latency.
It complements the read-only inventory in `PERF_PRE_P1_DIAGNOSTIC()`.

## Enablement

Set the non-secret Worker variable `HAMZAWE_PERF_DIAGNOSTICS=true` on the **staging
Worker only** (both WhatsApp and Telegram Workers if both are being measured).
Leave it unset/false in production. No secrets, triggers, or data stores are added.

Deploy the diagnostic code to staging only after review and explicit deployment
authorization. The Apps Script side emits a timing line only when it receives a
valid random UUID in `perf_trace`.

## Run

1. Send one controlled test message to the staging WhatsApp or Telegram bot.
2. In Cloudflare Worker logs, find `HAMZAWE_PERF_TRACE_WORKER` and copy its
   `traceId`, `workerTotalMs`, and `appsScriptRoundTripMs`.
3. In the matching Apps Script execution log, find
   `HAMZAWE_PERF_TRACE_GAS` with the same `traceId`; copy
   `appScriptDurationMs`.
4. Repeat with one message per request. Capture at least 30 samples per channel
   and classify cold/warm consistently.

## Interpretation

- `workerTotalMs`: Worker ingress to Apps Script acknowledgement for a single
  controlled message request. For Telegram Hub, it covers the Hub-to-Worker path
  from Worker receipt; it does not include upstream Telebot Creator delivery time.
- `appsScriptRoundTripMs`: Worker time spent forwarding to Apps Script and
  receiving its final ContentService response, including Google redirect handling.
- `appScriptDurationMs`: time spent inside the Apps Script `doPost` execution,
  including synchronous routing and the outbound reply attempt.
- Approximate non-Apps-Script overhead = `workerTotalMs - appScriptDurationMs`.
  Treat this as an estimate: it also contains network/redirect/Worker work and
  the clocks are independent. Never subtract timestamps across platforms.
- The synchronous reply attempt is included; actual handset display/read time is
  not. WhatsApp Meta delivery confirmation and Telegram client rendering are not
  measured.

## Safety

- Disabled by default; enable only on staging.
- No message text, phone, chat ID, message ID, patient data, tokens, or payloads
  are emitted in trace records.
- Trace IDs are random UUIDs, request-scoped, and not persisted by Apps Script.
- Apps Script writes only to its execution log; Worker writes sanitized timing
  records to Worker logs.
- No business operations are initiated by the diagnostic itself; the operator
  sends an ordinary controlled test message.
