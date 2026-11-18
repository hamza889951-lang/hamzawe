# HAMZAWE Telegram Gateway — T5 Staging Runbook v1

Batch T5 of the Telegram gateway contract has two halves.

- **Local half (done, automated):** `tests/HardeningTelegramT5Engine.test.js` drives the *real* booking engine through both channels over an in-memory Sheets/Calendar and proves parity, competition, expiry, duplicates, cross-channel continuity, failures and privacy.
- **Live half (this document):** what only a real environment can prove — real Apps Script executions, real parallelism, the real Hub, real Telegram delivery.

Do not treat green local tests as production readiness. T6 (go-live) requires this runbook to be executed on staging with the evidence table at the end filled in.

## 1. Isolation rules

- Staging uses its **own** Apps Script project, **own** Google Sheet, **own** Calendar and **own** Cloudflare Worker. Never point staging at the production Sheet or Calendar.
- The WhatsApp side of staging may use the Meta test number or be left unconfigured; production WhatsApp is never touched.
- Telegram staging uses the shared Hub bot with a dedicated clinic slug `staging` (add a second entry to `HUB_CLINICS` in the Hub `~` command). Production later uses `clinic1` with the same bot.

## 2. Staging set-up

1. Pin the exact reviewed PR head SHA. Prepare a separate staging working directory from that SHA and verify its `.clasp.json` points to the new staging Script ID (never reuse the production `.clasp.json`). Push only from that staging directory to the staging Apps Script project (`clasp push`). Do not merge or deploy the PR to production as part of this step.
2. Staging Sheet: create an isolated schema-only copy of the clinic Sheet (tabs, headers, formulas and required settings only); do not copy real patient, appointment, phone or conversation rows. Seed it only with synthetic test data. Add a sheet named exactly `ChannelBindings` with the header row
   `bindingId | phone | channel | external_id | status | bound_at | revoked_at`
   (all cells formatted as plain text). Seed Availability with at least 6 FREE slots for tomorrow.
3. Apps Script Script Properties (staging project only):
   `TELEGRAM_GATEWAY_SECRET`, `TELEGRAM_EXPECTED_BOT_ID`, `TELEGRAM_CLINIC_SLUG` (= `staging`), `TELEGRAM_HUB_URL` (the `/hub_send` URL of the Hub), `TELEGRAM_HUB_SEND_SECRET`.
   Leave `TELEGRAM_ENABLED` **unset** for now.
4. Deploy the Apps Script project as a Web App and note its `/exec` URL.
5. Deploy only the named Wrangler staging environment from `gateway/TELEGRAM_DEPLOYMENT.md`: `npx wrangler deploy -c wrangler.telegram.jsonc --env staging`. Confirm the resulting Worker is named `hamzawe-telegram-gateway-staging`, with independently provisioned secrets, `TELEGRAM_CLINIC_SLUG=staging`, `HAMZAWE_WEBHOOK_URL` = the staging `/exec` URL and `TELEGRAM_DRY_RUN=true`. Never use the base Wrangler config or deploy command for this staging step.
6. Hub `~` command: add `"staging": { worker_url: "https://<staging-worker>/hub", to_clinic_secret: <B>, from_clinic_secret: <C> }`.

## 3. Activation order

1. Dry run: send a text to the bot with deep link `t.me/Sdocclinbot?start=staging`. Expected: bot silent, Hub `hub_last_ok` updated, Worker `/healthz` shows `"dryRun":true`.
2. While the Worker is still in dry-run, set `TELEGRAM_ENABLED=true` in the isolated staging Script Properties. Verify the staging Apps Script deployment and Sheet/Calendar IDs once more.
3. Only then remove `TELEGRAM_DRY_RUN` from the staging Worker. Send `/start`. Expected: the contact prompt with a share button. This order prevents a live Worker from forwarding into an Apps Script deployment whose Telegram path is still disabled.

If anything is unclear, set `TELEGRAM_ENABLED=false` first and investigate; that stops every Telegram code path instantly.

## 4. Test matrix

You need two Telegram accounts (A and B) on two devices, and one WhatsApp test number if WhatsApp is configured. For every test record the result in section 6.

### Functional

| ID | Steps | Expected |
|---|---|---|
| F1 | Account A: `/start`, share own contact, press the booking button, send a 3-word Arabic name, press confirm. | Contact prompt, welcome + booking button, name prompt, offer with confirm/change buttons, confirmation. Availability row `CONFIRMED` with A's phone and name; Conversations row `BOOKED`; exactly one ACTIVE ChannelBindings row; one Calendar event. No `TELEGRAM_*` failure rows in Logs. |
| F2 | After F1, press change, then confirm the new slot. Then cancel. | Old slot freed and its Calendar event removed; new booking confirmed; after cancel the slot is FREE and the event deleted. (These lifecycle paths are not covered by the local suite.) |
| F3 | With A booked, run the reminder job from the Apps Script editor. | Reminder arrives in Telegram with change/cancel buttons; pressing cancel cancels. |
| F4 | Type `1`, `2`, `3` instead of pressing buttons. | Same behavior as the buttons. |

### Identity and privacy

