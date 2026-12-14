# Telegram Direct Hub to Apps Script POC v1

## Purpose and scope

This is a transport-only proof of concept for removing the clinic-side Telegram Cloudflare Worker from the path between the existing Telebot Creator Hub and the staging Apps Script Web App.

Current path: Telegram -> Telebot Creator Hub -> Cloudflare Telegram Worker -> Apps Script
POC path: Telegram -> Telebot Creator Hub -> Apps Script (?channel=telegram-direct-poc)

The POC endpoint is deliberately isolated. It authenticates and normalizes a Hub update, writes one sanitized diagnostic row, and returns a JSON acknowledgement. It does not call TelegramWebhook, TelegramAdapter, ChannelIdentityService, ProcessedMessagesService, Router, booking services, Sheets booking repositories, Calendar, or outbound messaging. A successful POC request is transport evidence only, not proof that booking works without the Worker.

## Request contract

POST to the staging Apps Script Web App URL with query parameter ?channel=telegram-direct-poc.

The HTTP body is an outer JSON object with signedPayload (the exact serialized Hub v1 payload string) and signature (lowercase HMAC-SHA256 hex). The HMAC covers the exact UTF-8 bytes of signedPayload. The decoded signed payload has the existing Hub v1 shape: hubVersion, timestampMs, clinic, botId, update.

The direct endpoint verifies the signature before parsing the signed payload, enforces a five-minute freshness window, matches the clinic slug and requires the signed botId to equal the expected bot ID from staging Script Properties, and applies the same message/contact/callback normalization rules as the current Worker.

The acknowledgement is JSON with ok=true, accepted=true, poc=true, and a non-sensitive messageType. Invalid requests return ok=false and a machine-readable error. Apps Script ContentService does not provide a normal arbitrary HTTP status-code interface; therefore callers must inspect the JSON body and must not treat HTTP 200 alone as acceptance.

## Staging-only configuration

Configure only the isolated Telegram staging Apps Script project:

- TELEGRAM_DIRECT_POC_ENABLED = true
- TELEGRAM_HUB_INGRESS_SECRET = exact existing Hub to_clinic_secret value for staging (the same value currently used as HUB_TO_CLINIC_SECRET by the staging Worker); do not generate a new secret.
- TELEGRAM_EXPECTED_BOT_ID = existing staging bot ID.
- TELEGRAM_CLINIC_SLUG = staging.

Do not change TELEGRAM_ENABLED. Leave it unset/false. Do not change production Script Properties or Worker secrets. Do not replace TELEGRAM_GATEWAY_SECRET.

## Hub-side route switch

The existing Hub wildcard command must retain its current Worker route as the default. It may select the direct POC route only when the staging clinic configuration explicitly contains direct_poc_url. That URL must be the isolated staging Apps Script /exec?channel=telegram-direct-poc endpoint.

For direct mode, the Hub builds the existing Hub v1 payload, serializes it once to an exact string, signs that exact string with the existing staging to_clinic_secret, POSTs an outer JSON object containing signedPayload and signature, parses the response JSON, and accepts the request only when both ok and accepted are literal true. It leaves the existing Worker route unchanged when direct_poc_url is absent.

Do not activate direct_poc_url until the POC code is deployed to the correct staging Apps Script project and its Script Properties are verified.

## Required live checks

1. Confirm the staging Apps Script /exec URL and Script ID from the staging .clasp.json / Apps Script project. Never infer these from the production project.
2. Push and deploy only to that verified staging project. No production clasp push.
3. Add the staging-only Script Properties above; leave TELEGRAM_ENABLED unchanged.
4. Add direct_poc_url to the staging clinic entry in Hub configuration. Keep the existing worker_url and both existing secrets intact so rollback is one config edit.
5. Send a synthetic text message to the staging bot. Verify the Hub reports acceptance and Apps Script Logs records TELEGRAM_DIRECT_POC_ACCEPTED with messageType=TEXT.
6. Repeat with a synthetic callback and contact event. Verify BUTTON and CONTACT acceptance.
7. Send bad-signature and stale-request tests from a controlled harness. Verify rejection and no PII in Logs.
8. Verify no Availability, Conversations, ChannelBindings, Calendar, or booking-related state changes occur.
9. Confirm a normal request still reaches the Worker when direct_poc_url is removed.

## Redirect and HTTP-client gate

A critical unknown remains until tested from the actual Telebot Creator runtime: whether its HTTP client follows the Google Apps Script Web App redirect and exposes the final JSON body correctly. A browser/manual POST or local unit test does not prove this. If the client does not follow the redirect or cannot read the final JSON response, stop; do not weaken acknowledgement validation or route production traffic through the direct path.

## Exit criteria

The POC passes only when the actual Telebot Creator HTTP client reaches the staging Apps Script endpoint through any redirect; the final JSON acknowledgement is parsed and literal accepted=true is observed; signature, freshness, clinic, bot, message, contact and callback validation behave as expected; Apps Script Logs contains only sanitized metadata; no booking or identity side effects occur; and removing direct_poc_url restores the existing Worker path.

Passing this POC authorizes a separate design decision for a later phase. It does not authorize removal of the Worker, changing the production Hub route, enabling Telegram booking in Apps Script, or changing the WhatsApp path.