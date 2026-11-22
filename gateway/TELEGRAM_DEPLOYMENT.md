# HAMZAWE Telegram Gateway — Cloudflare Workers Deployment

Telegram gateway contract, batch T3. This Worker is separate from the WhatsApp Worker: its own entry (`gateway/telegram-worker.mjs`), its own config (`wrangler.telegram.jsonc`), its own secrets. Deploying it does not touch the WhatsApp Worker, the Apps Script code, or any existing secret.

## 1. Request flow

```
Telegram -> Hub (@Sdocclinbot on Telebot Creator; owns the bot token)
         -> POST https://<worker>/hub   (X-Hub-Signature: HMAC-SHA256 hex, raw body)
         -> this Worker: verify, normalize, sign a gateway envelope
         -> Apps Script doPost?channel=telegram   (wired in batch T4)
```

The Worker never talks to Telegram and never holds the bot token. Replies travel the other way (Apps Script -> Hub), also in batch T4.

## 2. Secrets

Three independent random values. Generate each with `openssl rand -hex 32`. Never reuse one value for two purposes and never commit any of them.

| Value | Name where it is set | Set it in |
|---|---|---|
| A. Worker -> Apps Script envelope | `TELEGRAM_GATEWAY_SECRET` | Worker secret **and** Apps Script Script Property |
| B. Hub -> Worker request | `HUB_TO_CLINIC_SECRET` | Worker secret **and** the Hub (`to_clinic_secret` in the `~` command) |
| C. Apps Script -> Hub send request (T4) | `from_clinic_secret` | The Hub (`~` command) **and** Apps Script Script Property `TELEGRAM_HUB_SEND_SECRET` (T4) |

Other Worker secrets:

- `HAMZAWE_WEBHOOK_URL` — the same Apps Script Web App URL ending in `/exec` that the WhatsApp Worker uses.
- `TELEGRAM_EXPECTED_BOT_ID` — the numeric bot id (the Hub bot is `48877659`).
- `TELEGRAM_CLINIC_SLUG` — this clinic's slug in the Hub (for example `clinic1`). A request for any other clinic is refused with 403.

## 3. Deploy the non-staging Telegram Worker

The base configuration deploys the non-staging Telegram Worker:

- Worker name: `hamzawe-telegram-gateway`.
- Deploy command: `npx wrangler deploy -c wrangler.telegram.jsonc`.
- Add the five required values from section 2 as Worker Secrets.

Do not use this command for staging. The default `npx wrangler deploy` selects `wrangler.jsonc`, which is the WhatsApp Worker.

## 4. Deploy the isolated staging Worker

The same config defines a named `staging` environment with:

- Worker name: `hamzawe-telegram-gateway-staging`.
- `TELEGRAM_DRY_RUN = "true"` by default.
- Its own Cloudflare Worker resource and independently provisioned secrets.

Deploy staging explicitly:

```bash
npx wrangler deploy -c wrangler.telegram.jsonc --env staging
```

Provision the five required secrets separately on the staging Worker. Do not copy production secret values. Use staging-only Hub secrets, a staging Apps Script URL, a staging bot identity if available, and `TELEGRAM_CLINIC_SLUG=staging`.

Before deployment, confirm the selected Git branch and commit SHA are the reviewed PR head. A staging deployment must never use the production Worker name or production credentials.

## 5. Cloudflare Git-connected staging project

For the dedicated Cloudflare project `hamzawe-telegram-gateway-staging`, track branch `feat/telegram-channel-integration`, keep the repository root as `/`, and use this deploy command:

```bash
npx wrangler deploy --config wrangler.telegram.jsonc --env staging
```

Do not configure this project to track `main`, and do not use the default `wrangler.jsonc` (that file belongs to the WhatsApp Worker). Keep Preview Builds disabled for this isolated staging deployment; the intended deployment is the named `staging` environment above.

## 6. Verify

Open `https://<worker>/healthz`. Expected body: `{"ok":true,"dryRun":false}`. A `503` means a required secret is missing (the body never says which).

## 7. Staging without Apps Script (dry run)

Before the Apps Script side is wired (batch T4), check the Hub <-> Worker leg alone:

1. Set the Worker variable `TELEGRAM_DRY_RUN` to `true`. `/healthz` now reports `"dryRun":true`.
2. In the Hub `~` command set, for the clinic: `worker_url` = `https://<worker>/hub`, `to_clinic_secret` = value B, `from_clinic_secret` = value C.
3. Send any text to the bot. The Hub forwards it; the Worker verifies and normalizes it and answers `200` without forwarding. The bot stays silent (nothing replies yet) and the Hub records a success marker (`hub_last_ok`).
4. Remove `TELEGRAM_DRY_RUN` only when batch T4 is deployed.

**Do not leave the Hub route configured with dry run off before T4 is deployed.** Until then the Apps Script web app has no Telegram handler, so a forwarded event would be treated as an unparsable WhatsApp payload.

## 8. Failure codes the Worker returns to the Hub

| Status | Error | Meaning |
|---|---|---|
| 401 | `INVALID_HUB_SIGNATURE` | missing, malformed, or wrong signature (secret B mismatch) |
| 401 | `STALE_HUB_REQUEST` | request older or newer than 5 minutes (clock or replay) |
| 403 | `CLINIC_MISMATCH` | the Hub sent another clinic's slug |
| 400 | `UNSUPPORTED_HUB_VERSION`, `INVALID_JSON`, `INVALID_UPDATE`, `INVALID_CHAT`, `INVALID_MESSAGE_ID`, `INVALID_TEXT`, `INVALID_CONTACT`, `INVALID_KIND` | malformed update |
| 413 | `BODY_TOO_LARGE` | body over 64 KB |
| 503 | `GATEWAY_NOT_CONFIGURED` | a required secret is missing |
| 502 | `GATEWAY_FAILURE` | Apps Script did not accept the forwarded envelope |
| 200 | `forwarded: false` | a callback not meant for the clinic, or a dry-run request |

The Hub treats anything other than 200 as a failure and tells the user the service is unreachable.

## 9. Logs

The Worker logs only a failure class (`TELEGRAM_GATEWAY_FAILURE` with a code and status) and a configuration-missing count. It never logs message text, phone numbers, chat ids or secrets.
