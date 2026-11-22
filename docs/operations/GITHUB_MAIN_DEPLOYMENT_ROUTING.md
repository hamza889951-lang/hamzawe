# GitHub Main-Branch Deployment Routing

## Source of truth

After the Telegram integration PRs are merged, `main` is the canonical source branch for the repository. Feature branches are historical working branches, not deployment sources.

This document governs only the two Cloudflare Workers explicitly named below. It does not configure Apps Script, the Telegram Hub, ClinicB, or any other Cloudflare service.

## Explicit deployment routes

| Source files changed on `main` | Destination | Workflow |
|---|---|---|
| `gateway/telegram-worker.mjs`, `wrangler.telegram.jsonc` | `hamzawe-telegram-gateway-staging` | `deploy-telegram-staging.yml` |
| `gateway/cloudflare-worker.mjs`, `wrangler.jsonc` | `hamzawe-whatsapp-gateway` | `deploy-whatsapp-production.yml` (manual only) |

Both workflows use an explicit Wrangler config. They never use the default config to deploy Telegram, and they never use the Telegram config to deploy WhatsApp.

- Telegram staging validates on PRs and deploys from `main` only after `DEPLOY_TELEGRAM_STAGING=true`.
- WhatsApp production validates on PRs but deploys only through a manual `workflow_dispatch` from `main`, with the confirmation input set to true and `DEPLOY_WHATSAPP_PRODUCTION=true`.
- No PR event deploys either Worker.
- Each destination uses its own Cloudflare API token and account ID.
- The workflows do not upload, print, or change Worker runtime secrets.

## GitHub repository configuration required

Add these repository secrets:

- `CF_API_TOKEN_TELEGRAM_STAGING`
- `CF_ACCOUNT_ID_TELEGRAM_STAGING`
- `CF_API_TOKEN_WHATSAPP_PRODUCTION`
- `CF_ACCOUNT_ID_WHATSAPP_PRODUCTION`

The API tokens should have only the Cloudflare permissions needed to deploy Workers in their respective accounts. Keep the Telegram and WhatsApp credentials separate.

Add these repository variables, initially leave them unset or false:

- `DEPLOY_TELEGRAM_STAGING`
- `DEPLOY_WHATSAPP_PRODUCTION`

Only set a variable to `true` after the matching Cloudflare Git integration has been disabled and the corresponding GitHub secrets have been verified.

Create GitHub Environments:

- `telegram-staging`
- `whatsapp-production`

Configure required reviewers for `whatsapp-production` before enabling its variable. Keep production deployment manual.

## Cloudflare migration gate — must be completed in Dashboard

GitHub Actions cannot turn off a Cloudflare Workers Builds Git integration through repository code. Before enabling either route:

1. Open Cloudflare Dashboard → Workers & Pages → `hamzawe-telegram-gateway-staging` → Settings → Builds.
2. Disable/disconnect its automatic Git deployment so GitHub Actions is the sole deployment controller for that Worker.
3. Repeat only for `hamzawe-whatsapp-gateway`.
4. Do not alter `clinicb`, `hamzawe`, or any other service until its purpose and destination are independently confirmed.
5. Verify the deployed Worker names and the Cloudflare build history after migration.

Do not enable the GitHub deployment variables while the corresponding Cloudflare Git integration is still active; otherwise two controllers may deploy the same Worker.

## Separate systems — intentionally not deployed here

- Apps Script source files are not pushed by these workflows. A reviewed `clasp` sync/deployment remains a separate operation after confirming the exact Script ID and target project.
- The Telegram Hub configuration and secrets remain external.
- Worker runtime secrets remain configured in each Cloudflare Worker. GitHub deployment credentials are not substitutes for runtime secrets.
- This routing does not activate `TELEGRAM_ENABLED` or change any production application setting.

## Verification after enabling

For each deployment, record the GitHub workflow run, source commit SHA, Wrangler config/environment, Cloudflare Worker name, and Cloudflare deployment version. A successful GitHub job proves the Wrangler deployment command succeeded; it does not prove end-to-end booking, Apps Script synchronization, or Hub delivery.
