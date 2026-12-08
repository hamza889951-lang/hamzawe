# HAMZAWE UX Contract — Reschedule / Telegram Parity

**Status:** FROZEN FOR IMPLEMENTATION  
**Baseline:** `17fd20a7aeb1b5208166401bf19e202cd55cb615`  
**Branch:** `fix/reschedule-telegram-ux-parity`

## 1. Purpose

Make Telegram's patient rescheduling interaction functionally equivalent to the established WhatsApp flow, close the missing-button / invalid-input dead ends, display clinic-local weekday dates, and make the seven-day search a rolling window. Preserve the existing appointment lifecycle and the shared application services.

## 2. Verified baseline findings

- `PatientRescheduleService` uses page size 6 for WhatsApp and 1 for Telegram. The date-list and candidate-list pagination both depend on those values.
- Telegram menu construction truncates the menu to the first three entries, hiding custom date and cancel.
- Telegram candidate/date selection omits visible Back/Cancel buttons and relies on typed words.
- The custom-date prompt has no delivery options, so it does not render navigation buttons.
- `_invalidReply` only restores menu options in `RESCHEDULE_MENU`; other phases return text without recovery/navigation options.
- TelegramAdapter limits a keyboard to three inline buttons even though the checked-in Worker validator accepts up to ten rows.
- TelegramAdapter appends the one-tap note to every keyboard message.
- `DateUtils.clinicWeekRange` is Monday-based; it does not implement a rolling seven-day range.
- The existing Telegram Worker source already accepts `HAMZAWE_RECOVER_BOOKING` in its exact callback allowlist and applies that allowlist to both native and Hub callback normalization. The shared patient intent map maps it to `PATIENT_RECOVER_BOOKING`; Router dispatches that canonical command to `PatientBookingRecoveryService`.
- The Telebot Creator Hub command search confirms its callback relay is bounded to the `/hz ` namespace and 64-character callback data. It does not itself execute recovery business logic.
- The current repository therefore already contains the recovery identifier in the Worker source. The previous rejection may have involved a deployed Worker version that lagged behind source; live deployed code cannot be inferred from GitHub source and will not be changed or deployed by this task.

## 3. Frozen behavior

### 3.1 WhatsApp remains the reference

Preserve WhatsApp's existing search options, order, list-based presentation, six-slot candidate page size, and appointment semantics. The only visible menu-label clarification is changing the existing `RESCHEDULE_THIS_WEEK` label from “هذا الأسبوع” to “الأيام السبعة القادمة”, because its date range will now be rolling rather than calendar-week based. Keep the existing callback/intent ID for backward compatibility.

### 3.2 Telegram parity

- Render the complete existing search menu, including custom date and cancel.
- Use the same application options, ordering, and state transitions as WhatsApp.
- Use six candidate appointments per page, matching WhatsApp.
- Render all distinct available dates found within the rolling seven-day window in one date-selection list (at most seven dates), with explicit Back and Cancel buttons.
- Render explicit Back and Cancel buttons in candidate selection and confirmation.
- Keep Telegram presentation in its adapter; do not fork booking/rescheduling business rules by channel.
- Raise the adapter's local inline-button cap to ten, matching the existing Worker validator's ten-row limit. Keep the Worker callback allowlist exact and fail-closed.

### 3.3 Rolling seven days

The existing `RESCHEDULE_THIS_WEEK` intent becomes the rolling-seven-day search:
- Start date: clinic-local today in `Asia/Baghdad`.
- End boundary: clinic-local today plus seven calendar days, exclusive.
- The search therefore covers today and the following six calendar dates.
- Derive date boundaries as calendar dates, not by adding 7 × 24 hours to an instant.
- Preserve the existing `RESCHEDULE_NEXT_WEEK` calendar-week behavior and `RESCHEDULE_NEAREST` behavior.

Only dates with bookable candidates are shown. A date with no eligible appointment is not presented as available.

### 3.4 Weekday/date display

For rescheduling date choices and appointment candidates, show Arabic weekday plus `DD-MM-YYYY`, e.g. `الأربعاء 09-12-2026`.

- Add a dedicated DateUtils display helper; do not change the canonical `YYYY-MM-DD` representation or existing general `formatDateDisplay` contract.
- Keep custom-date input exactly `YYYY-MM-DD`.
- Keep persisted date values, callback IDs, slot IDs, sort keys, and repository values unchanged.
- WhatsApp list rows use the weekday/date as the title and bus information as the description to respect Meta's 24-character title limit.
- Telegram inline button text may combine weekday/date and bus label within the existing adapter text limit.

### 3.5 Custom date, navigation, and invalid input

