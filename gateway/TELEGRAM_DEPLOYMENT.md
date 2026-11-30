# HAMZAWE Telegram Hub Gateway — Deployment Contract

This Worker supports two independent Telegram transports during the restoration window:

- Hub primary: Telebot Creator -> Cloudflare /hub -> Apps Script; Apps Script -> Cloudflare /hub_send -> Telebot Creator /hub_send.
- Native fallback: Telegram Bot API webhook -> /telegram/webhook; Apps Script -> /send.

The Native routes and their secrets remain intact for rollback. Apps Script keeps an explicit TELEGRAM_TRANSPORT_MODE=native switch; the default is Hub. There is no automatic fallback after an ambiguous Hub timeout. This PR does not register a webhook, deploy a Worker, deploy Apps Script, or edit live Telebot Creator commands.

## 1. Route contracts

### Inbound: POST /hub

Telebot Creator sends the raw JSON body and X-Hub-Signature. The Worker:

1. Verifies HMAC-SHA256 over the exact raw request bytes using HUB_TO_CLINIC_SECRET.
2. Enforces a five-minute timestamp window.
3. Requires clinic === TELEGRAM_CLINIC_SLUG; there is no Worker-side default clinic.
4. Normalizes message/contact/callback updates into the existing Apps Script gateway envelope.
5. Signs event with TELEGRAM_GATEWAY_SECRET and forwards it to HAMZAWE_WEBHOOK_URL?channel=telegram.

Apps Script remains the authority for ProcessedMessagesService deduplication and identity resolution. The Worker does not create a second booking or identity path.

### Outbound: POST /hub_send

Apps Script signs the exact JSON body with TELEGRAM_HUB_SEND_SECRET and sends it to the Worker URL. The body contains clinic, timestampMs, requestId, op=sendMessage, chatId, text, and optional replyMarkup.

The Worker verifies HMAC, timestamp, clinic slug, request ID, chat ID, text, and markup, then relays the same raw body and signature to the Telebot Creator webhook URL. TBC validates the same key against the clinic from_clinic_secret, verifies that the chat is bound to the clinic, and applies its existing request ring. The Worker never owns or calls the Telegram Bot API on this route.

## 2. Worker secrets

Set these independently on production and on the staging environment. Cloudflare environment secrets are not inherited.

| Secret | Purpose |
|---|---|
| Existing six Native secrets | Preserve the existing Native fallback unchanged |
| HUB_TO_CLINIC_SECRET | Must match the clinic's TBC to_clinic_secret |
| TELEGRAM_CLINIC_SLUG | Exact clinic slug for this one-clinic Worker deployment |
| TELEGRAM_HUB_SEND_WEBHOOK_URL | Exact URL returned by libs.Webhook.getUrlFor("/hub_send") in TBC |
| TELEGRAM_HUB_SEND_SECRET | Shared by Apps Script, Worker, and TBC from_clinic_secret |

The two HMAC directions should use distinct secrets. Never commit secret values or put them in Wrangler vars.

## 3. Clinic B staging

Clinic B Apps Script ID: 1b3b3rkf-tU06svp2uga4Fd7IcpRXEqpXoDvyqjt2iZXKRli9uABWUk7d.

Worker name: hamzawe-telegram-gateway-staging.

Required Worker configuration:

- Existing Native secrets (kept for fallback).
- HUB_TO_CLINIC_SECRET.
- TELEGRAM_CLINIC_SLUG.
- TELEGRAM_HUB_SEND_WEBHOOK_URL.
- TELEGRAM_HUB_SEND_SECRET.

Apps Script Script Properties:

- TELEGRAM_ENABLED=true only after the complete Hub path is accepted.
- TELEGRAM_GATEWAY_SECRET — same as Worker.
- TELEGRAM_EXPECTED_BOT_ID=8962342427.
- TELEGRAM_HUB_SEND_URL=https://<actual-staging-worker-host>/hub_send.
- TELEGRAM_HUB_SEND_SECRET — same key as Worker and TBC from_clinic_secret.
- TELEGRAM_CLINIC_SLUG — exact same slug.
- TELEGRAM_TRANSPORT_MODE — unset or hub for Hub primary; set to native only for a deliberate rollback.
- TELEGRAM_OUTBOUND_URL and TELEGRAM_OUTBOUND_SECRET — preserve the existing Native /send endpoint and secret for rollback.

The Apps Script manifest must allowlist the actual Worker origin. Do not infer the hostname from the Worker name.

## 4. TBC live command changes still required

The live bot was inspected but not modified. Its current * command still contains Direct POC routing and a default staging fallback. Those behaviors must be removed before enabling Hub traffic.

Required changes to the live * command, using a read-before-write diff:

1. Remove the direct_poc_url branch and all signedPayload / HtmlService parsing. Every accepted inbound event must POST to the configured clinic worker_url (the Cloudflare /hub URL).
2. Remove HUB_DEFAULT_CLINIC and the expression that assigns an unbound chat to that slug.
3. Resolve only a previously stored valid c2c:<chatId> binding or a valid explicit clinic deep-link argument. If neither exists, stop before forwarding and show the existing safe not-ready message.
4. Do not write a clinic binding merely because a default was selected.
5. Ensure each clinic's worker_url points to its own clinic-isolated Worker /hub deployment.

The live /hub_send command already expects clinic, timestampMs, chatId, requestId, op, text, optional replyMarkup, and X-Hub-Signature. Its from_clinic_secret must match TELEGRAM_HUB_SEND_SECRET.

A helper command /tmp_hub_url calls libs.Webhook.getUrlFor("/hub_send"). Its execution was attempted for the configured admin user, but TBC's Telegram API returned 401 Unauthorized while sending the result. Therefore the exact generated URL remains UNKNOWN and must be retrieved after the bot's TBC send authorization is healthy. No live command or setting was saved by this implementation.

## 5. Timestamp, replay, and delivery guarantees

- Hub ingress and outbound requests are accepted only within ±300,000 ms.
- Inbound event deduplication remains in Apps Script ProcessedMessagesService, keyed by the normalized Telegram message ID.
- Outbound request deduplication remains in TBC's existing per-bot ring, keyed by clinic:requestId, currently capped at 300 entries.
- This is not Exactly-Once. If Telegram accepts an outbound message but TBC fails to persist the request ID, a retry may send it again. The Apps Script adapter retries only with the identical request ID/body. The ring is bounded and its persistence error is currently swallowed by the live TBC command.
- Inbound retries can reach Apps Script more than once; ProcessedMessagesService prevents repeated engine execution, subject to its existing storage/concurrency guarantees.

## 6. Staging acceptance and rollback

Before any cutover:

1. Provision the staging secrets and verify GET /healthz reports Hub and Hub-send configured without exposing values.
2. Confirm the TBC clinic's to_clinic_secret, from_clinic_secret, slug, and Worker URL match.
3. Apply the TBC command changes only with separate explicit authorization; test unbound chat rejection and explicit clinic binding.
4. Test text, contact, fixed callbacks, dynamic reschedule callbacks, and opaque callback IDs.
5. Test Hub send, duplicate request ID, blocked bot, timeout, and malformed upstream response.
6. Complete Clinic B booking and repeated-button tests; verify one booking and one calendar event.
7. Run WhatsApp regression.

The Native routes remain available until this acceptance suite passes. For outbound-only rollback, set TELEGRAM_TRANSPORT_MODE=native and retain the Native properties; for inbound rollback, restore the previously recorded Native Telegram webhook destination. Never auto-fallback after an ambiguous Hub timeout. Do not switch the bot webhook, deploy, merge, or remove Native secrets as part of this code-only PR.
