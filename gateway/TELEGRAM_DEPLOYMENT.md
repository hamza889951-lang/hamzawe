# HAMZAWE Telegram Gateway — Native Bot API Deployment

The Telegram Worker is an isolated Cloudflare Worker. It owns the Telegram Bot API token and handles both inbound webhook delivery and outbound message delivery. It does not use Telebot Creator.

## 1. Request flow

```
Inbound:
Telegram Bot API
  -> POST /telegram/webhook
  -> verify X-Telegram-Bot-Api-Secret-Token
  -> normalize message/contact/callback_query
  -> HMAC-signed envelope
  -> Apps Script doPost?channel=telegram

Outbound:
Apps Script TelegramAdapter
  -> POST /send (X-Hamzawe-Signature)
  -> Cloudflare Worker
  -> Telegram Bot API sendMessage
```

The Worker is separate from the WhatsApp Worker. Do not change `wrangler.jsonc` or `gateway/cloudflare-worker.mjs` for this deployment.

## 2. Required Worker secrets

Provision these independently on the target Worker and on its `staging` environment. Cloudflare environment secrets are not inherited.

| Secret | Stored in | Also stored in Apps Script | Purpose |
|---|---|---|---|
| `TELEGRAM_BOT_TOKEN` | Cloudflare Worker only | No | BotFather token used for Telegram API |
| `TELEGRAM_WEBHOOK_SECRET` | Cloudflare Worker and Telegram webhook registration | No | Validates Telegram inbound requests |
| `TELEGRAM_GATEWAY_SECRET` | Cloudflare Worker | Script Properties | Signs inbound event envelope |
| `TELEGRAM_OUTBOUND_SECRET` | Cloudflare Worker | Script Properties | Authenticates Apps Script outbound requests |
| `HAMZAWE_WEBHOOK_URL` | Cloudflare Worker | No | Clinic Apps Script Web App `/exec` URL |
| `TELEGRAM_EXPECTED_BOT_ID` | Cloudflare Worker | Script Properties | Must equal the numeric id prefix in the Bot API token |

Never commit token or secret values. Do not put them in `vars`, Wrangler config, GitHub Actions logs, or source files.

## 3. Staging Worker

- Worker name: `hamzawe-telegram-gateway-staging`
- Config: `wrangler.telegram.jsonc`
- Deploy only the named staging environment:

```bash
npx wrangler deploy --config wrangler.telegram.jsonc --env staging
```

Set the six required secrets on the staging Worker before deployment. The staging Worker must point to the Clinic B Apps Script Web App URL, not production.

Expected Worker URL (verify the actual hostname in Cloudflare before configuring Apps Script or Telegram):

```
https://hamzawe-telegram-gateway-staging.<account-subdomain>.workers.dev
```

Apps Script Script Properties for Clinic B:

- `TELEGRAM_ENABLED=true`
- `TELEGRAM_GATEWAY_SECRET` — same value as the staging Worker secret
- `TELEGRAM_OUTBOUND_SECRET` — same value as the staging Worker secret
- `TELEGRAM_OUTBOUND_URL` — `https://<staging-worker-host>/send`
- `TELEGRAM_EXPECTED_BOT_ID=8962342427`

The Apps Script manifest must allowlist the exact staging Worker origin for `UrlFetchApp`. Confirm that the configured origin matches the deployed Worker hostname before syncing the manifest.

## 4. Register the Telegram webhook

Only after the Worker is deployed, all secrets are provisioned, and `/healthz` returns 200, register the webhook using Bot API `setWebhook`.

- URL: `https://<staging-worker-host>/telegram/webhook`
- `secret_token`: the same value as `TELEGRAM_WEBHOOK_SECRET`
- Allowed updates: `message`, `callback_query`
- Keep `drop_pending_updates=false` during initial cutover unless an explicit queue-drain decision is made.

Telegram supports a single active webhook URL per bot. Registering this URL replaces the previous webhook destination. Record the previous destination and a rollback procedure before cutover.

## 5. Health and smoke tests

`GET /healthz` must return HTTP 200 with `ok=true`. The response exposes only configuration status, never secret values.

Before enabling live traffic, verify:

1. A valid Bot API token is configured and its numeric prefix equals `TELEGRAM_EXPECTED_BOT_ID`.
2. The webhook secret matches the value registered through `setWebhook`.
3. A private `message` update is forwarded to Clinic B Apps Script.
4. A patient inline-keyboard `callback_query` is normalized and forwarded.
5. A shared contact preserves `phone_number` and sender ownership metadata.
6. Apps Script replies return through `/send` and arrive from the same bot.
7. Duplicate `update_id` values are stopped by the existing `ProcessedMessagesService`.
8. WhatsApp behavior is unchanged.

## 6. Redirect handling

Apps Script `ContentService` may return a redirect to `script.googleusercontent.com`. The Worker deliberately uses `redirect: "manual"`, validates that redirect host, then performs a GET to the one-time content URL. It does not re-POST the update after the redirect.

The Worker accepts only the known Apps Script acknowledgements `OK`, `IGNORED`, or `ERROR_LOGGED`; an arbitrary HTTP 200 or HTML response is not treated as successful forwarding.

## 7. Rollback

Before cutover, record the prior webhook destination and ensure the previous integration can be restored. If the native Worker fails:

1. Restore the previous webhook destination using the bot's authorized owner account.
2. Restore the prior integration's required configuration without deleting its secrets first.
3. Confirm one inbound message and one outbound reply.
4. Preserve all bookings already committed by HAMZAWE; do not replay updates blindly.

Do not remove legacy credentials or integration files until Clinic B has passed the complete live acceptance suite and rollback is no longer required.