- Selecting “تاريخ مخصص” enters a distinct date-entry step with a concise prompt and visible Back/Cancel buttons.
- Back returns to the rescheduling search menu without changing the original appointment.
- Cancel exits only the rescheduling operation and preserves the original appointment.
- Invalid input in menu/date/slot/confirmation phases returns safe phase-appropriate options and the shared `HAMZAWE_RECOVER_BOOKING` action.
- Recovery is not offered from `RESCHEDULE_PROCESSING`; the existing resume path remains authoritative.
- Recovery always maps to `PATIENT_RECOVER_BOOKING` and uses `PatientBookingRecoveryService`; no new recovery flow or channel-specific service is introduced.

### 3.6 One-tap note

Remove the “يرجى الضغط على الزر مرة واحدة فقط” suffix only from rescheduling and patient-recovery button messages. Preserve the current default note on unrelated Telegram keyboard flows. Implement this as an explicit delivery/send policy flag, not by removing the note globally. Do not alter idempotency or duplicate-event handling.

## 4. Recovery transport contract

The required path remains:

`Telegram callback / WhatsApp interactive button`  
→ shared patient button ID `HAMZAWE_RECOVER_BOOKING`  
→ `PatientInteractiveIntentMap`  
→ canonical `PATIENT_RECOVER_BOOKING`  
→ existing Router  
→ `PatientBookingRecoveryService`

Telegram transport additionally traverses the existing Hub/Worker ingress. The Worker must continue to accept only the fixed patient callback catalog and bounded reschedule token patterns. Do not broaden callback acceptance or add patient identity to callback payloads. The authenticated inbound context remains the sole identity source.

The checked-in Worker already contains the required recovery ID. Add/retain regression tests for native Worker ingress, Hub ingress, outbound keyboard validation, and rejection of unknown/doctor callback IDs. Do not change Worker code unless the implementation audit finds a concrete missing path in the current source.

## 5. Safety and architecture boundaries

- Do not change confirmation, cancellation, rescheduling, reservation, or Calendar semantics.
- Do not alter `PatientBookingRecoveryService` safety behavior or ADR-017.
- Preserve confirmed appointments, foreign-patient slots, Calendar-linked/ambiguous holds, idempotency, and existing processing recovery.
- Do not delete Conversations or B6/M4-F artifacts.
- Do not modify B6.
- Do not create a new Router, Booking Engine, StateMachine, lifecycle, storage layer, or channel-specific business logic.
- Do not change production settings, secrets, Sheets, deployments, clasp sync, or Worker deployment.

## 6. Expected code/test scope

Expected application/transport files:
- `Application/PatientRescheduleService.js`
- `Utils/DateUtils.js`
- `Infrastructure/TelegramAdapter.js`
- `Application/MessagingPolicyService.js`
- Existing recovery-button producers in `Application/BookingService.js` and `Changeservice.js`, only to opt those recovery messages out of the one-tap suffix.
- Existing Telegram Worker test coverage; Worker source should remain unchanged unless a concrete gap is found.

Expected tests:
- PatientRescheduleService: rolling range, seven date options, weekday labels, custom-date Back/Cancel, phase-specific invalid-input recovery, unchanged source appointment on cancel.
- Telegram adapter: complete menu/date/slot/navigation/recovery buttons up to ten rows; callback IDs remain bounded and valid.
- Messaging policy: suppression flag affects only explicitly opted-in flows; default keyboard note remains.
- Worker: recovery callback accepted on native and Hub ingress; outbound callback passes; unknown and doctor callbacks remain rejected.
- Existing WhatsApp interactive list and end-to-end WhatsApp/Telegram parity regressions.

## 7. Acceptance gates

1. WhatsApp flow remains structurally unchanged, with only the accurate rolling-window label and requested weekday/date presentation/navigation additions.
2. Telegram exposes all functional options and matches WhatsApp's shared flow.
3. All seven clinic-local dates are in range; only dates with bookable appointments are shown.
4. Date display matches Arabic weekday and `DD-MM-YYYY`; custom-date input remains `YYYY-MM-DD`.
5. Recovery works through both channels' shared Router/service path; Telegram Worker/Hub validation remains bounded.
6. Invalid input cannot strand the patient without safe navigation/recovery.
7. The one-tap note remains on unrelated Telegram flows.
8. Targeted tests and full hardening CI pass.
9. No deployment, synchronization, live Sheets mutation, or secret/configuration change is performed.

## 8. Evidence labels

Implementation report must classify claims as `VERIFIED`, `INFERRED`, `ASSUMPTION`, `UNKNOWN`, or `UNTESTED RISK`. GitHub source and CI do not prove that a Worker deployment or Clinic B runtime has been updated.