| ID | Steps | Expected |
|---|---|---|
| I1 | Account B sends a contact card of a third person (attach contact), and then A's contact card. | Rejection message each time; no ChannelBindings row; no conversation; nothing reaches the engine. |
| I2 | Account B shares the phone already bound to A. | Binding moves to B (A's row `REVOKED`). A's next message asks to share the number again. Booking visible to B, not lost. |
| I3 | Compare `ChannelBindings.phone` with the phone stored in Availability for the same person booked via WhatsApp. | Identical digits (13 digits, no `+`). |
| I4 | Share the doctor's own number from a Telegram account and send messages. | Treated as a patient; the doctor menu never appears. |
| I5 | Search the staging Logs sheet and the Worker logs for message text, names, phone numbers and the Hub URL token. | None found. |

### Concurrency (real parallel executions)

| ID | Steps | Expected |
|---|---|---|
| C1 | A and B each reach the name prompt, then both send their name within about one second (count down aloud). Repeat 5 times with fresh slots. | Each gets a different slot every time; no slot ever holds two phones; both can confirm. |
| C2 | Same as C1 with A on Telegram and B on WhatsApp. | Same result. |
| C3 | A has a pending offer; A taps confirm three times fast. | One booking, one Calendar event, one answer per tap at most. |
| C4 | A and B tap confirm at the same moment for their two different offers. | Both confirmed, distinct events. |

### Duplicates and replay

| ID | Steps | Expected |
|---|---|---|
| D1 | Send the same signed Worker request twice (resend from the Cloudflare dashboard request log if available). | Second one is ignored (`DUPLICATE` claim), no second reply. |
| D2 | Kill the Hub for a few seconds mid-conversation, then retry. | No duplicate message when it returns; state resumes where it was. |

### Failures (every failure must leave a trace and never double-book)

| ID | Fault | Expected |
|---|---|---|
| X1 | Hub unreachable (rename the `/hub_send` command or break `TELEGRAM_HUB_SEND_SECRET`). | Booking state still advances; Logs show `TELEGRAM_SEND_FAILED`; a reminder falls back to WhatsApp (if WhatsApp is configured). |
| X2 | Worker disabled. | The Hub tells the user the service is unreachable; no state change. |
| X3 | Wrong `TELEGRAM_GATEWAY_SECRET` in Apps Script. | Apps Script answers `IGNORED`; Logs show `TELEGRAM_PARSE_FAILED` with **no body**; the user gets no reply. Record this as a *known silent case* and confirm the log row is the only trace. |
| X4 | Rename the `ChannelBindings` sheet. | No reply, Logs show `TELEGRAM_IDENTITY_FAILED`, the sheet is **not** recreated. Rename back; service resumes. |
| X5 | `TELEGRAM_ENABLED` set to anything but `true`. | Telegram messages are ignored with a `TELEGRAM_CHANNEL_DISABLED` row; WhatsApp unaffected. |

### Regression (WhatsApp must not change)

| ID | Steps | Expected |
|---|---|---|
| R1 | Complete a booking from the WhatsApp test number. | Works exactly as before; `last_inbound_at_ms` updates; no Telegram rows in Logs. |
| R2 | Doctor control menu from the doctor's WhatsApp number. | Unchanged. |
| R3 | CI is green on the staging branch (including the new Telegram suites and `M4F-48`). | Pass. |

### Abuse

| ID | Steps | Expected |
|---|---|---|
| S1 | From an unbound account send 30 messages in one minute. | After the Hub limit the bot stops forwarding and warns once per window; Apps Script receives no more than the limit. |

## 5. Known pre-existing engine behaviors to observe (not caused by Telegram)

Found by the local suite on the *existing* engine; they behave identically on WhatsApp. Observe them on staging and decide separately whether to change them (a change would touch the protected booking engine and needs its own contract).

1. **ADR-006 partial failure:** if the Calendar event cannot be created at confirmation, the slot is already `CONFIRMED` without an event id; the patient is told to retry, and a retry cannot heal it.
2. **Expired reservation:** after the 5-minute reservation timeout the slot is released but the conversation stays in `WAITING_CONFIRMATION`. Replying `1` gets "تعذّر تأكيد الحجز حاليًا"; replying `2` gets "لا يوجد لديك حجز غير مؤكَّد حاليًا لتغييره"; nothing resets the conversation (only a stale `BOOKED` is reconciled). To check: reserve, wait 6 minutes with the cleanup job running, then reply.

## 6. Evidence table (fill in during the run)

| ID | Date | Result (pass/fail) | Evidence (Logs rows, screenshots, Sheet snapshot) | Notes |
|---|---|---|---|---|
| F1 | | | | |
| F2 | | | | |
| F3 | | | | |
| F4 | | | | |
| I1 | | | | |
| I2 | | | | |
| I3 | | | | |
| I4 | | | | |
| I5 | | | | |
| C1 | | | | |
| C2 | | | | |
| C3 | | | | |
| C4 | | | | |
| D1 | | | | |
| D2 | | | | |
| X1 | | | | |
| X2 | | | | |
| X3 | | | | |
| X4 | | | | |
| X5 | | | | |
| R1 | | | | |
| R2 | | | | |
| R3 | | | | |
| S1 | | | | |

## 7. Exit criteria for T6 (go-live decision)

All of the following:

1. Every F, I, C, D and R row passes.
2. Every X row leaves exactly the trace described, never a duplicate booking and never a changed WhatsApp behavior.
3. No P0 or P1 risk from the contract's risk matrix is open.
4. Section 5 items are either accepted by the owner as-is or tracked in a separate contract.
5. This table is complete and reviewed.

## 8. Rollback

`TELEGRAM_ENABLED=false` (instant, Apps Script) and/or clear the clinic's `worker_url` in the Hub `~` command. WhatsApp is independent of both. No data migration is needed; the `ChannelBindings` sheet can stay.
