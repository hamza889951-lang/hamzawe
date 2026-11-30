# HAMZAWE Telegram Hub Gateway — Deployment Contract

This Worker supports two independent Telegram transports during the restoration window:

- Hub primary: Telebot Creator -> Cloudflare /hub -> Apps Script; Apps Script -> Cloudflare /hub_send -> Telebot Creator /hub_send.
- Native fallback: Telegram Bot API webhook -> /telegram/webhook; Apps Script -> /send.

The Native routes and their secrets remain intact as the code-level rollback path. The Adapter's active outbound path is Hub-only; rollback means restoring the pre-Hub Adapter and its TELEGRAM_OUTBOUND_URL / TELEGRAM_OUTBOUND_SECRET properties from the current main baseline. There is deliberately no automatic fallback after an ambiguous Hub timeout. This PR does not register a webhook, deploy a Worker, deploy Apps Script, or edit live Telebot Creator commands.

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

The Apps Script manifest must allowlist the actual Worker origin. Do not infer the hostname from the Worker name.

## 4. TBC live command changes — applied

The live Telebot Creator bot (ID 48877659, @Sdocclinbot) was updated with read-before-write edits to `~` and `*`:

1. Removed `HUB_DIRECT_POC_URL`, all Direct Apps Script forwarding, and signedPayload / HtmlService parsing. The wildcard now forwards accepted updates only to the configured Worker `/hub`.
2. Removed `HUB_DEFAULT_CLINIC`. An unbound chat is not assigned to staging. Only a previously stored configured binding or an explicit valid clinic deep-link can select a clinic.
3. The selected clinic must pass `hub_clinic_cfg` before the binding is saved or any update is forwarded. Missing or unconfigured bindings fail closed with the existing safe not-ready message.
4. The staging Worker URL is an explicit route entry for the literal `staging` slug. It is not a default clinic selection. The `clinic1` entry currently has no usable secrets and is rejected.
5. The private `.env` command was not read with secrets revealed or modified.

TBC verification:
- `~` and `*` both pass TPY syntax validation.
- Runtime diagnostics confirm staging resolves to the expected Worker `/hub` URL, `clinic1` is rejected as unconfigured, and a missing clinic slug is rejected.
- A search across all six commands found no `direct_poc`, `HUB_DEFAULT_CLINIC`, `script.google.com`, or `hub_direct` references.
- `libs.Webhook.getUrlFor("/hub_send")` generated the exact webhook URL. It is retained in TBC Bot data under the admin-only diagnostic key; the URL is intentionally not copied into Git or chat.
- A POST with an invalid signature returned HTTP 200 with TBC's wrapper `{"ok":true,"result":{"ok":false,"error":"bad_signature"}}`, proving the exact `/hub_send` command route and its signature rejection path.
- A valid signed probe passed signature, timestamp, clinic, and chat-binding checks, then returned `send_failed` at Telegram delivery. A separate bot send test recorded Telegram API `401 Unauthorized`. Therefore TBC's outbound Telegram authorization remains unresolved; no token was revealed or replaced.

The live `/hub_send` command continues to validate `clinic`, `timestampMs`, `chatId`, `requestId`, `op`, `text`, optional `replyMarkup`, and `X-Hub-Signature`. Its `from_clinic_secret` must match Worker `TELEGRAM_HUB_SEND_SECRET`.

The generated webhook URL must be configured as Cloudflare `TELEGRAM_HUB_SEND_WEBHOOK_URL` when Worker configuration is next addressed. No Cloudflare secret was changed in this task.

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

The Native routes and secrets remain available until this acceptance suite passes. If an authorized rollback is required, restore the pre-Hub Adapter from the main baseline together with its Native Script Properties, then restore the recorded Native webhook destination. Do not implement automatic fallback after an ambiguous Hub timeout. Do not switch the bot webhook, deploy, merge, or remove Native secrets as part of this code-only PR.
