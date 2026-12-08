/**
 * ADR-017 — Patient-requested booking restart.
 * B6/B4 lifecycle evidence remains available for later reconciliation but
 * never blocks resetting the patient's interactive booking session.
 * Confirmed appointments are preserved; only a plainly-owned RESERVED hold
 * without a Calendar identity is released, under the existing booking lock.
 */
const PatientBookingRecoveryService = {
  BUTTON_ID: 'HAMZAWE_RECOVER_BOOKING',
  BUTTON_TITLE: 'إعادة بدء الحجز',

  recover: function(rawPhone) {
    const phone = PhoneUtils.normalize(rawPhone);
    const checked = Validators.validatePhone(phone);
    if (!checked.ok) return checked;
    const result = SlotRepository.runBookingRecoveryExclusive(function() {
      return PatientBookingRecoveryService._restartLocked(checked.data);
    });
    if (!result || !result.ok) {
      return Result.ok({
        reply: 'تعذّرت إعادة ضبط الجلسة بسبب عطل مؤقت. أرسل «إعادة بدء الحجز» مرة أخرى بعد لحظات.',
        conversationState: null,
        recoveryRetryable: true
      });
    }
    return result;
  },

  _restartLocked: function(phone) {
    // A recovery callback may outlive the keyboard that produced it. Re-read
    // the persisted Conversation while the booking ScriptLock is held; never
    // let a stale callback clear an in-flight reschedule resume anchor.
    const recoveryPreflight = ConversationRepository.validatePatientBookingRecoveryWithinScriptLock(phone);
    if (!recoveryPreflight || !recoveryPreflight.ok) {
      const code = recoveryPreflight && recoveryPreflight.error && recoveryPreflight.error.code;
      if (code === 'BOOKING_RECOVERY_OPERATION_ACTIVE') {
        return Result.ok({
          reply: 'عملية تغيير الموعد ما زالت قيد المعالجة. يرجى انتظار اكتمالها قبل إعادة بدء الحجز.',
          conversationState: null,
          recoveryBlocked: true
        });
      }
      return recoveryPreflight || Result.fail(
        'BOOKING_RECOVERY_READ_FAILED',
        'Unable to validate the current patient workflow before recovery.'
      );
    }

    let active = [];
    try {
      const read = SlotRepository.queryResult(function(slot) {
        return slot.phone === phone &&
          (slot.status === Config.VOCABULARY.STATUS.RESERVED ||
           slot.status === Config.VOCABULARY.STATUS.CONFIRMED);
      });
      if (!read || !read.ok) {
        return Result.fail('BOOKING_RESTART_AVAILABILITY_UNAVAILABLE',
          'Availability could not be read; preserve the current appointment state and retry.');
      }
      active = read.data || [];
    } catch (e) {
      return Result.fail('BOOKING_RESTART_AVAILABILITY_UNAVAILABLE',
        'Availability could not be read; preserve the current appointment state and retry.', e.stack);
    }

    const confirmed = active.filter(function(slot) {
      return slot.status === Config.VOCABULARY.STATUS.CONFIRMED;
    });
    if (confirmed.length > 1) {
      return Result.fail('BOOKING_RESTART_MULTIPLE_CONFIRMED_APPOINTMENTS',
        'Multiple confirmed appointments exist; preserve state for reconciliation.');
    }
    if (confirmed.length) {
      const appointment = confirmed[0];
      const saved = ConversationRepository.resetPatientBookingSessionWithinScriptLock(
        phone, Config.VOCABULARY.CONVERSATION_STATE.BOOKED,
        appointment.slot_id, appointment.patient_name || ''
      );
      if (!saved.ok) return saved;
      return Result.ok({
        reply: 'تم تنظيف بيانات الجلسة. لديك موعد مؤكد بالفعل؛ لم يتم إلغاؤه. يمكنك اختيار تغيير الموعد أو إلغاء الموعد.',
        conversationState: Config.VOCABULARY.CONVERSATION_STATE.BOOKED
      });
    }

    // Best-effort release. A mismatch, B6-linked/Calendar-linked hold or
    // repository error is not a reason to leave the patient in the old flow.
    if (active.length === 1 && active[0].status === Config.VOCABULARY.STATUS.RESERVED) {
      const hold = active[0];
      if (!hold.calendar_event_id) {
        try {
          SlotRepository.atomicUpdateWithinScriptLock(hold.slot_id, function(fresh) {
            if (fresh.phone !== phone ||
                fresh.status !== Config.VOCABULARY.STATUS.RESERVED ||
                fresh.calendar_event_id) {
              return Result.fail('RESERVATION_NOT_SIMPLE_OWNED_HOLD', 'Hold is not safely releasable');
            }
            return Result.ok({
              status: Config.VOCABULARY.STATUS.FREE,
              phone: '',
              patient_name: '',
              reserved_until: '',
              reserved_until_unix: ''
            });
          });
        } catch (e) {
          // Continue with the requested session reset.
        }
      }
    }

    const saved = ConversationRepository.resetPatientBookingSessionWithinScriptLock(
      phone, Config.VOCABULARY.CONVERSATION_STATE.MENU_MAIN, '', ''
    );
    if (!saved.ok) return saved;
    return Result.ok({
      reply: 'تمت إعادة بدء الحجز ومسح بيانات الاختيارات السابقة. يمكنك إدخال بياناتك من البداية الآن.',
      conversationState: Config.VOCABULARY.CONVERSATION_STATE.MENU_MAIN,
      recoveryReset: true
    });
  }
};
