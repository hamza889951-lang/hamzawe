# Past CONFIRMED Appointment Reconciliation — Addendum

## Contract ID
`STALE-BOOKED-PAST-CONFIRMED-v1`

## Status
`AUTHORIZED FOR IMPLEMENTATION`

## Parent contract
`STALE-BOOKED-RECONCILIATION-v1`

## Problem
The original stale-BOOKED contract treated every Availability row with
`status = CONFIRMED` as active, without checking its appointment date.
A patient could therefore remain in `Conversations.state = BOOKED` after
the confirmed appointment day had fully passed.

## Decision
A confirmed appointment is active for BOOKED reconciliation only when its
clinic-local calendar date is today or in the future.

- `slot.date < clinicToday`: historical confirmed row; exclude it from the
  active appointment set.
- `slot.date = clinicToday`: keep active for the entire clinic-local day.
- `slot.date > clinicToday`: keep active.
- Missing or invalid date: retain as active evidence (fail-safe); do not clear
  a potentially valid booking based on malformed data.

The current date must be obtained through `Clock.now()` and normalized with
`DateUtils.formatClinicDate()`. Appointment dates must be normalized through
`DateUtils.normalizeDate()`. The clinic timezone contract is
`Asia/Baghdad`.

## Required behavior
If a BOOKED conversation has no current/future confirmed appointment after
this date filter, immediately reset only that patient's Conversation state to
`MENU_MAIN` and return the existing ended-appointment/new-booking response.

This applies before routing any inbound patient message, including options
`2` and `3`. The triggering message is consumed by reconciliation; it must
not be reinterpreted as a Change, Cancel, or new-booking command in the same
dispatch.

## Mutation boundaries
- Do not change historical Availability rows or their `CONFIRMED` status.
- Do not infer attendance or absence.
- Do not write Attendance, Calendar, B6, Scheduler, or other records.
- Do not change StateMachine transitions, slot availability, or booking
  lifecycle ownership.
- Preserve existing fail-closed behavior for read errors and multiple active
  appointments.

## Verification
The existing stale-booked suite must retain its prior cases and add:
1. A past-date CONFIRMED row clears BOOKED before Change/Cancel/Booking.
2. A same-day CONFIRMED row remains active for the full clinic-local day.
3. A future-date CONFIRMED row remains active.
4. A missing/invalid date does not cause a false stale clear.
5. The historical Availability row remains unchanged after reconciliation.

## Deployment
No Apps Script sync, production deployment, Worker change, or runtime
configuration change is included in this contract. Those require separate
verification and authorization.
