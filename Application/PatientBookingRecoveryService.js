/**
 * ADR-017 — Unified Patient Booking Session Recovery.
 *
 * Provider-neutral Application operation. Identity is taken only from the
 * verified Router context; callback payloads carry no phone, slot or patient ID.
 * The operation holds the repository-owned ScriptLock across authoritative
 * reads, the existing StateMachine transition, and verified Conversation write.
 */
const PatientBookingRecoveryService = {
  BUTTON_ID: 'HAMZAWE_RECOVER_BOOKING',
  BUTTON_TITLE: 'إعادة بدء الحجز',

  recover: function(rawPhone) {
    const phone = PhoneUtils.normalize(rawPhone);
    const phoneCheck = Validators.validatePhone(phone);
    if (!phoneCheck.ok) return phoneCheck;
    const recoveryResult = SlotRepository.runBookingRecoveryExclusive(function() {
      return PatientBookingRecoveryService._recoverLocked(phoneCheck.data);
    });
    if (recoveryResult && recoveryResult.ok && recoveryResult.data &&
        recoveryResult.data.partialRecovery === true) {
      this._logPartialRecovery(recoveryResult.data.partialRecoveryCode);
      delete recoveryResult.data.partialRecovery;
      delete recoveryResult.data.partialRecoveryCode;
    }
    if (!recoveryResult || !recoveryResult.ok) {
      return Result.ok({
        reply: 'تعذّر استعادة جلسة الحجز حالياً. لم يتم إجراء أي تغيير. يرجى المحاولة لاحقاً.',
        conversationState: null,
        recoveryBlocked: true,
        recoveryCode: recoveryResult && recoveryResult.error ? recoveryResult.error.code : 'RECOVERY_LOCK_OR_EXECUTION_FAILED'
      });
    }
    return recoveryResult;
  },

  _recoverLocked: function(phone) {
    const preflight = ConversationRepository.validatePatientBookingRecoveryWithinScriptLock(phone);
    if (!preflight.ok) {
      return this._blocked('CONVERSATION_RECOVERY_PREFLIGHT_FAILED',
        'تعذّر التحقق من بيانات المحادثة. لم يتم إجراء أي تغيير. يرجى المحاولة لاحقاً.');
    }
    const conversation = preflight.data.exists ? preflight.data.conversation : null;
    const state = conversation ? String(conversation.state || '') : '';
    const reschedulePhase = conversation ? String(conversation.reschedule_phase || '') : '';

    // Durable operations are never cleared by this patient-facing recovery.
    if (state === Config.VOCABULARY.CONVERSATION_STATE.WAITING_DISRUPTION_CONFIRMATION ||
        this._hasDisruptionData(conversation)) {
      return this._blocked('DISRUPTION_OPERATION_ACTIVE',
        'توجد عملية مرتبطة بتغيير طارئ في الموعد. لم يتم إجراء أي تغيير، وستبقى بيانات العملية محفوظة.');
    }
    if (state === 'RESCHEDULE_PROCESSING' || reschedulePhase === 'RESCHEDULE_PROCESSING') {
      return this._blocked('RESCHEDULE_PROCESSING',
        'لا تزال عملية تغيير الموعد قيد المعالجة. يرجى الانتظار قليلاً ثم المحاولة مجدداً.');
    }
    if (reschedulePhase && ConversationRepository.RESCHEDULE_STATES.indexOf(reschedulePhase) === -1) {
      return this._blocked('UNKNOWN_RESCHEDULE_OPERATION',
        'تعذّر التحقق من حالة عملية تغيير الموعد. لم يتم إجراء أي تغيير.');
    }
    if (state.indexOf('DOCTOR_') === 0) {
      return this._blocked('NON_PATIENT_SESSION', 'لا يمكن إعادة ضبط هذه الجلسة من مسار المرضى.');
    }
    const allowedPatientStates = [
      Config.VOCABULARY.CONVERSATION_STATE.MENU_MAIN,
      Config.VOCABULARY.CONVERSATION_STATE.WAITING_NAME,
      Config.VOCABULARY.CONVERSATION_STATE.WAITING_CONFIRMATION,
      Config.VOCABULARY.CONVERSATION_STATE.BOOKED
    ].concat(ConversationRepository.RESCHEDULE_STATES || []);
    if (conversation && allowedPatientStates.indexOf(state) === -1) {
      return this._blocked('UNKNOWN_DURABLE_CONVERSATION_STATE',
        'توجد حالة محادثة لا يمكن إعادة ضبطها تلقائياً. لم يتم إجراء أي تغيير؛ يرجى التواصل مع العيادة.');
    }

    const b6Guard = this._checkB6Fence(phone);
    if (!b6Guard.ok) {
      return this._blocked('B6_OPERATION_ACTIVE',
        'توجد عملية مرتبطة بحجزك تحتاج إلى التحقق قبل المتابعة. لم يتم إجراء أي تغيير.');
    }

    const activeResult = SlotRepository.queryResult(function(slot) {
      return slot.phone === phone &&
        (slot.status === Config.VOCABULARY.STATUS.RESERVED ||
         slot.status === Config.VOCABULARY.STATUS.CONFIRMED);
    });
    if (!activeResult.ok) {
      return this._blocked('BOOKING_STATE_READ_FAILED',
        'تعذّر التحقق من حالة الحجز حالياً. لم يتم إجراء أي تغيير. يرجى المحاولة لاحقاً.');
    }

    const active = activeResult.data || [];
    if (!conversation) {
      // A confirmed appointment is authoritative in Availability. Repair only
      // its missing patient Conversation projection; never release or mutate
      // the confirmed slot as part of patient self-service.
      if (active.length === 1 &&
          active[0].status === Config.VOCABULARY.STATUS.CONFIRMED &&
          active[0].calendar_event_id) {
        const confirmed = active[0];
        const restored = ConversationRepository.restoreBookedSessionWithinScriptLock(
          phone, confirmed.slot_id, confirmed.patient_name || ''
        );
        if (!restored.ok) {
          return this._persistenceRetryReply('CONFIRMED_CONVERSATION_REPAIR_FAILED');
        }
        return Result.ok({
          reply: 'لديك حجز مؤكد بالفعل. لم يتم إلغاؤه أو تغييره. يمكنك اختيار تغيير الموعد أو إلغاء الموعد.',
          conversationState: Config.VOCABULARY.CONVERSATION_STATE.BOOKED
        });
      }
      if (active.length > 0) {
        return this._blocked('CONVERSATION_MISSING_WITH_ACTIVE_BOOKING',
          'يوجد حجز قائم لا يمكن ربطه بأمان بسجل المحادثة. لم يتم تغيير الموعد. ستحتاج العيادة إلى مراجعة الربط قبل بدء حجز آخر.');
      }
      return Result.ok({
        reply: 'يمكنك بدء حجز جديد بإرسال أي رسالة.',
        conversationState: null
      });
    }
    if (active.length > 1) {
      return this._blocked('MULTIPLE_ACTIVE_APPOINTMENTS',
        'توجد أكثر من حالة حجز مرتبطة ببياناتك. حفاظاً على مواعيدك، يرجى التواصل مع العيادة.');
    }

    if (active.length === 0 && conversation.slot_id) {
      const referenced = SlotRepository.findByIdResult(conversation.slot_id);
      if (!referenced.ok) {
        return this._blocked('REFERENCED_SLOT_READ_FAILED',
          'تعذّر التحقق من الموعد المرتبط بجلسة الحجز. لم يتم إجراء أي تغيير.');
      }
      if (referenced.data) {
        const row = referenced.data;
        const isFree = row.status === Config.VOCABULARY.STATUS.FREE;
        const isForeignReserved = row.status === Config.VOCABULARY.STATUS.RESERVED &&
          row.phone && row.phone !== phone;
        const isForeignConfirmed = row.status === Config.VOCABULARY.STATUS.CONFIRMED &&
          row.phone && row.phone !== phone;
        if (!isFree && !isForeignReserved && !isForeignConfirmed) {
          return this._blocked('REFERENCED_SLOT_STATE_AMBIGUOUS',
            'حالة الموعد المرتبط بجلسة الحجز غير واضحة. لم يتم إجراء أي تغيير حفاظاً على الموعد.');
        }
      }
    }

    if (active.length === 1 && active[0].status === Config.VOCABULARY.STATUS.CONFIRMED) {
      const confirmed = active[0];
      // CONFIRMED is never released. A missing Calendar identity is a partial
      // external effect and must be reconciled outside patient self-service.
      if (!confirmed.calendar_event_id) {
        return this._blocked('CONFIRMED_CALENDAR_LINK_MISSING',
          'لديك حجز مؤكد ما زال قيد استكمال التحقق. لم يتم إجراء أي تغيير؛ يرجى التواصل مع العيادة.');
      }
      const restored = ConversationRepository.recoverPatientBookingSessionWithinScriptLock(
        phone, Config.VOCABULARY.CONVERSATION_STATE.BOOKED,
        confirmed.slot_id, confirmed.patient_name || conversation.temp_name || ''
      );
      if (!restored.ok) return this._persistenceRetryReply('CONFIRMED_CONVERSATION_SYNC_FAILED');
      return Result.ok({
        reply: 'لديك حجز مؤكد بالفعل. لم يتم إلغاؤه أو تغييره. يمكنك اختيار تغيير الموعد أو إلغاء الموعد.',
        conversationState: Config.VOCABULARY.CONVERSATION_STATE.BOOKED
      });
    }

    if (active.length === 1 && active[0].status === Config.VOCABULARY.STATUS.RESERVED) {
      const reserved = active[0];
      // Never release a patient's unrelated active hold merely because it is
      // the only RESERVED row. The durable Conversation pointer must match;
      // an empty pointer is accepted only for the known WAITING_NAME /
      // WAITING_CONFIRMATION partial-persistence windows.
      if (conversation.slot_id &&
          String(conversation.slot_id) !== String(reserved.slot_id)) {
        return this._blocked('ACTIVE_RESERVATION_POINTER_MISMATCH',
          'توجد حالة حجز لا تتطابق مع جلسة المحادثة. لم يتم إجراء أي تغيير حفاظاً على الموعد.');
      }
      if (!conversation.slot_id &&
          [Config.VOCABULARY.CONVERSATION_STATE.WAITING_NAME,
           Config.VOCABULARY.CONVERSATION_STATE.WAITING_CONFIRMATION].indexOf(state) === -1) {
        return this._blocked('ACTIVE_RESERVATION_WITHOUT_SESSION_POINTER',
          'تعذّر ربط الموعد بجلسة الحجز الحالية. لم يتم إجراء أي تغيير حفاظاً على الموعد.');
      }
      const released = SlotRepository.atomicUpdateWithinScriptLock(reserved.slot_id, function(freshSlot) {
        if (freshSlot.phone !== phone) {
          return Result.fail('SLOT_OWNER_MISMATCH', 'The reservation no longer belongs to the requesting patient');
        }
        if (freshSlot.status !== Config.VOCABULARY.STATUS.RESERVED) {
          return Result.fail('RESERVATION_STATE_CHANGED', 'The reservation is no longer in RESERVED state');
        }
        if (freshSlot.calendar_event_id) {
          return Result.fail('RESERVED_CALENDAR_LINK_PRESENT',
            'A RESERVED slot unexpectedly carries a Calendar event identity');
        }
        const transition = Validators.validateTransition(
          freshSlot.status, Config.VOCABULARY.COMMANDS.CLEANUP_RESERVATION
        );
        if (!transition.ok) return transition;
        return Result.ok({
          status: Config.VOCABULARY.STATUS.FREE,
          phone: '',
          patient_name: '',
          reserved_until: '',
          reserved_until_unix: ''
        });
      });
      if (!released.ok) {
        return this._blocked('RESERVATION_RELEASE_REJECTED',
          'تغيّرت حالة الموعد أثناء التحقق. لم يتم إجراء أي تغيير؛ يرجى المحاولة مجدداً.');
      }
      const verifiedSlot = SlotRepository.findByIdResult(reserved.slot_id);
      if (!verifiedSlot.ok || !verifiedSlot.data ||
          verifiedSlot.data.status !== Config.VOCABULARY.STATUS.FREE || verifiedSlot.data.phone) {
        return this._persistenceRetryReply('AVAILABILITY_RELEASE_VERIFY_FAILED');
      }
    }

    // No active appointment remains, or the patient's own RESERVED hold was
    // just released using the existing CleanupReservation transition.
    // Conversation identity, inbound dedupe, doctor UX and M4-F fields survive.
    const alreadyClean = state === Config.VOCABULARY.CONVERSATION_STATE.MENU_MAIN &&
      !conversation.slot_id && !conversation.temp_name && !reschedulePhase;
    if (alreadyClean) {
      return Result.ok({
        reply: 'جلسة الحجز جاهزة. يمكنك البدء بحجز جديد بإرسال أي رسالة.',
        conversationState: Config.VOCABULARY.CONVERSATION_STATE.MENU_MAIN
      });
    }

    const cleared = ConversationRepository.recoverPatientBookingSessionWithinScriptLock(
      phone, Config.VOCABULARY.CONVERSATION_STATE.MENU_MAIN, '', ''
    );
    if (!cleared.ok) return this._persistenceRetryReply('CONVERSATION_CLEANUP_WRITE_FAILED');
    return Result.ok({
      reply: 'تمت استعادة جلسة الحجز بأمان. يمكنك البدء من جديد بإرسال أي رسالة.',
      conversationState: Config.VOCABULARY.CONVERSATION_STATE.MENU_MAIN
    });
  },

  _checkB6Fence: function(phone) {
    if (typeof AppointmentRepository === 'undefined' || !AppointmentRepository ||
        typeof AppointmentRepository.getB6LifecycleOwnershipWithinScriptLock !== 'function' ||
        typeof AppointmentRepository.getChangeClaimWithinScriptLock !== 'function' ||
        typeof B6LifecycleRepository === 'undefined' || !B6LifecycleRepository ||
        typeof B6LifecycleRepository.queryResult !== 'function') {
      return Result.fail('B6_RECOVERY_GUARD_UNAVAILABLE', 'B6 recovery guard is unavailable');
    }
    const legacyClaim = AppointmentRepository.getChangeClaimWithinScriptLock(phone);
    if (!legacyClaim.ok) return legacyClaim;
    if (legacyClaim.data) {
      return Result.fail('B4_LEGACY_CLAIM_ACTIVE', 'A legacy confirmed-appointment change claim is still present');
    }
    const ownership = AppointmentRepository.getB6LifecycleOwnershipWithinScriptLock(phone);
    if (!ownership.ok) return ownership;
    if (ownership.data) return Result.fail('B6_OWNERSHIP_ACTIVE', 'A B6 lifecycle ownership claim is still present');

    const journal = B6LifecycleRepository.queryResult(function(row) { return row.phone === phone; });
    if (!journal.ok) {
      // B6 creates its journal before lifecycle effects. A genuinely absent
      // sheet means no B6 journal was initialized; all other failures fail closed.
      const message = journal.error && String(journal.error.message || '');
      if (message.indexOf('SHEET_NOT_FOUND: B6_LIFECYCLE') === 0) {
        return Result.ok({ blocking: false, journalAbsent: true });
      }
      return journal;
    }

    const rows = (journal.data || []).slice().sort(function(a, b) {
      return Number(a._rowNumber || 0) - Number(b._rowNumber || 0);
    });
    const latest = rows.length ? rows[rows.length - 1] : null;
    if (!latest) return Result.ok({ blocking: false });
    const lifecycleState = String(latest.lifecycle_state || '');
    const ownershipState = String(latest.ownership_state || '');
    const blockingLifecycle = [
      'ACTIVE_PRE_EFFECT', 'ACTIVE_POST_EFFECT', 'UNRESOLVED',
      'RECOVERY_REQUIRED', 'RELEASE_PENDING'
    ];
    const blockingOwnership = [
      'HELD_ACTIVE', 'HELD_UNRESOLVED', 'HELD_RECOVERY', 'RELEASE_PENDING'
    ];
    if (blockingLifecycle.indexOf(lifecycleState) !== -1 ||
        blockingOwnership.indexOf(ownershipState) !== -1) {
      return Result.fail('B6_LIFECYCLE_UNRESOLVED', 'A B6 lifecycle journal record is unresolved');
    }
    return Result.ok({ blocking: false });
  },

  _hasDisruptionData: function(conversation) {
    if (!conversation) return false;
    const fields = ConversationRepository.DISRUPTION_FIELDS || [
      'disruption_original_slot_id', 'disruption_proposal_slot_id', 'disruption_kind',
      'disruption_created_at_ms', 'disruption_expires_at_ms', 'disruption_proposal_id',
      'disruption_notification_status'
    ];
    return fields.some(function(field) {
      return conversation[field] !== undefined && conversation[field] !== null &&
        String(conversation[field]) !== '';
    });
  },

  _blocked: function(code, reply) {
    return Result.ok({ reply: reply, conversationState: null, recoveryBlocked: true, recoveryCode: code });
  },

  _logPartialRecovery: function(code) {
    try {
      if (typeof LogRepository === 'undefined' || !LogRepository ||
          typeof LogRepository.write !== 'function') return;
      LogRepository.write({
        timestamp: Clock.now(),
        command: 'PATIENT_BOOKING_RECOVERY_PARTIAL',
        phone: '',
        slotId: '',
        stage: 'PERSISTENCE',
        success: false,
        durationMs: null,
        error: JSON.stringify({ code: String(code || 'RECOVERY_PERSISTENCE_UNKNOWN') })
      });
    } catch (e) {
      // Do not replace the safe retry response with a logging failure.
    }
  },

  _persistenceRetryReply: function(code) {
    return Result.ok({
      reply: 'لم تكتمل استعادة الجلسة بالكامل. لم يتم فقدان حجز مؤكد. يرجى الضغط على زر إعادة بدء الحجز مرة أخرى.',
      conversationState: null,
      partialRecovery: true,
      partialRecoveryCode: code || 'RECOVERY_PERSISTENCE_UNKNOWN',
      deliveryOptions: {
        interactiveButtons: [{ id: this.BUTTON_ID, title: this.BUTTON_TITLE }]
      }
    });
  }
};
