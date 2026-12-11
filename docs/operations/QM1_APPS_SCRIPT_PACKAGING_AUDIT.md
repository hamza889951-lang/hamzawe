# QM-1 Apps Script packaging audit

Reviewed repository branch: `qm1/integration`.

## Verified

- `appsscript.json` is tracked and sets `timeZone: Asia/Baghdad`, V8 runtime, the existing Calendar advanced service, existing web-app execution/access configuration and OAuth scopes.
- `QueueUI.html` is a tracked source file required by `QueueWebApp.serve()`, which calls `HtmlService.createHtmlOutputFromFile('QueueUI')`.
- New QM-1 runtime source files are tracked under the repository root, `Application/`, `Infrastructure/` and `Repositories/`.
- QM-1 tests are under `tests/`; operational/architecture documentation is under `docs/`.

## Unknown — cannot be established from this repository

- No tracked `.clasp.json` was found in the PR changed-file set; therefore the actual local `rootDir` cannot be proven from GitHub.
- No tracked `.claspignore` was found. Its local contents and actual inclusion/exclusion behavior are not visible from this branch.
- Consequently, the actual clasp upload file set is **UNKNOWN**. It is not valid to infer that tests/docs are excluded or that QueueUI.html is included merely because the files are tracked.

## Required local verification before any future owner-authorized sync

1. In the actual Apps Script workspace, inspect `.clasp.json` and record `rootDir`.
2. Inspect the effective `.claspignore`; confirm it does not exclude `QueueUI.html` or any runtime dependency.
3. Confirm it excludes `tests/**`, `docs/**`, test-only helpers, package tooling and repository-only artifacts.
4. Run `clasp status` and inspect the exact tracked/upload candidates.
5. Do not run `clasp push` as part of this audit.

No `clasp push`, Apps Script deployment, settings edit or live test was performed. This document does not authorize one.
