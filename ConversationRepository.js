/**
 * ═══════════════════════════════════════
 * CONTRACT — ConversationRepository
 * ═══════════════════════════════════════
 * يضمن:
 * - إيجاد محادثة، وبدء محادثة جديدة، والانتقال بين حالاتها عبر عمليات
 *   محددة الاسم والمعنى (startNew, moveToWaitingName...) بحيث لا يحتاج
 *   المستدعي معرفة أسماء الحقول الداخلية (temp_name, slot_id, updated_at).
 * لا يضمن:
 * - صحة انتقال الحالة — StateMachine الخاصة بالمحادثة (إن وُجدت مستقبلاً)
 *   ليست هنا ولا حاجة لها في v1.
 *
 * ── تعديل بقرار مراجعة معمارية من المشرف ──
 * سابقاً كان BookingService يبني كائن الحقول بنفسه (temp_name, slot_id,
 * updated_at) ويمرره لـ updateState() العامة. هذا كان يخالف CAS-003
 * لأن أي تغيير في بنية ورقة Conversations كان سيفرض تعديل BookingService.
 * الآن BookingService يطلب "انتقل إلى WAITING_NAME" فقط، ولا يعرف كيف
 * يُخزَّن ذلك فعلياً.
 */
const ConversationRepository = {

  findByPhone(phone) {
    return GoogleSheets.findRowByColumn(
      Config.VOCABULARY.SHEETS.CONVERSATIONS, 'phone', phone
    );
  },

  /** @returns {Object} السجل المُنشأ */
  startNew(phone) {
    const record = {
      conversation_id: IdGenerator.generateConversationId(),
      phone: phone,
      state: Config.VOCABULARY.CONVERSATION_STATE.MENU_MAIN,
      temp_name: '',
      slot_id: '',
      updated_at: Clock.now(),
      last_inbound_at_ms: '',
      last_inbound_message_id: ''
    };
    GoogleSheets.appendRow(Config.VOCABULARY.SHEETS.CONVERSATIONS, record);
    return record;
  },

  moveToWaitingName(phone) {
    return this._updateState(phone, Config.VOCABULARY.CONVERSATION_STATE.WAITING_NAME, {});
  },

  /**
   * @param {string} phone
   * @param {string} patientName
   * @param {string} slotId
   */
  moveToWaitingConfirmation(phone, patientName, slotId) {
    return this._updateState(phone, Config.VOCABULARY.CONVERSATION_STATE.WAITING_CONFIRMATION, {
      temp_name: patientName,
      slot_id: slotId
    });
  },

  moveToBooked(phone) {
    return this._updateState(phone, Config.VOCABULARY.CONVERSATION_STATE.BOOKED, {});
  },

  /** إعادة ضبط كاملة عند حدوث خطأ أو حالة غير معروفة */
  resetToMenuMain(phone) {
    return this._updateState(phone, Config.VOCABULARY.CONVERSATION_STATE.MENU_MAIN, {
      temp_name: '',
      slot_id: ''
    });
  },

  /**
   * Clear the patient's transient booking, rescheduling and disruption
   * interaction fields. Optional workflow columns are cleared when present;
   * they are not allowed to block a restart. B6/B4 journals, doctor UX and
   * inbound idempotency metadata are deliberately preserved.
   */
  resetPatientBookingSessionWithinScriptLock(phone, nextState, slotId, patientName) {
    const allowed = [
      Config.VOCABULARY.CONVERSATION_STATE.MENU_MAIN,
      Config.VOCABULARY.CONVERSATION_STATE.BOOKED
    ];
    if (typeof phone !== 'string' || !phone.trim() || allowed.indexOf(nextState) === -1) {
      return Result.fail('INVALID_BOOKING_RESTART', 'A normalized phone and patient state are required');
    }
    try {
      const headers = GoogleSheets.getHeaders(Config.VOCABULARY.SHEETS.CONVERSATIONS);
      const required = ['phone', 'state', 'temp_name', 'slot_id', 'updated_at'];
      const missing = required.filter(function(field) { return headers.indexOf(field) === -1; });
      if (missing.length) return Result.fail('BOOKING_RESTART_SCHEMA_MISSING',
        'Conversations is missing core columns: ' + missing.join(', '), { missing: missing });
      const existing = this.findByPhone(phone);
      if (!existing) return Result.fail('CONVERSATION_NOT_FOUND', 'Conversation row not found');
      const transient = (this.RESCHEDULE_FIELDS || []).concat(this.DISRUPTION_FIELDS || []);
      const fields = {
        state: nextState,
        temp_name: nextState === Config.VOCABULARY.CONVERSATION_STATE.BOOKED ? String(patientName || '') : '',
        slot_id: nextState === Config.VOCABULARY.CONVERSATION_STATE.BOOKED ? String(slotId || '') : '',
        updated_at: Clock.now()
      };
      transient.forEach(function(field) {
        if (headers.indexOf(field) !== -1) fields[field] = '';
      });
      const updated = GoogleSheets.updateRowByColumn(
        Config.VOCABULARY.SHEETS.CONVERSATIONS, 'phone', phone, fields
      );
      if (!updated) return Result.fail('BOOKING_RESTART_WRITE_FAILED', 'Conversation row was not updated');
      const verified = this.findByPhone(phone);
      if (!verified || verified.state !== nextState ||
          String(verified.temp_name || '') !== String(fields.temp_name) ||
          String(verified.slot_id || '') !== String(fields.slot_id)) {
        return Result.fail('BOOKING_RESTART_PERSISTENCE_FAILED', 'Restart state was not persisted');
      }
      for (let i = 0; i < transient.length; i++) {
        const field = transient[i];
        if (headers.indexOf(field) !== -1 && String(verified[field] || '') !== '') {
          return Result.fail('BOOKING_RESTART_PERSISTENCE_FAILED',
            'A patient workflow field remained after restart', { field: field });
        }
      }
      return Result.ok({ phone: phone, state: nextState, slotId: fields.slot_id });
    } catch (e) {
      return Result.fail('BOOKING_RESTART_WRITE_FAILED', e.message, e.stack);
    }
  },

  /**
   * ADR-017 preflight: prove that a field-scoped recovery can be persisted
   * before the caller releases any RESERVED appointment.
   */
  validatePatientBookingRecoveryWithinScriptLock(phone) {
    try {
      const headers = GoogleSheets.getHeaders(Config.VOCABULARY.SHEETS.CONVERSATIONS);
      const required = ['phone', 'state', 'temp_name', 'slot_id', 'updated_at'];
      const missingBase = required.filter(function(field) { return headers.indexOf(field) === -1; });
      if (missingBase.length) {
        return Result.fail('BOOKING_RECOVERY_SCHEMA_MISSING',
          'Conversations is missing required booking fields: ' + missingBase.join(', '));
      }
      const existing = this.findByPhone(phone);
      if (!existing) return Result.ok({ exists: false, conversation: null });
      if (existing.state === 'RESCHEDULE_PROCESSING' ||
          existing.reschedule_phase === 'RESCHEDULE_PROCESSING') {
        return Result.fail('BOOKING_RECOVERY_OPERATION_ACTIVE',
          'A durable rescheduling operation cannot be cleared by patient recovery');
      }
      const fields = this.RESCHEDULE_FIELDS || [];
      const present = fields.filter(function(field) { return headers.indexOf(field) !== -1; });
      const hasData = fields.some(function(field) {
        return existing[field] !== undefined && existing[field] !== null && String(existing[field]) !== '';
      });
      const isRescheduleState = (this.RESCHEDULE_STATES || []).indexOf(existing.state) !== -1;
      if ((hasData || isRescheduleState) && present.length !== fields.length) {
        return Result.fail('RESCHEDULE_SCHEMA_MISSING',
          'A rescheduling session exists but its complete persisted schema is unavailable');
      }
      return Result.ok({ exists: true, conversation: existing });
    } catch (e) {
      return Result.fail('BOOKING_RECOVERY_READ_FAILED', e.message, e.stack);
    }
  },

  /**
   * ADR-017: persist a patient booking recovery while the caller owns the
   * global ScriptLock through SlotRepository.runBookingRecoveryExclusive().
   * Only generic booking fields and a complete, non-processing reschedule
   * session are cleared. Conversation identity, inbound dedupe, doctor UX,
   * M4-F disruption data, and all unrelated columns are preserved.
   */
  recoverPatientBookingSessionWithinScriptLock(phone, nextState, slotId, patientName) {
    const allowedStates = [Config.VOCABULARY.CONVERSATION_STATE.MENU_MAIN, Config.VOCABULARY.CONVERSATION_STATE.BOOKED];
    if (typeof phone !== 'string' || !phone.trim() || allowedStates.indexOf(nextState) === -1) {
      return Result.fail('INVALID_BOOKING_RECOVERY', 'A normalized phone and safe patient state are required');
    }
    try {
      const headers = GoogleSheets.getHeaders(Config.VOCABULARY.SHEETS.CONVERSATIONS);
      const required = ['phone', 'state', 'temp_name', 'slot_id', 'updated_at'];
      const missingBase = required.filter(function(field) { return headers.indexOf(field) === -1; });
      if (missingBase.length) return Result.fail('BOOKING_RECOVERY_SCHEMA_MISSING', 'Conversations is missing required booking fields: ' + missingBase.join(', '));
      const existing = this.findByPhone(phone);
      if (!existing) return Result.fail('CONVERSATION_NOT_FOUND', 'Conversation row not found during booking recovery');
      if (existing.state === 'RESCHEDULE_PROCESSING' || existing.reschedule_phase === 'RESCHEDULE_PROCESSING') {
        return Result.fail('BOOKING_RECOVERY_OPERATION_ACTIVE', 'A durable rescheduling operation cannot be cleared by patient recovery');
      }
      const rescheduleFields = this.RESCHEDULE_FIELDS || [];
      const presentReschedule = rescheduleFields.filter(function(field) { return headers.indexOf(field) !== -1; });
      const hasRescheduleData = rescheduleFields.some(function(field) {
        return existing[field] !== undefined && existing[field] !== null && String(existing[field]) !== '';
      });
      const isRescheduleState = (this.RESCHEDULE_STATES || []).indexOf(existing.state) !== -1;
      if ((hasRescheduleData || isRescheduleState) && presentReschedule.length !== rescheduleFields.length) {
        return Result.fail('RESCHEDULE_SCHEMA_MISSING', 'A rescheduling session exists but its complete persisted schema is unavailable');
      }
      const fields = {
        state: nextState,
        temp_name: nextState === Config.VOCABULARY.CONVERSATION_STATE.BOOKED ? String(patientName || '') : '',
        slot_id: nextState === Config.VOCABULARY.CONVERSATION_STATE.BOOKED ? String(slotId || '') : '',
        updated_at: Clock.now()
      };
      if (presentReschedule.length === rescheduleFields.length) rescheduleFields.forEach(function(field) { fields[field] = ''; });
      const updated = GoogleSheets.updateRowByColumn(Config.VOCABULARY.SHEETS.CONVERSATIONS, 'phone', phone, fields);
      if (!updated) return Result.fail('BOOKING_RECOVERY_WRITE_FAILED', 'Conversation row could not be updated during booking recovery');
      const verified = this.findByPhone(phone);
      if (!verified || verified.state !== nextState || String(verified.temp_name || '') !== String(fields.temp_name) || String(verified.slot_id || '') !== String(fields.slot_id)) {
        return Result.fail('BOOKING_RECOVERY_PERSISTENCE_FAILED', 'Booking recovery fields did not persist as requested');
      }
      if (presentReschedule.length === rescheduleFields.length) {
        for (let i = 0; i < rescheduleFields.length; i++) {
          if (String(verified[rescheduleFields[i]] || '') !== '') return Result.fail('BOOKING_RECOVERY_PERSISTENCE_FAILED', 'A rescheduling field remained after recovery', { field: rescheduleFields[i] });
        }
      }
      return Result.ok({ phone: phone, state: nextState, slotId: fields.slot_id });
    } catch (e) {
      return Result.fail('BOOKING_RECOVERY_WRITE_FAILED', e.message, e.stack);
    }
  },

  /**
   * ADR-017: repair a missing Conversation row for an independently proven
   * confirmed appointment. This never creates or changes an Availability row.
   * Caller must hold the booking-recovery ScriptLock.
   */
  restoreBookedSessionWithinScriptLock(phone, slotId, patientName) {
    if (typeof phone !== 'string' || !phone.trim() ||
        typeof slotId !== 'string' || !slotId.trim()) {
      return Result.fail('INVALID_BOOKED_SESSION_REPAIR', 'A normalized phone and confirmed slot ID are required');
    }
    try {
      const sheet = Config.VOCABULARY.SHEETS.CONVERSATIONS;
      const headers = GoogleSheets.getHeaders(sheet);
      const required = ['conversation_id', 'phone', 'state', 'temp_name', 'slot_id', 'updated_at'];
      const missing = required.filter(function(field) { return headers.indexOf(field) === -1; });
      if (missing.length) {
        return Result.fail('BOOKED_SESSION_REPAIR_SCHEMA_MISSING',
          'Conversations is missing required fields: ' + missing.join(', '));
      }

      const existing = this.findByPhone(phone);
      if (existing) {
        return this.recoverPatientBookingSessionWithinScriptLock(
          phone, Config.VOCABULARY.CONVERSATION_STATE.BOOKED, slotId, patientName
        );
      }

      const record = {
        conversation_id: IdGenerator.generateConversationId(),
        phone: phone,
        state: Config.VOCABULARY.CONVERSATION_STATE.BOOKED,
        temp_name: String(patientName || ''),
        slot_id: slotId,
        updated_at: Clock.now()
      };
      if (headers.indexOf('last_inbound_at_ms') !== -1) record.last_inbound_at_ms = '';
      if (headers.indexOf('last_inbound_message_id') !== -1) record.last_inbound_message_id = '';

      GoogleSheets.appendRow(sheet, record);
      const verified = this.findByPhone(phone);
      if (!verified ||
          verified.state !== Config.VOCABULARY.CONVERSATION_STATE.BOOKED ||
          String(verified.slot_id || '') !== slotId ||
          String(verified.temp_name || '') !== String(patientName || '')) {
        return Result.fail('BOOKED_SESSION_REPAIR_VERIFY_FAILED',
          'The restored BOOKED Conversation row could not be verified');
      }
      return Result.ok({ phone: phone, state: verified.state, slotId: verified.slot_id, created: true });
    } catch (e) {
      return Result.fail('BOOKED_SESSION_REPAIR_FAILED', e.message, e.stack);
    }
  },

  /**
   * Persist one named conversation transition and report only verified write
   * completion. GoogleSheets.updateRowByColumn returns false when the target
   * row is absent; it also silently skips unknown fields, so validate the
   * explicit transition columns before issuing the write.
   *
   * @returns {Result} ok({ phone, state }) | fail(...)
   */
  _updateState(phone, newState, extraFields) {
    if (typeof phone !== 'string' || !phone.trim()) {
      return Result.fail('INVALID_CONVERSATION_PHONE', 'A normalized conversation phone is required');
    }
    if (!newState || typeof newState !== 'string') {
      return Result.fail('INVALID_CONVERSATION_STATE', 'A conversation state is required');
    }

    const fields = Object.assign(
      { state: newState, updated_at: Clock.now() },
      extraFields || {}
    );
    try {
      const headers = GoogleSheets.getHeaders(Config.VOCABULARY.SHEETS.CONVERSATIONS);
      const missing = Object.keys(fields).filter(function(field) {
        return headers.indexOf(field) === -1;
      });
      if (missing.length) {
        return Result.fail(
          'CONVERSATION_SCHEMA_MISSING',
          'Conversations sheet is missing transition columns: ' + missing.join(', '),
          { missing: missing }
        );
      }

      const updated = GoogleSheets.updateRowByColumn(
        Config.VOCABULARY.SHEETS.CONVERSATIONS, 'phone', phone, fields
      );
      if (!updated) {
        return Result.fail(
          'CONVERSATION_NOT_FOUND',
          'Conversation row was not found for the requested state transition',
          { phone: phone, state: newState }
        );
      }
      return Result.ok({ phone: phone, state: newState });
    } catch (e) {
      return Result.fail(
        'CONVERSATION_STATE_WRITE_FAILED',
        'Unable to persist conversation state transition',
        { message: e && e.message ? String(e.message) : 'Unknown write failure' }
      );
    }
  },

  INBOUND_MESSAGE_FIELDS: [
    'last_inbound_at_ms',
    'last_inbound_message_id'
  ],

  recordInboundMessage(phone, messageId, timestampMs) {
    const ts = Number(timestampMs);
    if (!isFinite(ts) || ts <= 0 || !messageId) {
      return Result.fail('INVALID_INBOUND_MESSAGE_METADATA', 'Verified inbound message metadata is incomplete');
    }

    return Lock.runExclusive('conversation-inbound:' + phone, function() {
      try {
        const headers = GoogleSheets.getHeaders(Config.VOCABULARY.SHEETS.CONVERSATIONS);
        const missing = ConversationRepository.INBOUND_MESSAGE_FIELDS.filter(function(field) {
          return headers.indexOf(field) === -1;
        });
        if (missing.length > 0) {
          return Result.fail(
            'INBOUND_MESSAGE_SCHEMA_MISSING',
            'Conversations sheet is missing inbound-message metadata columns: ' + missing.join(', '),
            { missing: missing }
          );
        }

        const existing = ConversationRepository.findByPhone(phone);
        if (!existing) {
          return Result.fail('CONVERSATION_NOT_FOUND', 'No Conversation row exists for the verified inbound message phone');
        }

        const existingTs = existing.last_inbound_at_ms === ''
          ? NaN
          : Number(existing.last_inbound_at_ms);

        if (isFinite(existingTs) && existingTs >= ts) {
          return Result.ok({
            phone: phone,
            lastInboundAtMs: existingTs,
            lastInboundMessageId: existing.last_inbound_message_id || null,
            ignoredOlderEvent: existingTs > ts
          });
        }

        const updated = GoogleSheets.updateRowByColumn(
          Config.VOCABULARY.SHEETS.CONVERSATIONS,
          'phone',
          phone,
          {
            last_inbound_at_ms: String(ts),
            last_inbound_message_id: String(messageId)
          }
        );
        if (!updated) {
          return Result.fail('CONVERSATION_NOT_FOUND', 'Conversation row disappeared during inbound metadata update');
        }

        return Result.ok({
          phone: phone,
          lastInboundAtMs: ts,
          lastInboundMessageId: String(messageId),
          ignoredOlderEvent: false
        });
      } catch (e) {
        return Result.fail('INBOUND_MESSAGE_METADATA_WRITE_FAILED', e.message, e.stack);
      }
    }, 5000);
  },

  // ═══════════════════════════════════════════════════════════
  // M4-C Continuation — Doctor Control session (bounded schema)
  // ═══════════════════════════════════════════════════════════
  // قرار المالك: إعادة استخدام Conversations دون repository جديد،
  // مع schema صريح ومحدود — لا JSON blob عام. الحقول أدناه هي كامل
  // مساحة الـdraft المسموح بها؛ أي مفتاح خارجها يُرفض.
  //
  // متطلب نشر: أعمدة DOCTOR_SESSION_FIELDS يجب إضافتها يدويًا إلى
  // ورقة Conversations قبل تفعيل Doctor Control. الدوال أدناه
  // fail-closed عند غياب الأعمدة (لأن البنية التحتية تتجاهل الحقول
  // المجهولة بصمت — raw updateRowByColumn يسقطها).

  DOCTOR_SESSION_FIELDS: [
    'doctor_draft_kind',             // RECURRING | TEMPORARY_CLOSE | TEMPORARY_OPEN | CANCEL_CHANGE
    'doctor_draft_days',             // CSV of semantic day keys (recurring only)
    'doctor_draft_window',           // 'HH:mm-HH:mm' (recurring only)
    'doctor_draft_effective_from',   // 'YYYY-MM-DD' or 'YYYY-MM-DDTHH:mm'
    'doctor_draft_effective_to',     // 'YYYY-MM-DDTHH:mm' (temporary close only)
    'doctor_draft_target_change_id', // cancel only
    'doctor_draft_command_id'        // idempotency identity for preview→commit
  ],

  DOCTOR_UX_SESSION_FIELDS: [
    'doctor_ux_step',
    'doctor_ux_close_mode',
    'doctor_ux_start_date',
    'doctor_ux_start_time',
    'doctor_ux_end_date',
    'doctor_ux_end_time'
  ],

  DOCTOR_STATES: [
    'DOCTOR_MENU',
    'DOCTOR_AWAITING_INPUT',
    'DOCTOR_AWAITING_CONFIRMATION'
  ],

  /**
   * @param {string} phone — normalized doctor phone (actorId)
   * @returns {Result} ok({ exists, state, draft }) | fail(...)
   */
  getDoctorControlSession(phone) {
    const schemaCheck = this._doctorSchemaCheck();
    if (!schemaCheck.ok) return schemaCheck;
    try {
      const row = this.findByPhone(phone);
      if (!row) {
        return Result.ok({ exists: false, state: null, draft: {} });
      }
      const draft = {};
      this.DOCTOR_SESSION_FIELDS.forEach(function(field) {
        const value = row[field];
        draft[field] = value === undefined || value === null ? '' : String(value);
      });
      return Result.ok({ exists: true, state: row.state, draft: draft });
    } catch (e) {
      return Result.fail('DOCTOR_SESSION_READ_FAILED', e.message, e.stack);
    }
  },

  /**
   * يكتب حالة جلسة الطبيب + الـdraft كاملًا (الحقول غير المذكورة تُصفّر
   * — لا بقايا draft قديمة). fail-closed على state أو مفتاح غير معروف.
   * @param {string} phone
   * @param {string} doctorState — أحد DOCTOR_STATES
   * @param {Object} draft — subset of DOCTOR_SESSION_FIELDS
   * @returns {Result}
   */
  /**
   * One coherent doctor UX snapshot: validate the union schema once and read
   * the Conversations row once. The row is retained only for repository-
   * internal read/modify/write operations; public callers receive the DTO.
   */
  _getDoctorControlUxSessionSnapshot(phone) {
    try {
      const headers = GoogleSheets.getHeaders(Config.VOCABULARY.SHEETS.CONVERSATIONS);
      const missingBase = this.DOCTOR_SESSION_FIELDS.filter(function(field) {
        return headers.indexOf(field) === -1;
      });
      if (missingBase.length) {
        return Result.fail(
          'DOCTOR_CONTROL_SCHEMA_MISSING',
          'Conversations sheet is missing doctor session columns: ' + missingBase.join(', '),
          { missing: missingBase }
        );
      }
      const missingUx = this.DOCTOR_UX_SESSION_FIELDS.filter(function(field) {
        return headers.indexOf(field) === -1;
      });
      if (missingUx.length) {
        return Result.fail(
          'DOCTOR_CONTROL_UX_SCHEMA_MISSING',
          'Conversations sheet is missing Doctor UX columns: ' + missingUx.join(', '),
          { missing: missingUx }
        );
      }

      const row = this.findByPhone(phone);
      const draft = {};
      this.DOCTOR_SESSION_FIELDS.concat(this.DOCTOR_UX_SESSION_FIELDS).forEach(function(field) {
        const value = row && row[field];
        draft[field] = value === undefined || value === null ? '' : String(value);
      });
      return Result.ok({
        exists: !!row,
        state: row ? row.state : null,
        draft: draft,
        row: row
      });
    } catch (e) {
      return Result.fail('DOCTOR_SESSION_READ_FAILED', e.message, e.stack);
    }
  },

  getDoctorControlUxSession(phone) {
    return Lock.runExclusive(
      'doctor-session:' + phone,
      function() {
        const snapshot = ConversationRepository._getDoctorControlUxSessionSnapshot(phone);
        if (!snapshot.ok) return snapshot;
        return Result.ok({
          exists: snapshot.data.exists,
          state: snapshot.data.state,
          draft: snapshot.data.draft
        });
      },
      5000
    );
  },

  /**
   * Internal writer. Caller must already hold the shared doctor-session lock
   * and provide the row read inside that same critical section.
   */
  _writeDoctorControlUxSessionUnlocked(phone, doctorState, draft, existingRow) {
    if (this.DOCTOR_STATES.indexOf(doctorState) === -1) {
      return Result.fail('INVALID_DOCTOR_SESSION_STATE', 'Unknown doctor control state: ' + doctorState);
    }
    const input = draft || {};
    const unknown = Object.keys(input).filter(function(key) {
      return ConversationRepository.DOCTOR_SESSION_FIELDS.indexOf(key) === -1 &&
             ConversationRepository.DOCTOR_UX_SESSION_FIELDS.indexOf(key) === -1;
    });
    if (unknown.length) {
      return Result.fail('INVALID_DOCTOR_SESSION_FIELD', 'Doctor UX fields outside the bounded schema: ' + unknown.join(', '));
    }

    const fields = {};
    this.DOCTOR_SESSION_FIELDS.concat(this.DOCTOR_UX_SESSION_FIELDS).forEach(function(field) {
      const value = input[field];
      fields[field] = value === undefined || value === null ? '' : String(value);
    });

    try {
      if (!existingRow) {
        const record = Object.assign({
          conversation_id: IdGenerator.generateConversationId(),
          phone: phone,
          state: doctorState,
          temp_name: '',
          slot_id: '',
          updated_at: Clock.now()
        }, fields);
        GoogleSheets.appendRow(Config.VOCABULARY.SHEETS.CONVERSATIONS, record);
      } else {
        const updated = GoogleSheets.updateRowByColumn(
          Config.VOCABULARY.SHEETS.CONVERSATIONS,
          'phone',
          phone,
          Object.assign({ state: doctorState, updated_at: Clock.now() }, fields)
        );
        if (!updated) {
          return Result.fail(
            'DOCTOR_SESSION_WRITE_FAILED',
            'Conversation row could not be updated for doctor session'
          );
        }
      }

      const verified = this._verifyDoctorSessionPersisted(phone, doctorState, fields);
      if (!verified.ok) return verified;
      return Result.ok(Object.assign({ phone: phone, state: doctorState }, fields));
    } catch (e) {
      return Result.fail('DOCTOR_SESSION_WRITE_FAILED', e.message, e.stack);
    }
  },

  setDoctorControlUxSession(phone, doctorState, draft) {
    return Lock.runExclusive(
      'doctor-session:' + phone,
      function() {
        const snapshot = ConversationRepository._getDoctorControlUxSessionSnapshot(phone);
        if (!snapshot.ok) return snapshot;
        return ConversationRepository._writeDoctorControlUxSessionUnlocked(
          phone, doctorState, draft, snapshot.data.row
        );
      },
      5000
    );
  },

  updateDoctorControlUxSession(phone, doctorState, patch) {
    return Lock.runExclusive(
      'doctor-session:' + phone,
      function() {
        const snapshot = ConversationRepository._getDoctorControlUxSessionSnapshot(phone);
        if (!snapshot.ok) return snapshot;
        const merged = Object.assign({}, snapshot.data.draft || {}, patch || {});
        return ConversationRepository._writeDoctorControlUxSessionUnlocked(
          phone, doctorState, merged, snapshot.data.row
        );
      },
      5000
    );
  },

  setDoctorControlSession(phone, doctorState, draft) {
    return Lock.runExclusive(
      'doctor-session:' + phone,
      function() {
        return ConversationRepository._setDoctorControlSessionUnlocked(phone, doctorState, draft);
      },
      5000
    );
  },

  _setDoctorControlSessionUnlocked(phone, doctorState, draft) {
    if (this.DOCTOR_STATES.indexOf(doctorState) === -1) {
      return Result.fail(
        'INVALID_DOCTOR_SESSION_STATE',
        'Unknown doctor control state: ' + doctorState
      );
    }
    const input = draft || {};
    const unknown = Object.keys(input).filter(function(key) {
      return ConversationRepository.DOCTOR_SESSION_FIELDS.indexOf(key) === -1;
    });
    if (unknown.length) {
      return Result.fail(
        'INVALID_DOCTOR_SESSION_FIELD',
        'Doctor draft fields outside the bounded schema: ' + unknown.join(', ')
      );
    }
    const schemaCheck = this._doctorSchemaCheck();
    if (!schemaCheck.ok) return schemaCheck;

    const fields = {};
    this.DOCTOR_SESSION_FIELDS.forEach(function(field) {
      const value = input[field];
      fields[field] = value === undefined || value === null ? '' : String(value);
    });

    try {
      const existing = this.findByPhone(phone);
      if (!existing) {
        const record = Object.assign({
          conversation_id: IdGenerator.generateConversationId(),
          phone: phone,
          state: doctorState,
          temp_name: '',
          slot_id: '',
          updated_at: Clock.now()
        }, fields);
        GoogleSheets.appendRow(Config.VOCABULARY.SHEETS.CONVERSATIONS, record);
      } else {
        const updated = GoogleSheets.updateRowByColumn(
          Config.VOCABULARY.SHEETS.CONVERSATIONS, 'phone', phone,
          Object.assign({ state: doctorState, updated_at: Clock.now() }, fields)
        );
        if (!updated) {
          return Result.fail(
            'DOCTOR_SESSION_WRITE_FAILED',
            'Conversation row could not be updated for doctor session'
          );
        }
      }
      const verified = this._verifyDoctorSessionPersisted(phone, doctorState, fields);
      if (!verified.ok) return verified;
      return Result.ok(Object.assign({ phone: phone, state: doctorState }, fields));
    } catch (e) {
      return Result.fail('DOCTOR_SESSION_WRITE_FAILED', e.message, e.stack);
    }
  },

  /**
   * fail-closed schema presence check — the raw infrastructure silently
   * drops unknown columns, which would corrupt the preview→commit flow.
   */
  /**
   * Verify the durable Conversations write before reporting success to the
   * interaction layer. appendRow has no return value, and legacy _updateState
   * intentionally ignores updateRowByColumn's boolean result; without this
   * read-back, a missing/failed write can still produce a menu reply while the
   * next inbound message has no persisted state to resume.
   */
  _verifyDoctorSessionPersisted(phone, doctorState, expectedFields) {
    try {
      var row = this.findByPhone(phone);
      if (!row) {
        return Result.fail(
          'DOCTOR_SESSION_PERSISTENCE_FAILED',
          'Doctor session write completed without a readable Conversations row'
        );
      }
      if (row.state !== doctorState) {
        return Result.fail(
          'DOCTOR_SESSION_PERSISTENCE_FAILED',
          'Doctor session state did not persist',
          { expectedState: doctorState, actualState: row.state || null }
        );
      }
      var fields = expectedFields || {};
      var keys = Object.keys(fields);
      for (var i = 0; i < keys.length; i++) {
        var key = keys[i];
        var expected = fields[key] === undefined || fields[key] === null ? '' : String(fields[key]);
        var actual = row[key] === undefined || row[key] === null ? '' : String(row[key]);
        if (actual !== expected) {
          return Result.fail(
            'DOCTOR_SESSION_PERSISTENCE_FAILED',
            'Doctor session field did not persist: ' + key,
            { field: key, expected: expected, actual: actual }
          );
        }
      }
      return Result.ok({ verified: true });
    } catch (e) {
      return Result.fail('DOCTOR_SESSION_PERSISTENCE_FAILED', e.message, e.stack);
    }
  },

  _doctorUxSchemaCheck() {
    try {
      var headers = GoogleSheets.getHeaders(Config.VOCABULARY.SHEETS.CONVERSATIONS);
      var missing = this.DOCTOR_UX_SESSION_FIELDS.filter(function(field) {
        return headers.indexOf(field) === -1;
      });
      if (missing.length) return Result.fail('DOCTOR_CONTROL_UX_SCHEMA_MISSING', 'Conversations sheet is missing Doctor UX columns: ' + missing.join(', '));
      return Result.ok(true);
    } catch (e) {
      return Result.fail('DOCTOR_SESSION_READ_FAILED', e.message, e.stack);
    }
  },

  _doctorSchemaCheck() {
    try {
      const headers = GoogleSheets.getHeaders(Config.VOCABULARY.SHEETS.CONVERSATIONS);
      const missing = this.DOCTOR_SESSION_FIELDS.filter(function(field) {
        return headers.indexOf(field) === -1;
      });
      if (missing.length) {
        return Result.fail(
          'DOCTOR_CONTROL_SCHEMA_MISSING',
          'Conversations sheet is missing doctor session columns: ' + missing.join(', ')
        );
      }
      return Result.ok(true);
    } catch (e) {
      return Result.fail('DOCTOR_SESSION_READ_FAILED', e.message, e.stack);
    }
  },

  // ═══════════════════════════════════════════════════════════
  // PATIENT-RESCHEDULING-INTERACTIVE-v1 — bounded patient session
  // ═══════════════════════════════════════════════════════════
  // Explicit Conversations columns only. No transcript or generic JSON blob.
  // Deployment remains gated on manually provisioning these columns.
  RESCHEDULE_FIELDS: [
    'reschedule_phase',
    'reschedule_source_slot_id',
    'reschedule_source_status',
    'reschedule_search_mode',
    'reschedule_selected_date',
    'reschedule_selected_slot_id',
    'reschedule_candidate_ids',
    'reschedule_page',
    'reschedule_started_at',
    'reschedule_expires_at',
    'reschedule_operation_id'
  ],

  RESCHEDULE_STATES: [
    'RESCHEDULE_MENU',
    'RESCHEDULE_DATE_SELECTION',
    'RESCHEDULE_BUS_SELECTION',
    'RESCHEDULE_CONFIRMATION',
    'RESCHEDULE_PROCESSING'
  ],

  RESCHEDULE_SOURCE_STATUSES: ['RESERVED', 'CONFIRMED'],

  /** @returns {Result} internal snapshot including row for locked repository operations */
  _getPatientRescheduleSessionSnapshot(phone) {
    const schema = this._rescheduleSchemaCheck();
    if (!schema.ok) return schema;
    try {
      const row = this.findByPhone(phone);
      if (!row) return Result.ok({ exists: false, state: null, session: null, row: null });
      const session = {};
      this.RESCHEDULE_FIELDS.forEach(function(field) {
        const value = row[field];
        session[field] = value === undefined || value === null ? '' : String(value);
      });
      if (this.RESCHEDULE_STATES.indexOf(session.reschedule_phase) !== -1 &&
          row.state !== session.reschedule_phase) {
        return Result.fail('RESCHEDULE_SESSION_STATE_MISMATCH',
          'Conversation state does not match the persisted rescheduling phase');
      }
      return Result.ok({ exists: true, state: row.state, session: session, row: row });
    } catch (e) {
      return Result.fail('RESCHEDULE_SESSION_READ_FAILED', e.message, e.stack);
    }
  },

  /** @returns {Result} ok({exists,state,session}) | fail(...) */
  getPatientRescheduleSession(phone) {
    const snapshot = this._getPatientRescheduleSessionSnapshot(phone);
    if (!snapshot.ok) return snapshot;
    return Result.ok({
      exists: snapshot.data.exists,
      state: snapshot.data.state,
      session: snapshot.data.session
    });
  },

  /**
   * Replaces the complete bounded session under the script lock.
   * Candidate IDs are encoded only in their dedicated bounded column.
   */
  _preparePatientRescheduleSession(phase, input, schemaAlreadyValidated) {
    if (this.RESCHEDULE_STATES.indexOf(phase) === -1) {
      return Result.fail('INVALID_RESCHEDULE_PHASE', 'Unknown patient rescheduling phase: ' + String(phase));
    }
    const draft = input || {};
    const allowed = this.RESCHEDULE_FIELDS.filter(function(field) { return field !== 'reschedule_phase'; });
    const unknown = Object.keys(draft).filter(function(key) { return allowed.indexOf(key) === -1; });
    if (unknown.length) return Result.fail('INVALID_RESCHEDULE_FIELD',
      'Rescheduling fields outside the bounded schema: ' + unknown.join(', '));

    const sourceId = String(draft.reschedule_source_slot_id || '');
    const sourceStatus = String(draft.reschedule_source_status || '');
    const startedAt = Number(draft.reschedule_started_at);
    const expiresAt = Number(draft.reschedule_expires_at);
    const operationId = String(draft.reschedule_operation_id || '');
    if (!sourceId || this.RESCHEDULE_SOURCE_STATUSES.indexOf(sourceStatus) === -1 ||
        !isFinite(startedAt) || startedAt <= 0 || !isFinite(expiresAt) ||
        expiresAt <= startedAt || !operationId) {
      return Result.fail('INVALID_RESCHEDULE_SESSION',
        'Rescheduling session requires source identity/status, valid start/expiry timestamps, and operation ID');
    }
    if (draft.reschedule_page !== undefined &&
        (!Number.isInteger(Number(draft.reschedule_page)) || Number(draft.reschedule_page) < 0 ||
         Number(draft.reschedule_page) > 10000)) {
      return Result.fail('INVALID_RESCHEDULE_PAGE', 'Rescheduling page must be an integer from 0 to 10000');
    }
    if (draft.reschedule_candidate_ids !== undefined &&
        (!Array.isArray(draft.reschedule_candidate_ids) || draft.reschedule_candidate_ids.length > 10)) {
      return Result.fail('INVALID_RESCHEDULE_CANDIDATES', 'Candidate IDs must be an array of at most ten items');
    }
    const candidateIds = Array.isArray(draft.reschedule_candidate_ids)
      ? draft.reschedule_candidate_ids.map(String) : [];
    if (candidateIds.some(function(id) { return !id; }) ||
        candidateIds.filter(function(id, index) { return candidateIds.indexOf(id) !== index; }).length) {
      return Result.fail('INVALID_RESCHEDULE_CANDIDATES', 'Candidate IDs must be non-empty and unique');
    }
    if (draft.reschedule_selected_slot_id &&
        candidateIds.indexOf(String(draft.reschedule_selected_slot_id)) === -1) {
      return Result.fail('INVALID_RESCHEDULE_SELECTION',
        'Selected slot must belong to the persisted candidate set');
    }

    if (schemaAlreadyValidated !== true) {
      const schema = this._rescheduleSchemaCheck();
      if (!schema.ok) return schema;
    }
    const fields = {};
    this.RESCHEDULE_FIELDS.forEach(function(field) {
      if (field === 'reschedule_phase') return;
      const value = draft[field];
      fields[field] = field === 'reschedule_candidate_ids'
        ? JSON.stringify(candidateIds)
        : (value === undefined || value === null ? '' : String(value));
    });
    fields.reschedule_phase = phase;
    return Result.ok({ fields: fields });
  },

  _persistPatientRescheduleSessionUnlocked(phone, phase, fields, existingRow) {
    try {
      const existing = existingRow === undefined ? this.findByPhone(phone) : existingRow;
      if (!existing) return Result.fail('CONVERSATION_NOT_FOUND',
        'Patient conversation must exist before rescheduling session can be persisted');
      const updated = GoogleSheets.updateRowByColumn(
        Config.VOCABULARY.SHEETS.CONVERSATIONS, 'phone', phone,
        Object.assign({ state: phase, updated_at: Clock.now() }, fields)
      );
      if (!updated) return Result.fail('RESCHEDULE_SESSION_WRITE_FAILED',
        'Conversation row could not be updated for rescheduling session');
      const verified = this._verifyRescheduleSessionPersisted(phone, phase, fields);
      if (!verified.ok) return verified;
      const resultSession = Object.assign({}, fields);
      resultSession.reschedule_candidate_ids = JSON.parse(resultSession.reschedule_candidate_ids || '[]');
      return Result.ok({ phone: phone, state: phase, session: resultSession });
    } catch (e) {
      return Result.fail('RESCHEDULE_SESSION_WRITE_FAILED', e.message, e.stack);
    }
  },

  setPatientRescheduleSession(phone, phase, input) {
    const prepared = this._preparePatientRescheduleSession(phase, input);
    if (!prepared.ok) return prepared;
    return Lock.runExclusive('patient-reschedule:' + phone, function() {
      return ConversationRepository._persistPatientRescheduleSessionUnlocked(
        phone, phase, prepared.data.fields
      );
    }, 5000);
  },

  updatePatientRescheduleSession(phone, phase, patch) {
    return Lock.runExclusive('patient-reschedule:' + phone, function() {
      // The fresh row and schema were already read under this lock. Reuse that
      // exact snapshot for merge and write targeting instead of re-reading the
      // same phone row and schema in the same critical section.
      const current = ConversationRepository._getPatientRescheduleSessionSnapshot(phone);
      if (!current.ok) return current;
      if (!current.data.exists || !current.data.session) {
        return Result.fail('RESCHEDULE_SESSION_NOT_FOUND', 'No active patient rescheduling session exists');
      }
      const existing = current.data.session;
      let candidateIds = [];
      try {
        candidateIds = existing.reschedule_candidate_ids
          ? JSON.parse(existing.reschedule_candidate_ids) : [];
      } catch (e) {
        return Result.fail('RESCHEDULE_SESSION_CORRUPT', 'Persisted candidate ID list is invalid');
      }
      const merged = Object.assign({}, existing, {
        reschedule_candidate_ids: candidateIds
      }, patch || {});
      delete merged.reschedule_phase;
      const prepared = ConversationRepository._preparePatientRescheduleSession(phase, merged, true);
      if (!prepared.ok) return prepared;
      return ConversationRepository._persistPatientRescheduleSessionUnlocked(
        phone, phase, prepared.data.fields, current.data.row
      );
    }, 5000);
  },

  clearPatientRescheduleSession(phone, nextState) {
    const ordinaryStates = [
      Config.VOCABULARY.CONVERSATION_STATE.MENU_MAIN,
      Config.VOCABULARY.CONVERSATION_STATE.WAITING_NAME,
      Config.VOCABULARY.CONVERSATION_STATE.WAITING_CONFIRMATION,
      Config.VOCABULARY.CONVERSATION_STATE.BOOKED
    ];
    if (ordinaryStates.indexOf(nextState) === -1) {
      return Result.fail('INVALID_RESCHEDULE_CLEAR_STATE',
        'Rescheduling session may only clear to an ordinary patient state');
    }
    const schema = this._rescheduleSchemaCheck();
    if (!schema.ok) return schema;
    const fields = {};
    this.RESCHEDULE_FIELDS.forEach(function(field) { fields[field] = ''; });
    return Lock.runExclusive('patient-reschedule:' + phone, function() {
      try {
        const existing = ConversationRepository.findByPhone(phone);
        if (!existing) return Result.fail('CONVERSATION_NOT_FOUND', 'Conversation row not found');
        const updated = GoogleSheets.updateRowByColumn(
          Config.VOCABULARY.SHEETS.CONVERSATIONS, 'phone', phone,
          Object.assign({ state: nextState, updated_at: Clock.now() }, fields)
        );
        if (!updated) return Result.fail('RESCHEDULE_SESSION_WRITE_FAILED',
          'Conversation row could not be updated while clearing rescheduling session');
        const verified = ConversationRepository._verifyRescheduleSessionPersisted(phone, nextState, fields);
        if (!verified.ok) return verified;
        return Result.ok({ phone: phone, state: nextState, cleared: true });
      } catch (e) {
        return Result.fail('RESCHEDULE_SESSION_WRITE_FAILED', e.message, e.stack);
      }
    }, 5000);
  },

  _verifyRescheduleSessionPersisted(phone, expectedState, expectedFields) {
    try {
      const row = this.findByPhone(phone);
      if (!row || row.state !== expectedState) {
        return Result.fail('RESCHEDULE_SESSION_PERSISTENCE_FAILED',
          'Rescheduling session state did not persist');
      }
      const fields = expectedFields || {};
      const keys = Object.keys(fields);
      for (let i = 0; i < keys.length; i++) {
        const key = keys[i];
        const expected = fields[key] === undefined || fields[key] === null ? '' : String(fields[key]);
        const actual = row[key] === undefined || row[key] === null ? '' : String(row[key]);
        if (actual !== expected) {
          return Result.fail('RESCHEDULE_SESSION_PERSISTENCE_FAILED',
            'Rescheduling session field did not persist: ' + key,
            { field: key, expected: expected, actual: actual });
        }
      }
      return Result.ok({ verified: true });
    } catch (e) {
      return Result.fail('RESCHEDULE_SESSION_PERSISTENCE_FAILED', e.message, e.stack);
    }
  },

  _rescheduleSchemaCheck() {
    try {
      const headers = GoogleSheets.getHeaders(Config.VOCABULARY.SHEETS.CONVERSATIONS);
      const missing = this.RESCHEDULE_FIELDS.filter(function(field) {
        return headers.indexOf(field) === -1;
      });
      if (missing.length) {
        return Result.fail('RESCHEDULE_SCHEMA_MISSING',
          'Conversations sheet is missing patient rescheduling columns: ' + missing.join(', '),
          { missing: missing });
      }
      return Result.ok(true);
    } catch (e) {
      return Result.fail('RESCHEDULE_SESSION_READ_FAILED', e.message, e.stack);
    }
  },

  // ═══════════════════════════════════════════════════════════
  // M4-F — Patient Disruption proposal session (bounded schema)
  // ═══════════════════════════════════════════════════════════
  // Same design contract as the doctor session above: the Conversations sheet
  // is reused, the field set is explicit and closed, and the repository FAILS
  // CLOSED when the required columns are absent — because the infrastructure
  // silently drops unknown columns, a raw updateRowByColumn would otherwise
  // persist a proposal that can never be read back.
  //
  // No generic JSON blob, no transcript, no raw Calendar identifier, no
  // unbounded metadata. The proposal is self-contained so a later inbound
  // message can resume the flow without reconstructing state from logs.
  //
  // Deployment prerequisite: the owner must provision these columns in the
  // Conversations sheet before operational activation. No automatic
  // production migration is part of M4-F (Closure Addendum §9).

  DISRUPTION_FIELDS: [
    'disruption_original_slot_id',
    'disruption_proposal_slot_id',
    'disruption_kind',
    'disruption_created_at_ms',
    'disruption_expires_at_ms',
    'disruption_proposal_id',
    'disruption_notification_status'
  ],

  DISRUPTION_KINDS: ['CONFIRMED', 'RESERVED'],

  DISRUPTION_NOTIFICATION_STATUSES: ['PENDING', 'SENT', 'FAILED'],

  /** Ordinary patient states a cleared disruption interaction may return to. */
  DISRUPTION_CLEAR_STATES: [
    Config.VOCABULARY.CONVERSATION_STATE.MENU_MAIN,
    Config.VOCABULARY.CONVERSATION_STATE.WAITING_NAME,
    Config.VOCABULARY.CONVERSATION_STATE.WAITING_CONFIRMATION,
    Config.VOCABULARY.CONVERSATION_STATE.BOOKED
  ],

  /** @returns {boolean} */
  isDisruptionState: function(state) {
    return state === Config.VOCABULARY.CONVERSATION_STATE.WAITING_DISRUPTION_CONFIRMATION;
  },

  /**
   * @param {string} phone — normalized phone
   * @returns {Result} ok({ exists, state, pending, proposal }) | fail(...)
   */
  getDisruptionSession: function(phone) {
    const schemaCheck = this._disruptionSchemaCheck();
    if (!schemaCheck.ok) return schemaCheck;
    try {
      const row = this.findByPhone(phone);
      if (!row) {
        return Result.ok({ exists: false, state: null, pending: false, proposal: null });
      }
      const proposal = {};
      this.DISRUPTION_FIELDS.forEach(function(field) {
        const value = row[field];
        proposal[field] = value === undefined || value === null ? '' : String(value);
      });
      const pending = this.isDisruptionState(row.state) &&
        proposal.disruption_proposal_id !== '';
      return Result.ok({
        exists: true,
        state: row.state,
        pending: pending,
        proposal: proposal
      });
    } catch (e) {
      return Result.fail('DISRUPTION_SESSION_READ_FAILED', e.message, e.stack);
    }
  },

  /**
   * Writes the full bounded proposal — unspecified fields are blanked so no
   * residue of a previous proposal survives — and moves the conversation to
   * WAITING_DISRUPTION_CONFIRMATION.
   *
   * @param {string} phone
   * @param {Object} proposal — subset of DISRUPTION_FIELDS
   * @returns {Result}
   */
  setDisruptionSession: function(phone, proposal) {
    const input = proposal || {};
    const unknown = Object.keys(input).filter(function(key) {
      return ConversationRepository.DISRUPTION_FIELDS.indexOf(key) === -1;
    });
    if (unknown.length) {
      return Result.fail(
        'INVALID_DISRUPTION_FIELD',
        'Disruption proposal fields outside the bounded schema: ' + unknown.join(', ')
      );
    }
    if (this.DISRUPTION_KINDS.indexOf(input.disruption_kind) === -1) {
      return Result.fail(
        'INVALID_DISRUPTION_KIND',
        'Unknown disruption kind: ' + String(input.disruption_kind)
      );
    }
    if (this.DISRUPTION_NOTIFICATION_STATUSES.indexOf(input.disruption_notification_status) === -1) {
      return Result.fail(
        'INVALID_DISRUPTION_NOTIFICATION_STATUS',
        'Unknown disruption notification status: ' + String(input.disruption_notification_status)
      );
    }
    if (!input.disruption_proposal_id) {
      return Result.fail(
        'INVALID_DISRUPTION_PROPOSAL',
        'A disruption proposal requires a durable proposal identity'
      );
    }

    const schemaCheck = this._disruptionSchemaCheck();
    if (!schemaCheck.ok) return schemaCheck;

    const fields = {};
    this.DISRUPTION_FIELDS.forEach(function(field) {
      const value = input[field];
      fields[field] = value === undefined || value === null ? '' : String(value);
    });

    const nextState = Config.VOCABULARY.CONVERSATION_STATE.WAITING_DISRUPTION_CONFIRMATION;
    try {
      const existing = this.findByPhone(phone);
      if (!existing) {
        const record = Object.assign({
          conversation_id: IdGenerator.generateConversationId(),
          phone: phone,
          state: nextState,
          temp_name: '',
          slot_id: '',
          updated_at: Clock.now()
        }, fields);
        GoogleSheets.appendRow(Config.VOCABULARY.SHEETS.CONVERSATIONS, record);
        return Result.ok(Object.assign({ phone: phone, state: nextState }, fields));
      }
      const updateResult = this._updateState(phone, nextState, fields);
      if (!updateResult.ok) {
        return Result.fail(
          'M4F_PROPOSAL_PERSIST_FAILED',
          'Disruption proposal state was not persisted',
          updateResult.error
        );
      }
      return Result.ok(Object.assign({ phone: phone, state: nextState }, fields));
    } catch (e) {
      return Result.fail('M4F_PROPOSAL_PERSIST_FAILED', e.message, e.stack);
    }
  },

  /**
   * Clears the bounded disruption fields and returns the conversation to an
   * ordinary patient state. Called only after the final outcome is durable
   * (confirmation confirmed) or after the proposal target has been released.
   *
   * @param {string} phone
   * @param {string} nextState — one of DISRUPTION_CLEAR_STATES
   * @returns {Result}
   */
  clearDisruptionSession: function(phone, nextState) {
    if (this.DISRUPTION_CLEAR_STATES.indexOf(nextState) === -1) {
      return Result.fail(
        'INVALID_DISRUPTION_CLEAR_STATE',
        'Disruption may only be cleared to an ordinary patient state: ' + String(nextState)
      );
    }
    const schemaCheck = this._disruptionSchemaCheck();
    if (!schemaCheck.ok) return schemaCheck;

    const fields = {};
    this.DISRUPTION_FIELDS.forEach(function(field) {
      fields[field] = '';
    });
    try {
      const updateResult = this._updateState(phone, nextState, fields);
      if (!updateResult.ok) {
        return Result.fail(
          'DISRUPTION_SESSION_WRITE_FAILED',
          'Disruption session could not be cleared',
          updateResult.error
        );
      }
      return Result.ok({ phone: phone, state: nextState, cleared: true });
    } catch (e) {
      return Result.fail('DISRUPTION_SESSION_WRITE_FAILED', e.message, e.stack);
    }
  },

  /**
   * Sweep used by the Scheduler to expire proposals whose window elapsed
   * while the patient never replied.
   *
   * @param {string} state
   * @returns {Result} ok(rows[]) | fail(...)
   */
  findConversationsByState: function(state) {
    const schemaCheck = this._disruptionSchemaCheck();
    if (!schemaCheck.ok) return schemaCheck;
    try {
      const rows = GoogleSheets.queryRows(
        Config.VOCABULARY.SHEETS.CONVERSATIONS,
        function(row) { return row.state === state; }
      );
      return Result.ok(rows);
    } catch (e) {
      return Result.fail('DISRUPTION_SESSION_READ_FAILED', e.message, e.stack);
    }
  },

  /**
   * fail-closed schema presence check. The raw infrastructure silently drops
   * unknown columns, which would make a persisted proposal unreadable and
   * would silently degrade every M4-F guarantee.
   */
  _disruptionSchemaCheck: function() {
    try {
      const headers = GoogleSheets.getHeaders(Config.VOCABULARY.SHEETS.CONVERSATIONS);
      const missing = this.DISRUPTION_FIELDS.filter(function(field) {
        return headers.indexOf(field) === -1;
      });
      if (missing.length) {
        return Result.fail(
          'M4F_SCHEMA_MISSING',
          'Conversations sheet is missing M4-F disruption columns: ' + missing.join(', ')
        );
      }
      return Result.ok(true);
    } catch (e) {
      return Result.fail('DISRUPTION_SESSION_READ_FAILED', e.message, e.stack);
    }
  }
};