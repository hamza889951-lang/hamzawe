# Scheduler Confirmed Appointment Reconciliation

## Contract ID
`SCHEDULER-CONFIRMED-BOOKING-RECONCILIATION-v1`

## Purpose
Clear a patient Conversation that remains `BOOKED` after all of that
patient's confirmed appointments have passed, without waiting for a new
inbound message and without changing historical Availability records.

## Bounded execution
- Runs as a sub-stage of the existing `MaintenanceService.run()` inside the
  existing operational Scheduler. No new trigger is introduced.
- Uses `GoogleSheets.findRowsByColumnValueWindow`, which performs exact
  `CONFIRMED` matching inside Sheets with TextFinder.
- Examines one maximum 500-row Availability window per Scheduler run.
- Transfers at most 20 matching rows into Apps Script per run.
- Performs at most 5 distinct-patient revalidation lookups per run.
- Uses a persisted row cursor
  `CONFIRMED_APPOINTMENT_RECONCILIATION_CURSOR_ROW`; completed windows are
  resumed on subsequent Scheduler runs.
- Stops candidate processing after a 1,500 ms internal budget. A candidate
  that was not safely completed remains the next cursor position.
- For a candidate patient, the repository uses a bounded exact phone lookup
  (maximum 50 matching Availability rows plus a truncation check). If that
  cap is exceeded, it fails closed and does not reset the Conversation.

## Reconciliation rules
- Only `CONFIRMED` rows with a valid date earlier than the clinic-local
  `Asia/Baghdad` date nominate a patient for reconciliation.
- Same-day and future confirmed appointments remain active.
- Any missing or invalid date among the patient's confirmed rows is treated
  as active evidence (fail-safe).
- Under the existing ScriptLock, re-read all matching appointment rows and
  the Conversation. Reset only when no current/future/unknown-date confirmed
  appointment remains and the Conversation is still `BOOKED`.
- Reset state to `MENU_MAIN`, clear `temp_name` and `slot_id`, and verify
  the write.
- Never modify Availability, Calendar, Attendance, B6, or appointment status.

## Operational observability
The Maintenance result exposes scanned candidates, expired candidates,
reset count, active-booking skips, invalid-date skips, non-BOOKED skips,
oversized-history skips, deferred lock attempts, duration, and the next cursor position.

## Deployment boundary
This contract changes Apps Script source only. It does not synchronize or
deploy Apps Script, change triggers, alter Workers/Meta/Telegram, or change
runtime secrets. The owner must verify the correct Apps Script project and
deploy separately.
