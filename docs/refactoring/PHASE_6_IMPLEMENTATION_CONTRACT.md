# Phase 6 — Comprehensive Testing Frozen Contract

**Status:** FROZEN FOR IMPLEMENTATION  
**Audit:** `docs/refactoring/PHASE_6_ARCHITECTURE_AUDIT.md`  
**Branch:** `refactor/operation-centric-cleanup`  
**Contract baseline:** `b75c18e7000e0e7e156f91a1e8d0da870faf3a75`  
**Main baseline:** `60823504cca78412169b411084c01d7c7448425d`  
**PR:** #105 — OPEN / DRAFT / NOT MERGED

## 1. Objective

Make the existing local regression suite complete for all tracked test entry points and ensure CI executes it on the PR branch. This is test wiring only; it does not authorize business-code changes or live integration actions.

## 2. Frozen implementation

Modify only `.github/workflows/hardening-regression.yml` to add one step that runs the already-defined package script:

```yaml
- name: Cloudflare WhatsApp Worker unit test
  run: npm run gateway:cloudflare:test
```

Place it after the full hardening regression loop. The existing script executes `gateway/cloudflare-worker.test.js`.

## 3. Required invariants

- Do not change any production source file, Worker source, Wrangler config, appsscript config, secrets, webhook, or deployment workflow.
- Do not alter test assertions, skip tests, mark tests as allowed failures, or suppress errors.
- Preserve the complete `for test_file in tests/Hardening*.test.js` loop.
- Preserve the targeted `ReminderServiceReliability.test.js` run.
- Preserve Node version, timezone, and existing CI step ordering except for the additional unit-test step.
- The new step must run without real credentials or external provider access; test uses its existing mocked environment.
- Do not add deploy or Wrangler deploy commands.
- Do not merge PR #105 or synchronize/deploy Apps Script or Workers.

## 4. Acceptance criteria

1. All 72 `tests/Hardening*.test.js` files execute and pass.
2. `tests/ReminderServiceReliability.test.js` passes.
3. `npm run gateway:cloudflare:test` passes.
4. Syntax checks and all existing targeted workflow steps pass.
5. CI run is SUCCESS on the exact final SHA.
6. No source or deployment configuration changed.

## 5. Reporting classifications

- CI PASS means only the commands executed by that workflow passed.
- Mocks do not establish live Apps Script, Sheets, Calendar, Meta, Telegram Hub, Telebot Creator, or Cloudflare production behavior.
- Live concurrency and exactly-once provider guarantees remain UNTESTED RISK / OPEN debt.

**Frozen decision:** add the existing Worker unit test to PR CI; otherwise preserve all test code and runtime behavior.
