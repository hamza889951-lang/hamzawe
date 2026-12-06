# Phase 6 — Comprehensive Testing Architecture Audit

**Status:** AUDIT COMPLETE — CI COVERAGE GAP IDENTIFIED  
**Branch:** `refactor/operation-centric-cleanup`  
**Audit HEAD:** `4ff7c08b808c5b7b20266ea73f5de6d0d9c81f50`  
**Main baseline:** `60823504cca78412169b411084c01d7c7448425d`  
**PR:** #105 — OPEN / DRAFT / NOT MERGED  
**Phase 5 evidence:** Hardening Regression #1361 (`47673287419`) — SUCCESS on exact audit HEAD.

## 1. Audit scope

Enumerated the repository tree at the exact branch HEAD and inspected:

- `.github/workflows/hardening-regression.yml`
- `.github/workflows/validate-cloudflare-workers.yml`
- `package.json`
- all test paths under `tests/`
- `gateway/cloudflare-worker.test.js`

The repository contains **73** `tests/*.test.js` files: **72** `Hardening*.test.js` tests and `ReminderServiceReliability.test.js`. The Hardening workflow runs all 72 hardening tests in its full-regression loop and runs ReminderServiceReliability in a targeted step.

## 2. Coverage map

The existing tests provide broad local/mock coverage across:

| Area | Representative coverage |
|---|---|
| Booking and reservation | B1/B2/B3/B5/B6, live confirmation, canonical time, booking confirmation efficiency |
| Confirmation / cancellation / B6 | B6, B6 terminal proof, calendar delete verification, live confirmation |
| Patient rescheduling | Router, service, session repository, slot selection, stale state, interactive intent map |
| Patient disruption / recovery | M4E/M4F, B6 recovery/terminal proof, stale BOOKED reconciliation, confirmed appointment reconciliation |
| Expiration / maintenance | expired reservation cleanup, locked slot expiration, MaintenanceService |
| Reminders | ReminderServiceReliability |
| Doctor UX / schedule | DoctorControlInteractive, DoctorReportInteraction, SchedulePromotion and ledger |
| Attendance / retention | Attendance audit timestamp tests, retention/archive, retention scheduler separation |
| Sheets data access | point lookup, batch writes, string persistence |
| WhatsApp | adapter interactive, Cloud migration, gateway Worker, webhook interactive list |
| Telegram Hub / engine | T1–T5, adapter/channel policy, patient intent map and fallback outcome tests |
| Partial failures / idempotency | B2 storage lifecycle/bounds, B6 terminal proof, TD01/TD02, webhook and provider fallback tests |

This is repository test coverage, not proof of live end-to-end operation.

## 3. Verified CI gap

`package.json` defines `npm run gateway:cloudflare:test` for `gateway/cloudflare-worker.test.js`. The test exercises the WhatsApp Cloud Worker locally using mocked fetch/Request/Response, signatures, and webhook forwarding.

The current Hardening workflow runs the 72 Hardening tests and the reminder reliability test, but does **not** invoke `npm run gateway:cloudflare:test`.

The separate `validate-cloudflare-workers.yml` workflow checks Worker syntax and performs Wrangler dry-runs; it does not run this unit test. Therefore this Worker unit test exists but is not currently part of PR CI.

**Finding:** a concrete, narrow CI coverage gap exists. Add the existing unit test to the Hardening Regression workflow; do not change Worker code or deploy configuration.

## 4. Limits that local tests cannot prove

The current test architecture uses Node.js test harnesses and mocks. It does not prove:

- live Apps Script / LockService parallel execution behavior;
- Google Sheets quotas, latency, or multi-range atomicity;
- Google Calendar / Sheets cross-service transactionality;
- real Telegram Hub / Telebot Creator delivery and ambiguous provider outcomes;
- real WhatsApp Meta Cloud webhook signatures, provider acceptance, or callback timing;
- Cloudflare production secret correctness, deployed Worker version, routing, or webhook configuration;
- exactly-once delivery from any external provider.

These remain UNTESTED RISK and must not be relabeled PASS by local CI.

## 5. Phase 6 decision

Freeze a narrow test-infrastructure change: add the already-existing Cloudflare WhatsApp Worker unit test to the PR Hardening Regression workflow. Keep all existing tests and assertions unchanged. Do not add live credentials, external service calls, deployment steps, test skips, or weakened assertions.

The full regression remains all `tests/Hardening*.test.js` files plus `ReminderServiceReliability.test.js` and the Cloudflare Worker unit test. Telegram Worker tests remain covered by the existing T3/T4/T5 hardening tests.

**Phase 6 audit verdict:** ACCEPTED; one CI wiring gap will be fixed under the frozen contract.
