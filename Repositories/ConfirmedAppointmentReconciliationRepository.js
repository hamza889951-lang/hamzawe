/**
 * Storage boundary for bounded Scheduler reconciliation of expired
 * CONFIRMED appointments. All reads and the conditional Conversation write
 * occur under the existing script-wide lock; Availability remains untouched.
 */
const ConfirmedAppointmentReconciliationRepository = {
  reconcileExpiredConfirmedPatient: function(phone, clinicToday) {
    if (!phone || typeof phone !== 'string' || !clinicToday) {
      return Result.fail('CONFIRMED_RECONCILIATION_INVALID_INPUT', 'Phone and clinic-local date are required');
    }

    return Lock.runExclusive('confirmed-appointment-expiry:' + phone, function() {
      try {
        var appointments = GoogleSheets.findRowsByColumnValue(
          Config.VOCABULARY.SHEETS.AVAILABILITY, 'phone', phone, 50
        );
        if (appointments.truncated) {
          return Result.fail(
            'CONFIRMED_RECONCILIATION_TOO_MANY_ROWS',
            'Patient has more than 50 Availability rows; reconciliation is deferred safely',
            { phone: phone }
          );
        }

        for (var i = 0; i < appointments.rows.length; i++) {
          var row = appointments.rows[i];
          if (row.status !== Config.VOCABULARY.STATUS.CONFIRMED) continue;
          var date = DateUtils.normalizeDate(row.date);
          if (!date || date >= clinicToday) {
            return Result.ok({ reset: false, reason: 'ACTIVE_CONFIRMED_APPOINTMENT' });
          }
        }

        var conversation = GoogleSheets.findRowByColumn(
          Config.VOCABULARY.SHEETS.CONVERSATIONS, 'phone', phone
        );
        if (!conversation) return Result.ok({ reset: false, reason: 'CONVERSATION_NOT_FOUND' });
        if (conversation.state !== Config.VOCABULARY.CONVERSATION_STATE.BOOKED) {
          return Result.ok({ reset: false, reason: 'CONVERSATION_NOT_BOOKED' });
        }

        var updated = GoogleSheets.updateRowByColumn(
          Config.VOCABULARY.SHEETS.CONVERSATIONS, 'phone', phone,
          {
            state: Config.VOCABULARY.CONVERSATION_STATE.MENU_MAIN,
            temp_name: '',
            slot_id: '',
            updated_at: Clock.now()
          }
        );
        if (!updated) {
          return Result.fail('CONFIRMED_RECONCILIATION_WRITE_FAILED', 'Conversation row could not be updated');
        }
        var verified = GoogleSheets.findRowByColumn(
          Config.VOCABULARY.SHEETS.CONVERSATIONS, 'phone', phone
        );
        if (!verified || verified.state !== Config.VOCABULARY.CONVERSATION_STATE.MENU_MAIN) {
          return Result.fail('CONFIRMED_RECONCILIATION_VERIFY_FAILED', 'Conversation reset could not be verified');
        }
        return Result.ok({ reset: true });
      } catch (e) {
        return Result.fail('CONFIRMED_RECONCILIATION_FAILED', e.message || 'Storage reconciliation failed', e.stack);
      }
    }, 1000);
  }
};
