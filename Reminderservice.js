/**
 * ReminderService.gs — كامل
 * Reliability hardening: surface read, send, and marker-persistence failures.
 *
 * Patient presentation rule:
 * - show appointment date + derived bus number + clinic work-start
 * - never expose the exact appointment slot time to the patient
 * - if presentation data cannot be derived reliably, do not substitute slot.time
 */
const ReminderService = {

  collectPendingReminders: function() {
    var now = Clock.now();
    var nowMs = now.getTime();
    var windowEndMs = DateUtils.addMinutes(now, Config.SYSTEM_POLICY.REMINDER_LEAD_MINUTES).getTime();

    // Use the Result-based repository boundary: query() intentionally maps
    // storage errors to [], which would make a failed read look like no work.
    var queryResult = SlotRepository.queryResult(function(row) {
      if (row.status !== Config.VOCABULARY.STATUS.CONFIRMED) return false;
      // M4-C Continuation §15: suppress reminders while operationally closed.
      if (!SlotRepository.isOperationallyAvailable(row.is_available)) return false;
      if (ReminderService._isReminderAlreadySent(row.Reminder_sent)) return false;
      var startMs = LegacySlotTimeParser.toComparableTime(row.sort_key);
      if (startMs === null) return false;
      if (startMs <= nowMs) return false;
      return startMs <= windowEndMs;
    });
    if (!queryResult || !queryResult.ok) {
      return queryResult || Result.fail(
        'REMINDER_CANDIDATE_READ_FAILED',
        'Reminder candidate query returned no result'
      );
    }

    var candidates = queryResult.data;
    if (!Array.isArray(candidates)) {
      return Result.fail('REMINDER_CANDIDATE_RESULT_INVALID',
        'Reminder candidate query returned an invalid result payload');
    }
    if (candidates.length === 0) return Result.ok([]);

    // Presentation is not booking authority. Capture one explicit Settings
    // snapshot for this batch so patient text and template metadata agree.
    var settingsResult;
    try {
      settingsResult = SettingsRepository.getSettingsResult();
    } catch (settingsError) {
      settingsResult = Result.fail('SETTINGS_READ_FAILED',
        settingsError && settingsError.message ? settingsError.message : String(settingsError));
    }
    var settingsSnapshot = settingsResult && settingsResult.ok === true
      ? settingsResult.data
      : null;

    try {
      var jobs = candidates.map(function(slot) {
        var presentation = ReminderService._prepareReminderPresentation(
          slot, settingsSnapshot
        );
        return {
          slotId: slot.slot_id,
          phone: slot.phone,
          message: ReminderService._buildReminderMessage(slot, presentation),
          deliveryOptions: ReminderService._buildReminderDeliveryOptions(slot, presentation)
        };
      });
      return Result.ok(jobs);
    } catch (e) {
      return Result.fail(
        'REMINDER_CANDIDATE_PREPARATION_FAILED',
        'Failed to prepare one or more reminder jobs',
        { message: e.message || String(e) }
      );
    }
  },

  processPendingReminders: function(sendFn) {
    if (typeof sendFn !== 'function') {
      return Result.fail('REMINDER_SEND_FUNCTION_INVALID', 'A reminder send function is required');
    }

    var jobsResult = this.collectPendingReminders();
    if (!jobsResult || !jobsResult.ok) return jobsResult || Result.fail(
      'REMINDER_CANDIDATE_READ_FAILED',
      'Unable to collect pending reminders'
    );

    var jobs = jobsResult.data || [];
    var sent = 0;
    var sendFailed = 0;
    var markFailed = 0;
    var skipped = 0;
    var failures = [];

    for (var i = 0; i < jobs.length; i++) {
      var job = jobs[i];

      // Candidate discovery is only a snapshot. Re-read the canonical slot
      // immediately before delivery so a cancellation, operational closure,
      // prior reminder, or deleted row observed after collection is not sent.
      var freshResult;
      try {
        freshResult = SlotRepository.findByIdResult(job.slotId);
      } catch (readError) {
        freshResult = Result.fail('REMINDER_SLOT_REVALIDATION_FAILED',
          readError && readError.message ? readError.message : String(readError));
      }
      if (!freshResult || freshResult.ok !== true) {
        sendFailed++;
        var revalidationError = freshResult && freshResult.error ? freshResult.error : {};
        var revalidationFailure = {
          slotId: job.slotId || null,
          phase: 'REVALIDATE',
          code: revalidationError.code || 'REMINDER_SLOT_REVALIDATION_FAILED',
          message: revalidationError.message || 'Unable to revalidate reminder candidate'
        };
        failures.push(revalidationFailure);
        this._writeFailureLog(revalidationFailure);
        continue;
      }
      var freshSlot = freshResult.data;
      if (!freshSlot ||
          freshSlot.status !== Config.VOCABULARY.STATUS.CONFIRMED ||
          !SlotRepository.isOperationallyAvailable(freshSlot.is_available) ||
          ReminderService._isReminderAlreadySent(freshSlot.Reminder_sent)) {
        skipped++;
        continue;
      }

      if (typeof freshSlot.phone !== 'string' || !freshSlot.phone.trim()) {
        skipped++;
        continue;
      }

      var sendResult;
      try {
        sendResult = sendFn(freshSlot.phone, job.message, job.deliveryOptions);
      } catch (e) {
        sendFailed++;
        var thrownFailure = {
          slotId: job.slotId || null,
          phase: 'SEND',
          code: 'REMINDER_SEND_EXCEPTION',
          message: e && e.message ? e.message : String(e)
        };
        failures.push(thrownFailure);
        this._writeFailureLog(thrownFailure);
        continue;
      }

      if (!sendResult || sendResult.ok !== true) {
        sendFailed++;
        var sendError = sendResult && sendResult.error ? sendResult.error : {};
        var sendFailure = {
          slotId: job.slotId || null,
          phase: 'SEND',
          code: sendError.code || 'REMINDER_SEND_FAILED',
          message: sendError.message || 'Send function did not confirm success'
        };
        failures.push(sendFailure);
        this._writeFailureLog(sendFailure);
        continue;
      }

      // Sending and persisting Reminder_sent are not atomic. Do not claim
      // completion unless both operations succeed; marker failure can permit
      // a later retry and therefore a duplicate provider send.
      var markResult;
      try {
        markResult = ReminderService.markReminderSent(job.slotId);
      } catch (e) {
        markResult = Result.fail(
          'REMINDER_MARK_EXCEPTION',
          e && e.message ? e.message : String(e)
        );
      }

      if (markResult && markResult.ok === true) {
        sent++;
      } else {
        markFailed++;
        var markError = markResult && markResult.error ? markResult.error : {};
        var markFailure = {
          slotId: job.slotId || null,
          phase: 'MARK',
          code: markError.code || 'REMINDER_MARK_FAILED',
          message: markError.message || 'Reminder was sent but its sent marker was not confirmed'
        };
        failures.push(markFailure);
        this._writeFailureLog(markFailure);
      }
    }

    var summary = {
      sent: sent,
      total: jobs.length,
      sendFailed: sendFailed,
      markFailed: markFailed,
      failed: sendFailed + markFailed,
      skipped: skipped
    };

    if (summary.failed > 0) {
      return Result.fail(
        'REMINDER_PARTIAL_FAILURE',
        'One or more reminders could not be completed',
        { counts: summary, failures: failures }
      );
    }
    return Result.ok(summary);
  },

  markReminderSent: function(slotId) {
    return SlotRepository.atomicUpdate(slotId, function(freshSlot) {
      if (!freshSlot ||
          freshSlot.status !== Config.VOCABULARY.STATUS.CONFIRMED ||
          !SlotRepository.isOperationallyAvailable(freshSlot.is_available)) {
        return Result.fail('REMINDER_SLOT_NOT_ELIGIBLE',
          'Reminder marker requires a currently confirmed and operationally available slot',
          { slotId: slotId, status: freshSlot && freshSlot.status });
      }
      if (ReminderService._isReminderAlreadySent(freshSlot.Reminder_sent)) {
        return Result.ok({});
      }
      return Result.ok({ Reminder_sent: 'TRUE' });
    });
  },

  _writeFailureLog: function(failure) {
    try {
      LogRepository.write({
        timestamp: Clock.now(),
        command: 'REMINDER_' + failure.phase + '_FAILED',
        phone: '',
        slotId: failure.slotId || '',
        stage: 'REMINDERS',
        success: false,
        durationMs: null,
        error: JSON.stringify({
          code: failure.code,
          message: failure.message
        })
      });
    } catch (e) {
      // Logging is best-effort and must not prevent processing other jobs.
    }
  },

  _isReminderAlreadySent: function(value) {
    if (value === true) return true;
    if (typeof value === 'string' && value.trim().toUpperCase() === 'TRUE') return true;
    return false;
  },

  _prepareReminderPresentation: function(slot, settingsSnapshot) {
    var dateDisplay = DateUtils.formatDateDisplay(slot.date);
    var workStartResult = this._getClinicWorkStartDisplay(settingsSnapshot);
    var busResult = settingsSnapshot
      ? BusNumberCalculator.fromSlot(slot, settingsSnapshot)
      : Result.fail('PATIENT_PRESENTATION_UNAVAILABLE',
          'Settings snapshot is unavailable');

    return {
      dateDisplay: dateDisplay,
      busResult: busResult,
      workStartResult: workStartResult
    };
  },

  _buildReminderDeliveryOptions: function(slot, presentation) {
    if (!presentation) {
      var legacySettings = null;
      try { legacySettings = SettingsRepository.getAll(); } catch (e) {}
      presentation = this._prepareReminderPresentation(slot, legacySettings);
    }
    var dateDisplay = presentation.dateDisplay;
    if (presentation.busResult.ok && presentation.workStartResult.ok) {
      return {
        kind: 'REMINDER',
        templateParameters: [
          dateDisplay,
          presentation.busResult.data.busNumber,
          presentation.workStartResult.data
        ],
        buttonPayloads: [
          'HAMZAWE_CHANGE',
          'HAMZAWE_CANCEL'
        ]
      };
    }

    return {
      kind: 'REMINDER_NO_BUS',
      templateParameters: [dateDisplay],
      buttonPayloads: [
        'HAMZAWE_CHANGE',
        'HAMZAWE_CANCEL'
      ]
    };
  },

  _buildReminderMessage: function(slot, presentation) {
    if (!presentation) {
      var legacySettings = null;
      try { legacySettings = SettingsRepository.getAll(); } catch (e) {}
      presentation = this._prepareReminderPresentation(slot, legacySettings);
    }
    if (presentation.busResult.ok && presentation.workStartResult.ok) {
      return 'تذكير: موعدك اقترب بتاريخ ' + presentation.dateDisplay +
        ' — رقم الباص: ' + presentation.busResult.data.busNumber +
        '\nيبدأ دوام العيادة الساعة ' + presentation.workStartResult.data +
        '. يرجى الحضور ضمن وقت دوام العيادة.';
    }

    // Fail closed for patient presentation: never reveal slot.time as a fallback.
    return 'تذكير: موعدك اقترب بتاريخ ' + presentation.dateDisplay +
      '. تعذّر تحديد رقم الباص حاليًا؛ يرجى التواصل مع العيادة.';
  },

  _getClinicWorkStartDisplay: function(settingsSnapshot) {
    // Preserve the legacy no-argument helper contract for existing internal
    // callers/tests. Batch preparation always passes an explicit snapshot (or
    // null on read failure), so this fallback is never used per reminder job.
    if (settingsSnapshot === undefined) {
      try {
        settingsSnapshot = SettingsRepository.getAll();
      } catch (legacyReadError) {
        return Result.fail('PATIENT_PRESENTATION_UNAVAILABLE',
          legacyReadError.message || 'Unable to read clinic work_start for patient presentation');
      }
    }
    if (!settingsSnapshot || typeof settingsSnapshot !== 'object') {
      return Result.fail('PATIENT_PRESENTATION_UNAVAILABLE',
        'Settings snapshot is unavailable');
    }
    try {
      var parsed = ReminderService._parseHourMinuteText(settingsSnapshot.work_start);
      if (!parsed) return Result.fail('PATIENT_PRESENTATION_UNAVAILABLE', 'Invalid work_start in Settings');
      return Result.ok(ReminderService._formatArabicClinicTime(parsed.hour, parsed.minute));
    } catch (e) {
      return Result.fail(
        'PATIENT_PRESENTATION_UNAVAILABLE',
        e.message || 'Unable to format clinic work_start for patient presentation'
      );
    }
  },

  _parseHourMinuteText: function(text) {
    var normalized = DateUtils.normalizeTime(text);
    if (!normalized) return null;
    var parts = normalized.split(':');
    return { hour: Number(parts[0]), minute: Number(parts[1]) };
  },

  _formatArabicClinicTime: function(hour, minute) {
    var suffix = hour < 12 ? 'صباحًا' : 'مساءً';
    var displayHour = hour % 12;
    if (displayHour === 0) displayHour = 12;
    var hh = displayHour < 10 ? '0' + displayHour : String(displayHour);
    var mm = minute < 10 ? '0' + minute : String(minute);
    return hh + ':' + mm + ' ' + suffix;
  }
};
