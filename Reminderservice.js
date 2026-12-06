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
          calendarEventId: slot.calendar_event_id || '',
          scheduledForMs: LegacySlotTimeParser.toComparableTime(slot.sort_key),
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
    if (typeof ReminderDeliveryRepository === 'undefined') {
      return Result.fail('REMINDER_LEDGER_UNAVAILABLE', 'Reminder delivery ledger repository is unavailable');
    }

    ReminderDeliveryRepository.beginExecution();
    var jobsResult = this.collectPendingReminders();
    if (!jobsResult || !jobsResult.ok) return jobsResult || Result.fail(
      'REMINDER_CANDIDATE_READ_FAILED', 'Unable to collect pending reminders'
    );

    var jobs = jobsResult.data || [];
    var sent = 0, sendFailed = 0, markFailed = 0, skipped = 0;
    var unknown = 0, claimFailed = 0, failures = [];

    function recordFailure(slotId, phase, result, fallbackCode, fallbackMessage) {
      var error = result && result.error ? result.error : {};
      var failure = {
        slotId: slotId || null,
        phase: phase,
        code: error.code || fallbackCode,
        message: error.message || fallbackMessage
      };
      failures.push(failure);
      ReminderService._writeFailureLog(failure);
    }

    function classifyFailure(result) {
      var error = result && result.error ? result.error : {};
      var code = String(error.code || '');
      var httpCode = Number(error.details && error.details.httpCode);
      if (code === 'WHATSAPP_CONFIG_MISSING' ||
          code === 'WHATSAPP_INSTANCE_IDENTITY_MISMATCH' ||
          code === 'TELEGRAM_DISABLED' ||
          code === 'TELEGRAM_NOT_CONFIGURED') {
        return { state: 'FAILED', retryable: true };
      }
      if (code === 'WHATSAPP_RECIPIENT_INVALID' || code === 'WHATSAPP_MESSAGE_INVALID') {
        return { state: 'FAILED', retryable: false };
      }
      if (isFinite(httpCode) && httpCode === 429) {
        return { state: 'FAILED', retryable: true };
      }
      if (isFinite(httpCode) && httpCode >= 400 && httpCode < 500 && httpCode !== 408) {
        return { state: 'FAILED', retryable: false };
      }
      if (code === 'TELEGRAM_BOT_BLOCKED' || code === 'TELEGRAM_HUB_REJECTED') {
        return { state: 'FAILED', retryable: false };
      }
      return { state: 'UNKNOWN', retryable: false };
    }

    for (var i = 0; i < jobs.length; i++) {
      var job = jobs[i];
      var nowMs = Clock.now().getTime();

      // Fresh slot validation is repeated inside the repository's atomic claim.
      var claimResult;
      try {
        claimResult = ReminderDeliveryRepository.claim(job.slotId, nowMs);
      } catch (claimError) {
        claimResult = Result.fail('REMINDER_CLAIM_EXCEPTION',
          claimError && claimError.message ? claimError.message : String(claimError));
      }
      if (!claimResult || claimResult.ok !== true) {
        claimFailed++;
        recordFailure(job.slotId, 'CLAIM', claimResult,
          'REMINDER_CLAIM_FAILED', 'Unable to claim reminder delivery');
        continue;
      }
      if (!claimResult.data || claimResult.data.claimed !== true) {
        if (claimResult.data && claimResult.data.state === 'SENT' && claimResult.data.identity) {
          // SENT is authoritative. Repair only the legacy compatibility marker;
          // never call the provider while reconciling a completed ledger record.
          var reconcileMarker;
          try {
            reconcileMarker = ReminderService.markReminderSent(job.slotId, claimResult.data.identity);
          } catch (reconcileError) {
            reconcileMarker = Result.fail('REMINDER_MARK_RECONCILE_EXCEPTION',
              reconcileError && reconcileError.message ? reconcileError.message : String(reconcileError));
          }
          if (!reconcileMarker || reconcileMarker.ok !== true) {
            markFailed++;
            recordFailure(job.slotId, 'MARK_RECONCILE', reconcileMarker,
              'REMINDER_MARK_RECONCILE_FAILED',
              'SENT ledger exists but compatibility marker reconciliation failed');
          } else {
            skipped++;
          }
        } else {
          skipped++;
        }
        continue;
      }
      var identity = claimResult.data.identity;

      // Revalidate once more after the durable claim and immediately before
      // invoking the provider. A change after this read remains an unavoidable
      // cross-service race; the global lock is never held during network I/O.
      var freshResult;
      try {
        freshResult = SlotRepository.findByIdResult(job.slotId);
      } catch (readError) {
        freshResult = Result.fail('REMINDER_SLOT_REVALIDATION_FAILED',
          readError && readError.message ? readError.message : String(readError));
      }
      var freshSlot = freshResult && freshResult.ok === true ? freshResult.data : null;
      var freshIdentity = freshSlot
        ? ReminderDeliveryRepository.buildIdentity(freshSlot)
        : Result.fail('REMINDER_SLOT_REVALIDATION_FAILED', 'Slot unavailable');
      var sameIdentity = freshIdentity && freshIdentity.ok === true &&
        freshIdentity.data.reminderKey === identity.reminderKey;
      var stillEligible = freshSlot &&
        freshSlot.status === Config.VOCABULARY.STATUS.CONFIRMED &&
        SlotRepository.isOperationallyAvailable(freshSlot.is_available) &&
        !ReminderService._isReminderAlreadySent(freshSlot.Reminder_sent) &&
        identity.scheduledForMs > Clock.now().getTime() &&
        identity.scheduledForMs <= Clock.now().getTime() + Config.SYSTEM_POLICY.REMINDER_LEAD_MINUTES * 60000 &&
        sameIdentity;

      if (!stillEligible) {
        var notAttempted = ReminderDeliveryRepository.transition(
          identity.reminderKey, 'FAILED',
          { retryable: true, error_code: 'SLOT_CHANGED_BEFORE_SEND' }
        );
        if (!notAttempted.ok) {
          claimFailed++;
          recordFailure(job.slotId, 'CLAIM_RELEASE', notAttempted,
            'REMINDER_CLAIM_FINALIZE_FAILED', 'Unable to close unattempted reminder claim');
        } else {
          skipped++;
        }
        continue;
      }

      if (typeof freshSlot.phone !== 'string' || !freshSlot.phone.trim()) {
        var invalidRecipient = ReminderDeliveryRepository.transition(
          identity.reminderKey, 'FAILED',
          { retryable: false, error_code: 'REMINDER_RECIPIENT_INVALID' }
        );
        if (!invalidRecipient.ok) {
          claimFailed++;
          recordFailure(job.slotId, 'PRECHECK', invalidRecipient,
            'REMINDER_PRECHECK_STATE_WRITE_FAILED', 'Unable to persist invalid recipient outcome');
        } else {
          sendFailed++;
          recordFailure(job.slotId, 'PRECHECK',
            Result.fail('REMINDER_RECIPIENT_INVALID', 'Fresh slot has no valid recipient phone'),
            'REMINDER_RECIPIENT_INVALID', 'Fresh slot has no valid recipient phone');
        }
        continue;
      }

      var sendResult;
      try {
        sendResult = sendFn(freshSlot.phone, job.message, job.deliveryOptions);
      } catch (sendError) {
        sendResult = Result.fail('REMINDER_SEND_EXCEPTION',
          sendError && sendError.message ? sendError.message : String(sendError));
      }

      var providerMessageId = sendResult && sendResult.ok === true &&
        sendResult.data && (sendResult.data.providerMessageId || sendResult.data.telegramMessageId);
      if (sendResult && sendResult.ok === true && providerMessageId) {
        var providerName = sendResult.data.provider ||
          (sendResult.data.telegramMessageId ? 'TELEGRAM_BOT' : 'META_CLOUD');
        var sentTransition = ReminderDeliveryRepository.transition(
          identity.reminderKey, 'SENT',
          {
            provider: providerName,
            provider_message_id: String(providerMessageId),
            error_code: '',
            retryable: false
          }
        );
        if (!sentTransition || sentTransition.ok !== true) {
          // Durable IN_PROGRESS remains a duplicate-suppression barrier.
          markFailed++;
          recordFailure(job.slotId, 'PERSIST_SENT', sentTransition,
            'REMINDER_SENT_STATE_WRITE_FAILED',
            'Provider accepted reminder but SENT state could not be confirmed');
          continue;
        }

        // Compatibility marker is secondary to the ledger. If it fails, SENT
        // remains authoritative and future runs must not call the provider.
        var markResult;
        try {
          markResult = ReminderService.markReminderSent(job.slotId, identity);
        } catch (markError) {
          markResult = Result.fail('REMINDER_MARK_EXCEPTION',
            markError && markError.message ? markError.message : String(markError));
        }
        if (markResult && markResult.ok === true) {
          sent++;
        } else {
          markFailed++;
          recordFailure(job.slotId, 'MARK', markResult,
            'REMINDER_MARK_FAILED',
            'Reminder acceptance is recorded but Reminder_sent marker failed');
        }
        continue;
      }

      var classification = classifyFailure(sendResult);
      var failedTransition = ReminderDeliveryRepository.transition(
        identity.reminderKey,
        classification.state,
        {
          retryable: classification.retryable,
          error_code: sendResult && sendResult.error && sendResult.error.code
            ? String(sendResult.error.code) : 'REMINDER_SEND_OUTCOME_UNKNOWN'
        }
      );
      if (!failedTransition || failedTransition.ok !== true) {
        // If even the state update fails, IN_PROGRESS is intentionally retained
        // and will be treated as non-retryable on all future runs.
        claimFailed++;
        recordFailure(job.slotId, 'PERSIST_OUTCOME', failedTransition,
          'REMINDER_OUTCOME_STATE_WRITE_FAILED',
          'Unable to persist provider outcome; claim remains blocking');
      } else if (classification.state === 'UNKNOWN') {
        unknown++;
        sendFailed++;
        recordFailure(job.slotId, 'SEND', sendResult,
          'REMINDER_SEND_OUTCOME_UNKNOWN', 'Provider outcome is unknown; automatic retry suppressed');
      } else {
        sendFailed++;
        recordFailure(job.slotId, 'SEND', sendResult,
          'REMINDER_SEND_FAILED', 'Provider definitively rejected or was not called');
      }
    }

    var summary = {
      sent: sent,
      total: jobs.length,
      sendFailed: sendFailed,
      markFailed: markFailed,
      claimFailed: claimFailed,
      unknown: unknown,
      failed: sendFailed + markFailed + claimFailed,
      skipped: skipped
    };
    if (summary.failed > 0) {
      return Result.fail('REMINDER_PARTIAL_FAILURE',
        'One or more reminders could not be completed',
        { counts: summary, failures: failures });
    }
    return Result.ok(summary);
  },

  markReminderSent: function(slotId, expectedIdentity) {
    return SlotRepository.atomicUpdate(slotId, function(freshSlot) {
      if (!freshSlot ||
          freshSlot.status !== Config.VOCABULARY.STATUS.CONFIRMED ||
          !SlotRepository.isOperationallyAvailable(freshSlot.is_available)) {
        return Result.fail('REMINDER_SLOT_NOT_ELIGIBLE',
          'Reminder marker requires a currently confirmed and operationally available slot',
          { slotId: slotId, status: freshSlot && freshSlot.status });
      }
      if (expectedIdentity) {
        var currentStartMs = LegacySlotTimeParser.toComparableTime(freshSlot.sort_key);
        if (String(freshSlot.calendar_event_id || '') !== expectedIdentity.calendarEventId ||
            currentStartMs !== expectedIdentity.scheduledForMs) {
          return Result.fail('REMINDER_SLOT_IDENTITY_CHANGED',
            'Reminder marker cannot be applied to a different appointment instance',
            { slotId: slotId });
        }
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
