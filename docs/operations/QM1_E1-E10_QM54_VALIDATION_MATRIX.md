# QM-1 — E1–E10 and QM-54 verification matrix

This matrix distinguishes repository/CI evidence from Apps Script staging, production, external-account and physical-device evidence. The original §9 detailed E1–E10 procedure was not present in the reviewed repository; where the runbook names only a short label, no missing acceptance criteria are invented.

| Item | What the repository/runbook identifies | Automatable evidence now | Required external/live evidence | Status |
|---|---|---|---|---|
| E1 | Public-function exposure | Static inventory of global entry points; negative tests for invalid tokens, malformed arguments, unauthorized owner functions, and no service calls/side effects before authorization (`HardeningQM1Entry.test.js`, P5). | Deploy the web app in staging; enumerate actual callable `google.script.run` globals and confirm each non-login function rejects absent/invalid session; verify no unexpected global entry point is exposed. | PARTIAL — automated source/contract coverage; live Apps Script exposure UNTESTED RISK. |
| E2 | Google identity | QueueOwnerContext unit tests for active/effective identity match, empty identity, mismatch, and exceptions; fail-closed behavior. | Run as the intended clinic owner and as a non-owner using actual Google accounts and the deployed execution mode; verify active/effective identity values and owner operations. | PARTIAL — mocks pass; real account identity UNTESTED RISK. |
| E3 | doGet entry gate on shared deployment | P5 tests cover correct/incorrect entry key, disabled service, neutral rejection, no HTML output and no diagnostic before entry-key proof. | Test the deployed shared web-app URL with correct, missing, invalid and rotated entry key; verify browser cache/referrer/history behavior and that queue data remains gated behind operator login. | PARTIAL — mocked gate pass; deployed shared URL UNTESTED RISK. |
| E4 | 6,500 Availability rows | QM-12 synthetic fixture verifies one Availability read, one Settings read, one audit read, bounded hashing and 120 queue entries. | Measure actual Apps Script execution duration and memory with representative staging data, including slow Sheets and cold start; record p50/p95 and execution quotas. | PARTIAL — synthetic shape/performance pass; live GAS performance UNTESTED RISK. |
| E5 | Named by runbook only | No detailed acceptance text or test mapping found. Existing P1–P6 tests may overlap, but cannot be asserted as E5 evidence. | Recover the original §9 E5 criterion or owner-supplied acceptance text, then run it in staging. | UNKNOWN — do not claim covered. |
| E6 | Named by runbook only | No detailed acceptance text or test mapping found. | Recover the original §9 E6 criterion, then identify whether it needs staging, external identity or operator interaction. | UNKNOWN — do not claim covered. |
| E7 | Named by runbook only | No detailed acceptance text or test mapping found. | Recover the original §9 E7 criterion and execute against staging with no real patient data unless explicitly approved. | UNKNOWN — do not claim covered. |
| E8 | Named by runbook only | No detailed acceptance text or test mapping found. | Recover the original §9 E8 criterion and execute in the appropriate environment. | UNKNOWN — do not claim covered. |
| E9 | Read-only verification on production | Static inspection and Node tripwires verify the Queue read path has no write API, no Calendar calls and no external network calls. | If the owner later authorizes a production read-only check, use a dedicated non-patient account and verify Sheets audit/history remains unchanged. This handoff does not authorize production access or writes. | PARTIAL — static/mock read-only proof; production verification NOT PERFORMED. |
| E10 | Explicit OAuth scopes for HtmlService/CacheService | `appsscript.json` can be inspected for declared scopes; code-path static tests show HtmlService and CacheService use. | Deploy/authorize in staging and verify actual consent prompt, effective scopes and behavior under the deployed web-app execution identity. | PARTIAL — manifest/source inspection only; live OAuth authorization UNTESTED RISK. |
| QM-54 | Real iOS/Android phone and desktop layout | DOM/UI regression verifies RTL, touch-target minimums, text sizes, focus, login/session lifecycle, interactions and a 120-card fixture. | Use a real iOS device and Android device at approximately 390 CSS px, plus desktop at 1280 px. Test sign-in, refresh/session restore, search/filter, phone reveal/hide, mark/no-show, undo, stale booking, offline/reconnect, expiry, text scaling and keyboard/focus. Capture screenshots and device/browser versions. | UNTESTED RISK — no real-device evidence in this repository. |

## QM-54 staging execution procedure

1. Use a staging deployment and synthetic clinic fixtures only; do not use production patient data.
2. Record device model, OS version, browser version, viewport/CSS width, zoom/text scale, deployment version and test account role.
3. At 390 px: verify no horizontal overflow, Arabic RTL reading order, every control at least 48×48 CSS px, text at least 16 px, and no clipped status/phone disclosure.
4. Exercise login success/failure/lock, refresh with valid session, expired session, logout, board refresh, search and all filters.
5. Exercise one CONFIRMED booking through mark-present, mark-no-show, undo before commit, delayed response, stale booking token and conflicting final decision. Verify Sheets row and audit outcome are consistent.
6. Exercise online→offline→online while the board is visible and while a decision is armed/sending. No duplicate attendance request may be emitted.
7. Reveal one eligible phone, verify it hides on timeout, page hide and logout; verify COMPLETED/NO_SHOW never disclose.
8. Repeat at 1280 px desktop; verify keyboard navigation and visible focus.
9. Record every case as PASS/FAIL/BLOCKED with screenshot/video evidence. Any failure involving identity, booking ownership, data disclosure or duplicate writes is release-blocking.
10. Do not mark QM-54 complete until both mobile platforms and desktop have evidence.

## Release interpretation

- A Node mock, synthetic performance fixture or GitHub Actions pass is not a live Apps Script test.
- E5–E8 cannot be closed without their missing original acceptance criteria.
- E9 is not permission to access or modify production. No production edit was performed.
- No staging deployment, clasp push, OAuth prompt, external account test or physical-device test was performed in this work.
