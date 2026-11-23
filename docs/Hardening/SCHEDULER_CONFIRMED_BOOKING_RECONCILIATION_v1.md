# Scheduler Confirmed Appointment Reconciliation

## Contract ID
`SCHEDULER-CONFIRMED-BOOKING-RECONCILIATION-v1`

## Purpose
Automatically clear a stale patient Conversation that remains `BOOKED`
after its appointment has ended, including the important case where the old
Availability row has already been archived and removed from the active sheet.

## Bounded execution
- Runs as a sub-stage of the existing `MaintenanceService.run()` inside the
  existing operational Scheduler. No new trigger is introduced.
- Scans the `Conversations.state = BOOKED` column inside Google Sheets using
  exact TextFinder matching. It does not scan Availability to discover patients.
- Examines one maximum 500-row Conversations window per Scheduler run.
- Transfers at most 20 matching BOOKED rows into Apps Script per run.
- Revalidates at most 20 distinct patients per run.
- For each patient, performs an exact phone lookup inside Availability and
  transfers at most 50 matching rows plus a truncation check.
- Persists a row cursor in ScriptProperties and resumes on subsequent runs.
- Stops starting new patient lookups after a 1,500 ms internal budget. An
  already-running Google Sheets call cannot be interrupted; the fixed window,
  match cap, patient cap, and cursor bound the work. An unstarted candidate
  remains the next cursor position.

## Reconciliation rules
- Under the existing ScriptLock, re-read the patient's Availability rows and
  Conversation before any mutation.
- Keep the Conversation active if any `CONFIRMED` appointment is today or
  later in the clinic-local `Asia/Baghdad` date.
- Missing or invalid dates on any `CONFIRMED` row are treated as active
  evidence (fail-safe).
- Reset a still-`BOOKED` Conversation to `MENU_MAIN` only when no active or
  unknown-date confirmed appointment remains.
- This includes zero matching Availability rows: the old confirmed row may
  already have been archived, leaving the Conversation state stale.
- Clear `temp_name` and `slot_id`, verify the write, and leave all
  Availability/archive/Calendar/Attendance/B6 records unchanged.
- An oversized patient history (>50 matching rows) is skipped safely so one
  exceptional patient cannot block the remaining cursor batch.

## Operational observability
The Maintenance result exposes scanned BOOKED candidates, historical
confirmed candidates, reset count, patients with no active Availability row,
active-booking skips, invalid-date skips, non-BOOKED skips, oversized-history
skips, deferred lock attempts, duration, and the next cursor position.

## Deployment boundary
This contract changes Apps Script source only. It does not synchronize or
deploy Apps Script, change triggers, alter Workers/Meta/Telegram, or change
runtime secrets. The owner must verify the correct Apps Script project and
deploy separately.
