# QM-1 — Day navigation and read-only access contract

Status: **IMPLEMENTATION CONTRACT FOR QM-11D**. The original QM-1 contract did not define a date-navigation window or non-current-day action policy; this document makes those limits explicit rather than treating the existing unrestricted `dayKey` API as authorization.

## User experience

- On login/session restore, the board opens on the current clinic workday derived from `Clock.now()` and `Asia/Baghdad`.
- Two arrow controls navigate to the previous and next calendar day. There is no free-form date input.
- The selected day remains selected during refresh, polling, visibility resume, and reconnect. A day change clears the old snapshot and requests a full snapshot for the newly selected day.
- The board version is day-scoped; a version from one date cannot validate an unchanged response for another date.
- Navigation is bounded to **30 calendar days before through 30 calendar days after** the current clinic day (inclusive). The server is authoritative; disabled UI controls are only a usability aid.

## Access and action boundaries

- Current clinic day: existing queue read, attendance, and eligible phone-reveal behavior remains unchanged.
- Any non-current day in the allowed window: board is **read-only**. Attendance/no-show controls and full-phone disclosure are unavailable in the UI and rejected by server-side checks even if an operator calls the public functions directly.
- Ordinary patient name and masked phone fields remain subject to the existing board DTO policy. No full phone is included in board responses.
- The server validates the selected date before reading Availability and rejects out-of-window dates with `QUEUE_DAY_OUT_OF_RANGE`.
- The server independently checks the appointment's `sort_key` against the current clinic day before attendance mutation and before full-phone disclosure. Client-supplied date or UI state is not trusted.

## Date-dependent operational settings

- The current-day Settings snapshot (`work_start` and slot duration) is not reused to calculate bus numbers for historical or future days.
- For non-current days, `busNumber` is `null` and the board includes `BUS_SETTINGS_NOT_APPLICABLE`; this is an intentional omission, not a Settings failure.
- Date-specific historical Settings are not available under the existing QM-1 contract. Do not infer or reconstruct them from today's Settings.

## Time and validation

- Clinic day boundaries use the existing `DateUtils` clinic timezone behavior and `Clock.now()`; client timezone does not determine the day.
- Day arithmetic for the bounded window uses calendar-day arithmetic, not elapsed 24-hour periods.
- Invalid dates retain `QUEUE_DAY_INVALID`; valid dates outside the window return `QUEUE_DAY_OUT_OF_RANGE`.
- Full snapshot requests are required after day navigation. Polling and refresh may use `sinceVersion` only for the currently selected day.

## Evidence labels and unresolved risk

- **VERIFIED BY SOURCE CHANGE**: default day, selected-day API propagation, read-only presentation, current-day server guard, day-scoped version, and 30-day server window are implemented in the QM-11D branch.
- **ASSUMPTION / OWNER-REVIEWABLE POLICY**: the ±30-day window is a conservative operational limit selected because the reconstructed 1D–10D contract contained no approved historical/future window. It is deliberately centralized in `QueueBoardService.MAX_DAY_OFFSET_DAYS`.
- **UNTESTED RISK**: live Apps Script timezone behavior, deployed authorization identity, real Sheet volume/performance, and iOS/Android/Desktop layout remain staging acceptance work. CI/unit tests do not replace these checks.
- No consent, retention, or legal-basis decision is inferred by this feature.
