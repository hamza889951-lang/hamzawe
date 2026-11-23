/**
 * Bounded, resumable cleanup of historical CONFIRMED appointments.
 *
 * Each Scheduler run searches one 500-row Availability window inside Sheets,
 * transfers at most 20 matching rows, and spends at most 1.5s in this stage.
 * The persisted row cursor advances only after a candidate is safely handled.
 * No full Availability scan is performed by this service.
 */
const ConfirmedAppointmentReconciliationService = {
  CURSOR_PROPERTY: 'CONFIRMED_APPOINTMENT_RECONCILIATION_CURSOR_ROW',
  WINDOW_ROWS: 500,
  MAX_CANDIDATES: 20,
  MAX_PATIENTS_PER_RUN: 5,
  TIME_BUDGET_MS: 1500,

  run: function() {
    var startedAt = Clock.now().getTime();
    var today = DateUtils.formatClinicDate(Clock.now());
    if (!today) {
      return Result.fail('CONFIRMED_RECONCILIATION_CLOCK_FAILED', 'Unable to resolve clinic-local date');
    }

    var properties;
    var cursorValue;
    try {
      properties = PropertiesService.getScriptProperties();
      cursorValue = properties.getProperty(this.CURSOR_PROPERTY);
    } catch (propertiesError) {
      return Result.fail('CONFIRMED_RECONCILIATION_CURSOR_READ_FAILED', 'Unable to read bounded scan cursor', propertiesError.message);
    }
    var parsedCursor = Number(cursorValue);
    var cursor = isFinite(parsedCursor) && parsedCursor >= 2 ? Math.floor(parsedCursor) : 2;
    var scan;
    try {
      scan = GoogleSheets.findRowsByColumnValueWindow(
        Config.VOCABULARY.SHEETS.AVAILABILITY,
        'status',
        Config.VOCABULARY.STATUS.CONFIRMED,
        cursor,
        this.WINDOW_ROWS,
        this.MAX_CANDIDATES
      );
    } catch (e) {
      return Result.fail('CONFIRMED_RECONCILIATION_SCAN_FAILED', e.message || 'Bounded Availability scan failed', e.stack);
    }

    if (cursor > scan.lastRow) cursor = 2;
    // If the cursor became invalid because rows were deleted, restart from the
    // first data row rather than silently skipping the sheet.
    if (cursor === 2 && Number(cursorValue) > scan.lastRow) {
      try {
        scan = GoogleSheets.findRowsByColumnValueWindow(
          Config.VOCABULARY.SHEETS.AVAILABILITY, 'status',
          Config.VOCABULARY.STATUS.CONFIRMED, 2,
          this.WINDOW_ROWS, this.MAX_CANDIDATES
        );
      } catch (restartError) {
        return Result.fail('CONFIRMED_RECONCILIATION_SCAN_FAILED', restartError.message || 'Bounded Availability rescan failed');
      }
    }

    var stats = {
      scanned: scan.rows.length,
      expiredCandidates: 0,
      resetCount: 0,
      skippedActiveBooking: 0,
      skippedInvalidDate: 0,
      skippedNotBooked: 0,
      skippedOversizedHistory: 0,
      deferred: 0,
      durationMs: 0,
      cursorPosition: cursor
    };
    var nextCursor = scan.truncated && scan.rows.length
      ? scan.rows[0]._rowNumber
      : scan.windowEndRow + 1;
    var processedAll = true;
    var seenPhones = {};

    for (var i = 0; i < scan.rows.length; i++) {
      var candidate = scan.rows[i];
      if (Clock.now().getTime() - startedAt >= this.TIME_BUDGET_MS) {
        nextCursor = candidate._rowNumber;
        processedAll = false;
        break;
      }

      // Fresh candidate evidence: only CONFIRMED rows with a valid past date
      // can nominate a patient for reconciliation.
      if (candidate.status !== Config.VOCABULARY.STATUS.CONFIRMED) {
        nextCursor = candidate._rowNumber + 1;
        continue;
      }
      var appointmentDate = DateUtils.normalizeDate(candidate.date);
      if (!appointmentDate) {
        stats.skippedInvalidDate++;
        nextCursor = candidate._rowNumber + 1;
        continue;
      }
      if (appointmentDate >= today) {
        nextCursor = candidate._rowNumber + 1;
        continue;
      }
      stats.expiredCandidates++;

      var phone = candidate.phone ? String(candidate.phone) : '';
      if (!phone || seenPhones[phone]) {
        nextCursor = candidate._rowNumber + 1;
        continue;
      }
      if (Object.keys(seenPhones).length >= this.MAX_PATIENTS_PER_RUN) {
        nextCursor = candidate._rowNumber;
        processedAll = false;
        break;
      }
      seenPhones[phone] = true;

      var result = ConfirmedAppointmentReconciliationRepository.reconcileExpiredConfirmedPatient(phone, today);
      if (!result || !result.ok) {
        if (result && result.error && result.error.code === 'CONFIRMED_RECONCILIATION_TOO_MANY_ROWS') {
          stats.deferred++;
          stats.skippedOversizedHistory++;
          nextCursor = candidate._rowNumber + 1;
          continue;
        }
        if (result && result.error && result.error.code === 'LOCK_TIMEOUT') {
          stats.deferred++;
          nextCursor = candidate._rowNumber;
          processedAll = false;
          break;
        }
        nextCursor = candidate._rowNumber;
        processedAll = false;
        stats.durationMs = Clock.now().getTime() - startedAt;
        return Result.fail(
          'CONFIRMED_RECONCILIATION_PATIENT_FAILED',
          'Unable to safely reconcile an expired confirmed appointment',
          { phone: phone, cause: result && result.error ? result.error : null, stats: stats, cursorPosition: nextCursor }
        );
      }

      if (result.data && result.data.reset) stats.resetCount++;
      else if (result.data && result.data.reason === 'ACTIVE_CONFIRMED_APPOINTMENT') stats.skippedActiveBooking++;
      else stats.skippedNotBooked++;
      nextCursor = candidate._rowNumber + 1;
    }

    if (processedAll && !scan.truncated) {
      nextCursor = scan.windowEndRow + 1;
    } else if (processedAll && scan.truncated && scan.rows.length) {
      nextCursor = scan.rows[scan.rows.length - 1]._rowNumber + 1;
    }
    if (nextCursor > scan.lastRow) nextCursor = 2;

    try {
      properties.setProperty(this.CURSOR_PROPERTY, String(nextCursor));
    } catch (e) {
      return Result.fail('CONFIRMED_RECONCILIATION_CURSOR_WRITE_FAILED', 'Unable to persist bounded scan cursor', e.message);
    }

    stats.durationMs = Clock.now().getTime() - startedAt;
    stats.cursorPosition = nextCursor;
    return Result.ok(stats);
  }
};
