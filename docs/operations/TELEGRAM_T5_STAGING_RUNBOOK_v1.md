# Telegram Native Bot API — Clinic B Staging Runbook

This runbook replaces the former Telebot Creator staging procedure. It applies only to Clinic B and the isolated Telegram Worker. WhatsApp deployment and secrets remain untouched.

## 1. Preconditions

- Branch under review: `feat/telegram-native-bot-api`.
- Clinic B Apps Script ID: `1b3b3rkf-tU06svp2uga4Fd7IcpRXEqpXoDvyqjt2iZXKRli9uABWUk7d`.
- Bot username: `@Sdocclinbot`.
- Expected Telegram Bot ID: `8962342427`.
- Worker name: `hamzawe-telegram-gateway-staging`.
- Confirm the deployed Worker hostname from Cloudflare; do not infer it from the Worker name.

## 2. Secrets

Provision independent staging values. Never paste credentials into GitHub, source code, or logs.

Cloudflare staging Worker secrets:

- `TELEGRAM_BOT_TOKEN` — complete BotFather token; must have numeric prefix `8962342427:`.
- `TELEGRAM_WEBHOOK_SECRET` — 1–256 characters from `A-Z a-z 0-9 _ -`.
- `TELEGRAM_GATEWAY_SECRET` — random HMAC secret shared with Clinic B Script Properties.
- `TELEGRAM_OUTBOUND_SECRET` — separate random HMAC secret shared with Clinic B Script Properties.
- `HAMZAWE_WEBHOOK_URL` — Clinic B Apps Script Web App `/exec` URL.
- `TELEGRAM_EXPECTED_BOT_ID` — `8962342427`.

Clinic B Script Properties:

- `TELEGRAM_ENABLED=true` only when the complete path is ready.
- `TELEGRAM_GATEWAY_SECRET` — same value as Worker.
- `TELEGRAM_OUTBOUND_SECRET` — same value as Worker.
- `TELEGRAM_OUTBOUND_URL=https://<actual-staging-worker-host>/send`.
- `TELEGRAM_EXPECTED_BOT_ID=8962342427`.

The Apps Script manifest allowlist must contain the exact Worker origin. Confirm the hostname matches Cloudflare before clasp sync.

## 3. Deploy

From the reviewed branch and commit:

```bash
npx wrangler deploy --config wrangler.telegram.jsonc --env staging
```

This command must use `wrangler.telegram.jsonc`; the default `wrangler.jsonc` belongs to WhatsApp.

Verify:

```
GET https://<actual-staging-worker-host>/healthz
```

Expected: HTTP 200 and `ok=true`. The response must not reveal any secret values.

## 4. Register Webhook

Only after Worker configuration, Apps Script deployment, and outbound configuration are verified, call Telegram Bot API `setWebhook` with:

- `url=https://<actual-staging-worker-host>/telegram/webhook`
- `secret_token=<TELEGRAM_WEBHOOK_SECRET>`
- `allowed_updates=["message","callback_query"]`
- `drop_pending_updates=false`

Telegram has one active webhook destination per bot. Record the previous destination before cutover and prepare a tested rollback before calling `setWebhook`.

## 5. Acceptance Tests

Run in this order:

1. `getWebhookInfo` confirms the webhook URL and no persistent delivery error.
2. Send `/start`; confirm Apps Script receives a normalized update.
3. Send ordinary text; confirm Router handles it.
4. Share the user's own contact; confirm binding is accepted.
5. Share another user's contact; confirm ownership validation rejects it.
6. Display patient options; confirm inline buttons render.
7. Press one button; confirm callback query is handled and callback spinner is acknowledged.
8. Complete one real Clinic B booking; confirm exactly one booking and one Calendar event.
9. Replay the same `update_id`; confirm `ProcessedMessagesService` prevents a second execution.
10. Press a confirmation button repeatedly; confirm no second booking.
11. Trigger an outbound reply; confirm it is delivered by the same Telegram bot through Worker `/send`.
12. Verify logs contain no message text, phone numbers, chat ids, or tokens.
13. Run a WhatsApp smoke test and compare behavior with the pre-change baseline.

Unit and simulated integration tests are not a substitute for these live Clinic B tests.

## 6. Rollback

Before webhook cutover, record the prior Telegram webhook destination and preserve legacy Telebot Creator settings. If the native path fails:

1. Restore the previous webhook URL using the bot owner account.
2. Restore the previous integration's required settings.
3. Confirm one inbound message and one reply.
4. Do not replay updates blindly or alter completed bookings.

Do not delete old credentials or files until native ingress, outbound, callback buttons, booking, idempotency, and WhatsApp regression have all passed on Clinic B.
