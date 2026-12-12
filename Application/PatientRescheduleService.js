/**
 * PATIENT-RESCHEDULING-INTERACTIVE-v1
 *
 * Application boundary for the frozen patient rescheduling contract.
 * The service owns the interaction/session only. Slot eligibility remains
 * in SlotSelection; slot transitions remain guarded by StateMachine through
 * SlotRepository.atomicUpdate; RESERVED finalization reuses BookingService
 * and the existing M4-F release helper; CONFIRMED replacement reuses B6 via
 * ChangeService. No parallel appointment lifecycle or recovery journal.
 */
const PatientRescheduleService = {
  SESSION_TIMEOUT_MINUTES: 30,
  PAGE_SIZE_WHATSAPP: 6,
  PAGE_SIZE_TELEGRAM: 6,
  PAGE_SIZE_DATES: 7,

  INTENTS: [
    'RESCHEDULE_NEAREST', 'RESCHEDULE_THIS_WEEK', 'RESCHEDULE_NEXT_WEEK',
    'RESCHEDULE_CUSTOM_DATE', 'RESCHEDULE_SELECT_DATE', 'RESCHEDULE_SELECT_SLOT',
    'RESCHEDULE_NEXT_PAGE', 'RESCHEDULE_PREVIOUS_PAGE', 'RESCHEDULE_CONFIRM',
    'RESCHEDULE_BACK', 'RESCHEDULE_CANCEL'
  ],

  handleIncomingMessage: function(rawPhone, message, options) {
    const phone = PhoneUtils.normalize(rawPhone);
    const sessionResult = ConversationRepository.getPatientRescheduleSession(phone);
    if (!sessionResult.ok) return sessionResult;
    if (!sessionResult.data.exists || !sessionResult.data.session ||
        !sessionResult.data.session.reschedule_phase) {
      return Result.fail('RESCHEDULE_SESSION_NOT_FOUND',
        'No active patient rescheduling session exists');
    }

    const session = sessionResult.data.session;
    // PROCESSING is a durable in-flight operation, not an expirable browse
    // session. Never clear it on timeout: RESERVED cleanup or B6 may still
    // need the persisted original/target identities to finish safely.
    if (session.reschedule_phase === 'RESCHEDULE_PROCESSING') {
      return this._resumeProcessing(phone, session);
    }
    const now = Clock.now();
    if (!this._isValidSession(session, now)) {
      // Keep the expired browse-session evidence until the shared recovery
      // operation checks the authoritative slot state. Source status alone
      // must not send a patient back to WAITING_CONFIRMATION when the hold is FREE.
      return Result.ok({
        reply: 'انتهت صلاحية جلسة تغيير الموعد. لم يتم تعديل حجزك. يمكنك استعادة حالة الحجز من الزر أدناه.',
        conversationState: session.reschedule_phase,
        deliveryOptions: {
          interactiveButtons: [{
            id: 'HAMZAWE_RECOVER_BOOKING',
            title: 'إعادة بدء الحجز'
          }],
          suppressOneTapNote: true
        }
      });
    }

    const parsed = this._parseIntent(message);
    if (!parsed) return this._invalidReply(session, options);
    if (parsed.intent === 'RESCHEDULE_CANCEL') return this._cancel(phone, session);
    if (parsed.intent === 'RESCHEDULE_BACK') return this._back(phone, session, options);
    if (parsed.intent === 'RESCHEDULE_CONFIRM') return this._confirm(phone, session, options);

    if (session.reschedule_phase === 'RESCHEDULE_MENU') {
      return this._handleMenu(phone, session, parsed, options);
    }
    if (session.reschedule_phase === 'RESCHEDULE_DATE_SELECTION') {
      return this._handleDateSelection(phone, session, parsed, options);
    }
    if (session.reschedule_phase === 'RESCHEDULE_BUS_SELECTION') {
      return this._handleSlotSelection(phone, session, parsed, options);
    }
    if (session.reschedule_phase === 'RESCHEDULE_CONFIRMATION') {
      if (parsed.intent === 'RESCHEDULE_SELECT_SLOT') {
        return this._handleSlotSelection(phone, session, parsed, options);
      }
      return this._invalidReply(session, options);
    }
    return Result.fail('RESCHEDULE_PHASE_INVALID', 'Unsupported rescheduling phase');
  },

  begin: function(rawPhone, sourceStatus, channel) {
    const phone = PhoneUtils.normalize(rawPhone);
    if ([Config.VOCABULARY.STATUS.RESERVED, Config.VOCABULARY.STATUS.CONFIRMED]
        .indexOf(sourceStatus) === -1) {
      return Result.fail('RESCHEDULE_SOURCE_STATUS_INVALID', 'Only RESERVED or CONFIRMED appointments can be rescheduled');
    }
    const sourceRows = sourceStatus === Config.VOCABULARY.STATUS.CONFIRMED
      ? AppointmentRepository.getActiveConfirmedAppointments(phone)
      : SlotRepository.queryResult(function(row) {
          return row.phone === phone && row.status === sourceStatus;
        });
    if (!sourceRows.ok) return sourceRows;
    if (sourceRows.data.length !== 1) {
      if (sourceRows.data.length === 0 &&
          sourceStatus === Config.VOCABULARY.STATUS.RESERVED) {
        // Preserve the existing no-active-reservation response. This is not
        // a second change lifecycle: the legacy boundary returns before any
        // mutation when no RESERVED source exists.
        return ChangeService.changeReservation(phone);
      }
      return Result.ok({
        reply: sourceRows.data.length
          ? 'يوجد أكثر من حجز مطابق لحسابك. يرجى التواصل مع العيادة قبل تغيير الموعد.'
          : 'لم أتمكن من العثور على موعدك الحالي لتغييره.',
        conversationState: sourceStatus === Config.VOCABULARY.STATUS.RESERVED
          ? Config.VOCABULARY.CONVERSATION_STATE.WAITING_CONFIRMATION
          : Config.VOCABULARY.CONVERSATION_STATE.BOOKED
      });
    }
    const original = sourceRows.data[0];

    const existing = ConversationRepository.getPatientRescheduleSession(phone);
    if (!existing.ok) return existing;
    if (existing.data.exists && existing.data.session &&
        existing.data.session.reschedule_phase) {
      return this._menuReply(existing.data.session, channel);
    }
    const expectedConversationState = sourceStatus === Config.VOCABULARY.STATUS.RESERVED
      ? Config.VOCABULARY.CONVERSATION_STATE.WAITING_CONFIRMATION
      : Config.VOCABULARY.CONVERSATION_STATE.BOOKED;
    if (!existing.data.exists || existing.data.state !== expectedConversationState) {
      return Result.fail('RESCHEDULE_SOURCE_STATE_STALE',
        'Conversation state changed before the rescheduling entry was accepted', {
          expectedState: expectedConversationState,
          actualState: existing.data.state || null,
          sourceStatus: sourceStatus
        });
    }

    const now = Clock.now();
    const expires = DateUtils.addMinutes(now, this.SESSION_TIMEOUT_MINUTES);
    const fields = {
      reschedule_source_slot_id: original.slot_id,
      reschedule_source_status: sourceStatus,
      reschedule_search_mode: '',
      reschedule_selected_date: '',
      reschedule_selected_slot_id: '',
      reschedule_candidate_ids: [],
      reschedule_page: 0,
      reschedule_started_at: now.getTime(),
      reschedule_expires_at: expires.getTime(),
      reschedule_operation_id: IdGenerator.generatePatientRescheduleOperationId()
    };
    const saved = ConversationRepository.setPatientRescheduleSession(
      phone, 'RESCHEDULE_MENU', fields
    );
    if (!saved.ok) return saved;
    return this._menuReply(saved.data.session, channel);
  },

  _isValidSession: function(session, now) {
    const expires = Number(session.reschedule_expires_at);
    const started = Number(session.reschedule_started_at);
    return !!session.reschedule_source_slot_id &&
      ['RESERVED', 'CONFIRMED'].indexOf(session.reschedule_source_status) !== -1 &&
      isFinite(started) && started > 0 && isFinite(expires) &&
      expires > now.getTime() && expires > started &&
      !!session.reschedule_operation_id;
  },

  _parseIntent: function(message) {
    const raw = String(message === undefined || message === null ? '' : message).trim();
    if (this.INTENTS.indexOf(raw) !== -1) return { intent: raw };
    if (/^(?:إلغاء|الغاء|cancel)$/i.test(raw)) return { intent: 'RESCHEDULE_CANCEL' };
    if (/^(?:رجوع|عودة|back)$/i.test(raw)) return { intent: 'RESCHEDULE_BACK' };
    if (/^(?:تاريخ مخصص|custom date)$/i.test(raw)) return { intent: 'RESCHEDULE_CUSTOM_DATE' };
    const match = /^(RESCHEDULE_SELECT_SLOT|RESCHEDULE_SELECT_DATE):([A-Za-z0-9_-]{1,100})$/.exec(raw);
    if (match) return { intent: match[1], value: match[2] };
    const date = /^\d{4}-\d{2}-\d{2}$/.test(raw) ? DateUtils.normalizeDate(raw) : null;
    if (date) return { intent: 'RESCHEDULE_SELECT_DATE', value: date };
    return null;
  },

  _handleMenu: function(phone, session, parsed, options) {
    let mode = null;
    if (parsed.intent === 'RESCHEDULE_NEAREST') mode = 'NEAREST';
    if (parsed.intent === 'RESCHEDULE_THIS_WEEK') mode = 'THIS_WEEK';
    if (parsed.intent === 'RESCHEDULE_NEXT_WEEK') mode = 'NEXT_WEEK';
    if (parsed.intent === 'RESCHEDULE_SELECT_DATE') {
      return this._handleDateSelection(phone, session, parsed, options);
    }
    if (parsed.intent === 'RESCHEDULE_CUSTOM_DATE') {
      const saved = ConversationRepository.updatePatientRescheduleSession(
        phone, 'RESCHEDULE_DATE_SELECTION',
        { reschedule_search_mode: 'CUSTOM_DATE', reschedule_selected_date: '',
          reschedule_candidate_ids: [], reschedule_selected_slot_id: '', reschedule_page: 0 }
      );
      if (!saved.ok) return saved;
      return Result.ok({
        reply: 'أرسل التاريخ المطلوب بالصيغة YYYY-MM-DD.',
        conversationState: 'RESCHEDULE_DATE_SELECTION',
        deliveryOptions: this._phaseOptions(saved.data.session, options)
      });
    }
    if (!mode) return this._invalidReply(session, options);
    if (mode === 'THIS_WEEK' || mode === 'NEXT_WEEK') {
      return this._searchDates(phone, session, mode, options, 0);
    }
    return this._search(phone, session, mode, null, 0, options);
  },

  _handleDateSelection: function(phone, session, parsed, options) {
    if (parsed.intent === 'RESCHEDULE_NEXT_PAGE' ||
        parsed.intent === 'RESCHEDULE_PREVIOUS_PAGE') {
      const next = Number(session.reschedule_page) +
        (parsed.intent === 'RESCHEDULE_NEXT_PAGE' ? 1 : -1);
      if (!Number.isInteger(next) || next < 0) return this._invalidReply(session, options);
      return this._searchDates(phone, session, session.reschedule_search_mode, options, next);
    }
    if (parsed.intent !== 'RESCHEDULE_CUSTOM_DATE' &&
        parsed.intent !== 'RESCHEDULE_SELECT_DATE') {
      return this._invalidReply(session, options);
    }
    const date = parsed.value || '';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || DateUtils.normalizeDate(date) !== date) {
      return Result.ok({ reply: 'التاريخ غير صالح. أرسله بصيغة YYYY-MM-DD.', conversationState: 'RESCHEDULE_DATE_SELECTION', deliveryOptions: this._phaseOptions(session, options) });
    }
    const today = DateUtils.formatClinicDate(Clock.now());
    if (!today || date < today) {
      return Result.ok({ reply: 'لا يمكن اختيار تاريخ سابق.', conversationState: 'RESCHEDULE_DATE_SELECTION', deliveryOptions: this._phaseOptions(session, options) });
    }
    if (session.reschedule_search_mode === 'THIS_WEEK' ||
        session.reschedule_search_mode === 'NEXT_WEEK') {
      let dates;
      try { dates = JSON.parse(session.reschedule_candidate_ids || '[]'); }
      catch (e) { return Result.fail('RESCHEDULE_SESSION_CORRUPT', 'Available dates are unreadable'); }
      if (!Array.isArray(dates) || dates.indexOf(date) === -1) {
        return Result.fail('RESCHEDULE_STALE_DATE', 'Selected date is not in the current available-date page');
      }
      return this._search(phone, session, session.reschedule_search_mode, date, 0, options);
    }
    return this._search(phone, session, 'CUSTOM_DATE', date, 0, options);
  },

  _dateRange: function(mode, selectedDate) {
    if (selectedDate) return Result.ok({ date: selectedDate });
    if (mode === 'CUSTOM_DATE') return Result.ok({ date: null });
    if (mode === 'NEAREST') return Result.ok({});
    if (mode === 'THIS_WEEK') return DateUtils.clinicRollingDaysRange(Clock.now(), 7);
    return DateUtils.clinicWeekRange(Clock.now(), 1);
  },

  _search: function(phone, session, mode, selectedDate, page, options) {
    const sourceCheck = this._validateSource(phone, session);
    if (!sourceCheck.ok) return sourceCheck;
    const rangeResult = this._dateRange(mode, selectedDate);
    if (!rangeResult.ok) return rangeResult;
    const range = rangeResult.data;
    const limit = options && options.channel === 'TELEGRAM'
      ? this.PAGE_SIZE_TELEGRAM : this.PAGE_SIZE_WHATSAPP;
    const result = SlotSelection.findBookableCandidates(Object.assign({}, range, {
      limit: limit,
      offset: page * limit,
      excludedSlotIds: [session.reschedule_source_slot_id]
    }));
    if (!result.ok) return result;
    if (!result.data.items.length) {
      if (mode === 'THIS_WEEK' || mode === 'NEXT_WEEK') {
        return this._searchDates(phone, session, mode, options, 0);
      }
      const resetPhase = mode === 'CUSTOM_DATE'
        ? 'RESCHEDULE_DATE_SELECTION' : 'RESCHEDULE_MENU';
      const reset = ConversationRepository.updatePatientRescheduleSession(
        phone, resetPhase,
        {
          reschedule_candidate_ids: [], reschedule_selected_slot_id: '',
          reschedule_selected_date: '', reschedule_page: 0
        }
      );
      if (!reset.ok) return reset;
      return Result.ok({
        reply: mode === 'CUSTOM_DATE'
          ? 'لا توجد مواعيد متاحة في هذا التاريخ. أرسل تاريخاً آخر بصيغة YYYY-MM-DD.'
          : 'لا توجد مواعيد متاحة ضمن هذا الاختيار. اختر طريقة بحث أخرى.',
        conversationState: resetPhase,
        deliveryOptions: this._phaseOptions(reset.data.session, options)
      });
    }
    const ids = result.data.items.map(function(slot) { return String(slot.slot_id); });
    const saved = ConversationRepository.updatePatientRescheduleSession(
      phone, 'RESCHEDULE_BUS_SELECTION',
      {
        reschedule_search_mode: mode,
        reschedule_selected_date: selectedDate || '',
        reschedule_candidate_ids: ids,
        reschedule_page: page,
        reschedule_selected_slot_id: ''
      }
    );
    if (!saved.ok) return saved;
    return this._candidateReply(saved.data.session, result.data, options);
  },

  _searchDates: function(phone, session, mode, options, page) {
    const sourceCheck = this._validateSource(phone, session);
    if (!sourceCheck.ok) return sourceCheck;
    const range = this._dateRange(mode, '');
    if (!range.ok) return range;
    const dates = [];
    let offset = 0;
    let hasMore = true;
    while (hasMore && offset <= 10000) {
      const result = SlotSelection.findBookableCandidates(Object.assign({}, range.data, {
        limit: 10,
        offset: offset,
        excludedSlotIds: [session.reschedule_source_slot_id]
      }));
      if (!result.ok) return result;
      result.data.items.forEach(function(slot) {
        const sortMs = LegacySlotTimeParser.toComparableTime(slot.sort_key);
        const date = sortMs === null
          ? DateUtils.normalizeDate(slot.date)
          : DateUtils.formatClinicDate(DateUtils.fromTimestamp(sortMs));
        if (date && dates.indexOf(date) === -1) dates.push(date);
      });
      hasMore = result.data.hasMore === true;
      offset += 10;
    }
    if (hasMore) {
      return Result.fail('RESCHEDULE_DATE_SCAN_LIMIT',
        'Available-date scan exceeded the bounded candidate horizon');
    }
    if (!dates.length) {
      const reset = ConversationRepository.updatePatientRescheduleSession(
        phone, 'RESCHEDULE_MENU',
        { reschedule_search_mode: '', reschedule_candidate_ids: [],
          reschedule_selected_date: '', reschedule_selected_slot_id: '', reschedule_page: 0 }
      );
      if (!reset.ok) return reset;
      return Result.ok({
        reply: 'لا توجد أيام متاحة ضمن هذه الفترة. اختر طريقة بحث أخرى.',
        conversationState: 'RESCHEDULE_MENU',
        deliveryOptions: this._menuOptions(options)
      });
    }

    const limit = this.PAGE_SIZE_DATES;
    const pageItems = dates.slice(page * limit, page * limit + limit);
    if (!pageItems.length) return this._invalidReply(session, options);
    const saved = ConversationRepository.updatePatientRescheduleSession(
      phone, 'RESCHEDULE_DATE_SELECTION',
      {
        reschedule_search_mode: mode,
        reschedule_selected_date: '',
        reschedule_candidate_ids: pageItems,
        reschedule_page: page
      }
    );
    if (!saved.ok) return saved;
    const rows = pageItems.map(function(date) {
      return { id: 'RESCHEDULE_SELECT_DATE:' + date, title: DateUtils.formatClinicWeekdayDateDisplay(date) };
    });
    if (page > 0) rows.push({ id: 'RESCHEDULE_PREVIOUS_PAGE', title: 'السابق' });
    if ((page + 1) * limit < dates.length) rows.push({ id: 'RESCHEDULE_NEXT_PAGE', title: 'التالي' });
    rows.push({ id: 'RESCHEDULE_BACK', title: 'رجوع' });
    rows.push({ id: 'RESCHEDULE_CANCEL', title: 'إلغاء' });
    return Result.ok({
      reply: 'الأيام المتاحة — اختر اليوم المطلوب:',
      conversationState: 'RESCHEDULE_DATE_SELECTION',
      deliveryOptions: this._deliveryOptions(rows, options)
    });
  },

  _readCurrentCandidatePage: function(session, options) {
    const range = this._dateRange(
      session.reschedule_search_mode,
      session.reschedule_selected_date
    );
    if (!range.ok) return range;
    const limit = options && options.channel === 'TELEGRAM'
      ? this.PAGE_SIZE_TELEGRAM : this.PAGE_SIZE_WHATSAPP;
    return SlotSelection.findBookableCandidates(Object.assign({}, range.data, {
      limit: limit,
      offset: (Number(session.reschedule_page) || 0) * limit,
      excludedSlotIds: [session.reschedule_source_slot_id]
    }));
  },

  _validateSource: function(phone, session) {
    const read = SlotRepository.findByIdResult(session.reschedule_source_slot_id);
    if (!read.ok) return read;
    const source = read.data;
    if (!source || source.phone !== phone ||
        source.status !== session.reschedule_source_status) {
      return Result.fail('RESCHEDULE_SOURCE_STALE',
        'Original appointment no longer matches the persisted rescheduling session');
    }
    return Result.ok({ source: source });
  },

  _handleSlotSelection: function(phone, session, parsed, options) {
    if (parsed.intent === 'RESCHEDULE_NEXT_PAGE' || parsed.intent === 'RESCHEDULE_PREVIOUS_PAGE') {
      const next = Number(session.reschedule_page) +
        (parsed.intent === 'RESCHEDULE_NEXT_PAGE' ? 1 : -1);
      if (!Number.isInteger(next) || next < 0) return this._invalidReply(session, options);
      return this._search(phone, session, session.reschedule_search_mode,
        session.reschedule_selected_date, next, options);
    }
    if (parsed.intent !== 'RESCHEDULE_SELECT_SLOT' || !parsed.value) {
      return this._invalidReply(session, options);
    }
    let ids;
    try { ids = JSON.parse(session.reschedule_candidate_ids || '[]'); }
    catch (e) { return Result.fail('RESCHEDULE_SESSION_CORRUPT', 'Candidate list is unreadable'); }
    const slotId = parsed.value;
    if (ids.indexOf(slotId) === -1) {
      return Result.fail('RESCHEDULE_STALE_SELECTION', 'Selected slot is not in the current page');
    }
    const sourceCheck = this._validateSource(phone, session);
    if (!sourceCheck.ok) return sourceCheck;
    const freshPage = this._readCurrentCandidatePage(session, options);
    if (!freshPage.ok) return freshPage;
    const stillListed = freshPage.data.items.some(function(item) {
      return String(item.slot_id) === slotId;
    });
    if (!stillListed) {
      return Result.fail('RESCHEDULE_STALE_SELECTION',
        'Selected slot is no longer eligible on the current page');
    }
    const read = SlotRepository.findByIdResult(slotId);
    if (!read.ok) return read;
    const slot = read.data;
    if (!slot || slot.status !== Config.VOCABULARY.STATUS.FREE ||
        !SlotRepository.isOperationallyAvailable(slot.is_available)) {
      return Result.fail('RESCHEDULE_STALE_SELECTION', 'Selected slot is no longer available');
    }
    const saved = ConversationRepository.updatePatientRescheduleSession(
      phone, 'RESCHEDULE_CONFIRMATION',
      { reschedule_selected_slot_id: slotId }
    );
    if (!saved.ok) return saved;
    const bus = BusNumberCalculator.fromSlot(slot);
    if (!bus.ok) return bus;
    return Result.ok({
      reply: 'الموعد المختار: ' + DateUtils.formatClinicWeekdayDateDisplay(slot.date) +
        ' — الباص رقم ' + bus.data.busNumber + '\nهل تؤكد تغيير الموعد؟',
      conversationState: 'RESCHEDULE_CONFIRMATION',
      deliveryOptions: this._confirmOptions(options)
    });
  },

  _confirm: function(phone, session, options) {
    if (session.reschedule_phase !== 'RESCHEDULE_CONFIRMATION' ||
        !session.reschedule_selected_slot_id) return this._invalidReply(session, options);
    const current = ConversationRepository.getPatientRescheduleSession(phone);
    if (!current.ok) return current;
    if (!current.data.session ||
        current.data.session.reschedule_operation_id !== session.reschedule_operation_id ||
        current.data.session.reschedule_selected_slot_id !== session.reschedule_selected_slot_id) {
      return Result.fail('RESCHEDULE_CONFLICT', 'Rescheduling session changed before confirmation');
    }
    let persistedCandidateIds;
    try { persistedCandidateIds = JSON.parse(session.reschedule_candidate_ids || '[]'); }
    catch (e) { return Result.fail('RESCHEDULE_SESSION_CORRUPT', 'Candidate list is unreadable'); }
    if (!Array.isArray(persistedCandidateIds) ||
        persistedCandidateIds.indexOf(session.reschedule_selected_slot_id) === -1) {
      return Result.fail('RESCHEDULE_STALE_SELECTION', 'Selected slot is outside the persisted candidate page');
    }
    const sourceResult = SlotRepository.findByIdResult(session.reschedule_source_slot_id);
    if (!sourceResult.ok) return sourceResult;
    const source = sourceResult.data;
    if (!source || source.phone !== phone || source.status !== session.reschedule_source_status) {
      return Result.fail('RESCHEDULE_SOURCE_STALE', 'Original appointment no longer matches the session');
    }
    const freshPage = this._readCurrentCandidatePage(session, options);
    if (!freshPage.ok) return freshPage;
    const selectedStillEligible = freshPage.data.items.some(function(item) {
      return String(item.slot_id) === session.reschedule_selected_slot_id;
    });
    if (!selectedStillEligible) {
      return Result.fail('RESCHEDULE_TARGET_STALE',
        'Selected appointment no longer satisfies the current booking eligibility policy');
    }
    const targetResult = SlotRepository.findByIdResult(session.reschedule_selected_slot_id);
    if (!targetResult.ok) return targetResult;
    const target = targetResult.data;
    if (!target || target.status !== Config.VOCABULARY.STATUS.FREE ||
        !SlotRepository.isOperationallyAvailable(target.is_available)) {
      return Result.fail('RESCHEDULE_TARGET_STALE', 'Selected appointment is no longer available');
    }

    // Enter PROCESSING before the atomic reservation so a concurrent Back
    // or Cancel cannot clear the session in the reservation-to-phase window.
    // If the reservation has no side effects, roll back to CONFIRMATION; the
    // original appointment remains untouched and the patient can retry/back/cancel.
    const processing = ConversationRepository.updatePatientRescheduleSession(
      phone, 'RESCHEDULE_PROCESSING', {}
    );
    if (!processing.ok) return processing;

    if (target.status === Config.VOCABULARY.STATUS.FREE) {
      const reserve = this._reserveSelectedCandidate(phone, source, target.slot_id);
      if (!reserve.ok) {
        const restored = ConversationRepository.updatePatientRescheduleSession(
          phone, 'RESCHEDULE_CONFIRMATION', {}
        );
        if (!restored.ok) {
          return Result.fail('RESCHEDULE_RESERVATION_ROLLBACK_FAILED',
            'Replacement reservation failed and the interaction phase could not be restored',
            { reservationError: reserve.error, restoreError: restored.error });
        }
        return reserve;
      }
    } else if (target.status !== Config.VOCABULARY.STATUS.RESERVED ||
               target.phone !== phone) {
      const restored = ConversationRepository.updatePatientRescheduleSession(
        phone, 'RESCHEDULE_CONFIRMATION', {}
      );
      if (!restored.ok) {
        return Result.fail('RESCHEDULE_RESERVATION_ROLLBACK_FAILED',
          'Replacement ownership check failed and the interaction phase could not be restored',
          { restoreError: restored.error });
      }
      return Result.fail('RESCHEDULE_TARGET_STALE',
        'Selected appointment was claimed before its reservation could be established');
    }

    if (session.reschedule_source_status === Config.VOCABULARY.STATUS.RESERVED) {
      const confirmed = BookingService.confirmReservedSlot(phone, target.slot_id);
      if (!confirmed.ok) return confirmed;
      const cleanup = this._releaseOriginalAfterReplacement(phone, source.slot_id);
      if (!cleanup.ok) return cleanup;
      if (cleanup.data.pending) {
        return this._cleanupPendingReply();
      }
      const cleared = ConversationRepository.clearPatientRescheduleSession(
        phone, Config.VOCABULARY.CONVERSATION_STATE.BOOKED
      );
      if (!cleared.ok) return cleared;
      return Result.ok({
        reply: 'تم تغيير موعدك وتأكيد الموعد الجديد بنجاح.',
        conversationState: Config.VOCABULARY.CONVERSATION_STATE.BOOKED
      });
    }

    const changed = ChangeService.changeConfirmedAppointment(phone, {
      targetSlotId: target.slot_id
    });
    if (!changed.ok) return changed;
    if (!changed.data || changed.data.status !== 'CHANGED') {
      return Result.ok({
        status: changed.data && changed.data.status ? changed.data.status : 'B6_PENDING',
        reply: changed.data && changed.data.reply
          ? changed.data.reply
          : 'يجري B6 التحقق من حالة تغيير الموعد. لم يتم إنهاء جلسة التغيير.',
        conversationState: 'RESCHEDULE_PROCESSING'
      });
    }
    const cleared = ConversationRepository.clearPatientRescheduleSession(
      phone, Config.VOCABULARY.CONVERSATION_STATE.BOOKED
    );
    if (!cleared.ok) return cleared;
    return Result.ok({
      reply: changed.data.reply,
      conversationState: Config.VOCABULARY.CONVERSATION_STATE.BOOKED
    });
  },

  _releaseOriginalAfterReplacement: function(phone, sourceSlotId) {
    const released = PatientDisruptionService._releaseOriginalReservation(phone, sourceSlotId);
    if (!released.ok) {
      // The replacement is already confirmed. Keep the persisted PROCESSING
      // session as the existing retry anchor; do not clear evidence of the
      // still-unverified original cleanup.
      return Result.ok({ pending: true, cause: released.error });
    }
    const fresh = SlotRepository.findByIdResult(sourceSlotId);
    if (!fresh.ok) return Result.ok({ pending: true, cause: fresh.error });
    const original = fresh.data;
    if (original && original.status === Config.VOCABULARY.STATUS.FREE && !original.phone) {
      return Result.ok({ pending: false, released: true });
    }
    if (original && original.phone === phone &&
        original.status === Config.VOCABULARY.STATUS.RESERVED) {
      return Result.ok({ pending: true, cause: 'ORIGINAL_STILL_RESERVED' });
    }
    return Result.fail('RESCHEDULE_ORIGINAL_STATE_UNRESOLVED',
      'Replacement is confirmed but the original appointment state is not safely releasable');
  },

  _cleanupPendingReply: function() {
    return Result.ok({
      reply: 'تم تأكيد الموعد البديل بنجاح، لكن تحرير الموعد السابق ما زال قيد المعالجة. لا تحاول إنشاء حجز آخر؛ سيُعاد التحقق من التحرير عند وصول رسالة لاحقة.',
      conversationState: 'RESCHEDULE_PROCESSING',
      cleanupPending: true,
      status: 'CLEANUP_PENDING'
    });
  },

  _resumeProcessing: function(phone, session) {
    const targetResult = SlotRepository.findByIdResult(session.reschedule_selected_slot_id);
    if (!targetResult.ok) return targetResult;
    const sourceResult = SlotRepository.findByIdResult(session.reschedule_source_slot_id);
    if (!sourceResult.ok) return sourceResult;
    const target = targetResult.data;
    const source = sourceResult.data;
    if (!target || !source) {
      return Result.fail('RESCHEDULE_PROCESSING_STATE_UNRESOLVED',
        'The original or selected replacement slot no longer exists');
    }

    // Durable terminal proof after a response/session-write interruption:
    // replacement CONFIRMED with its Calendar event, original FREE. For the
    // CONFIRMED path, these are the terminal effects proven by B6; no parallel
    // journal or cleanup path is introduced here.
    if (target.status === Config.VOCABULARY.STATUS.CONFIRMED &&
        target.calendar_event_id &&
        source.status === Config.VOCABULARY.STATUS.FREE &&
        !source.phone) {
      const clearedTerminal = ConversationRepository.clearPatientRescheduleSession(
        phone, Config.VOCABULARY.CONVERSATION_STATE.BOOKED
      );
      if (!clearedTerminal.ok) return clearedTerminal;
      return Result.ok({
        reply: 'تم تغيير موعدك وتأكيد الموعد الجديد بنجاح.',
        conversationState: Config.VOCABULARY.CONVERSATION_STATE.BOOKED
      });
    }

    const originalAlreadyReleased =
      session.reschedule_source_status === Config.VOCABULARY.STATUS.RESERVED &&
      source.status === Config.VOCABULARY.STATUS.FREE && !source.phone;
    if (source.phone !== phone && !originalAlreadyReleased) {
      return Result.fail('RESCHEDULE_PROCESSING_STATE_UNRESOLVED',
        'The original slot is no longer owned by this patient');
    }

    if (target.status === Config.VOCABULARY.STATUS.FREE) {
      const reservedSameTarget = this._reserveSelectedCandidate(
        phone, source, session.reschedule_selected_slot_id
      );
      if (!reservedSameTarget.ok) return reservedSameTarget;
      const refreshed = SlotRepository.findByIdResult(session.reschedule_selected_slot_id);
      if (!refreshed.ok) return refreshed;
      if (!refreshed.data || refreshed.data.phone !== phone ||
          refreshed.data.status !== Config.VOCABULARY.STATUS.RESERVED) {
        return Result.fail('RESCHEDULE_PROCESSING_STATE_UNRESOLVED',
          'The selected replacement could not be re-established as the same reservation');
      }
    } else if (target.phone !== phone) {
      return Result.fail('RESCHEDULE_TARGET_OWNERSHIP_MISMATCH',
        'The selected replacement slot is no longer owned by this patient');
    }

    if (session.reschedule_source_status === Config.VOCABULARY.STATUS.CONFIRMED) {
      if (source.status !== Config.VOCABULARY.STATUS.CONFIRMED) {
        return Result.fail('RESCHEDULE_PROCESSING_STATE_UNRESOLVED',
          'The original confirmed appointment is no longer in the expected B6 state');
      }
      // B6 owns any partially completed confirmed-appointment change and its
      // recovery checkpoints. Re-enter only through that existing boundary.
      const changed = ChangeService.changeConfirmedAppointment(phone, {
        targetSlotId: session.reschedule_selected_slot_id
      });
      if (!changed.ok) return changed;
      if (!changed.data || changed.data.status !== 'CHANGED') {
        return Result.ok({
          status: changed.data && changed.data.status ? changed.data.status : 'B6_PENDING',
          reply: changed.data && changed.data.reply
            ? changed.data.reply
            : 'يجري B6 التحقق من حالة تغيير الموعد. لم يتم إنهاء جلسة التغيير.',
          conversationState: 'RESCHEDULE_PROCESSING'
        });
      }
      const clearedAfterB6 = ConversationRepository.clearPatientRescheduleSession(
        phone, Config.VOCABULARY.CONVERSATION_STATE.BOOKED
      );
      if (!clearedAfterB6.ok) return clearedAfterB6;
      return Result.ok({
        reply: changed.data.reply,
        conversationState: Config.VOCABULARY.CONVERSATION_STATE.BOOKED
      });
    }
    if (source.status !== Config.VOCABULARY.STATUS.RESERVED &&
        source.status !== Config.VOCABULARY.STATUS.FREE) {
      return Result.fail('RESCHEDULE_PROCESSING_STATE_UNRESOLVED',
        'The original reservation is no longer in a resumable state');
    }

    const freshTarget = SlotRepository.findByIdResult(session.reschedule_selected_slot_id);
    if (!freshTarget.ok) return freshTarget;
    if (!freshTarget.data || freshTarget.data.phone !== phone) {
      return Result.fail('RESCHEDULE_TARGET_OWNERSHIP_MISMATCH',
        'The persisted replacement slot is no longer owned by this patient');
    }
    if (freshTarget.data.status === Config.VOCABULARY.STATUS.RESERVED) {
      const confirmed = BookingService.confirmReservedSlot(phone, session.reschedule_selected_slot_id);
      if (!confirmed.ok) return confirmed;
    } else if (freshTarget.data.status === Config.VOCABULARY.STATUS.CONFIRMED &&
               freshTarget.data.calendar_event_id) {
      // Confirmation and Calendar persistence already completed before the
      // interruption; continue only with original-reservation cleanup.
    } else {
      return Result.fail('RESCHEDULE_PROCESSING_STATE_UNRESOLVED',
        'The selected replacement slot is not in a resumable state');
    }

    const cleanup = this._releaseOriginalAfterReplacement(phone, source.slot_id);
    if (!cleanup.ok) return cleanup;
    if (cleanup.data.pending) return this._cleanupPendingReply();
    const cleared = ConversationRepository.clearPatientRescheduleSession(
      phone, Config.VOCABULARY.CONVERSATION_STATE.BOOKED
    );
    if (!cleared.ok) return cleared;
    return Result.ok({
      reply: 'تم تغيير موعدك وتأكيد الموعد الجديد بنجاح.',
      conversationState: Config.VOCABULARY.CONVERSATION_STATE.BOOKED
    });
  },

  _reserveSelectedCandidate: function(phone, source, slotId) {
    const until = DateUtils.addMinutes(Clock.now(), Config.SYSTEM_POLICY.RESERVATION_TIMEOUT_MINUTES);
    return CommandExecutor.execute(
      Config.VOCABULARY.COMMANDS.RESERVE_SLOT,
      { phone: phone, slotId: slotId },
      function() {
        return SlotRepository.atomicUpdate(slotId, function(fresh) {
          const transition = Validators.validateTransition(
            fresh.status,
            Config.VOCABULARY.COMMANDS.RESERVE_SLOT
          );
          if (!transition.ok) return transition;
          if (!SlotRepository.isOperationallyAvailable(fresh.is_available)) {
            return Result.fail('RESCHEDULE_TARGET_STALE', 'Selected slot is no longer bookable');
          }
          return Result.ok({
            status: Config.VOCABULARY.STATUS.RESERVED,
            phone: phone,
            patient_name: source.patient_name,
            reserved_until: until,
            reserved_until_unix: until.getTime()
          });
        });
      }
    );
  },

  _cancel: function(phone, session) {
    const next = session.reschedule_source_status === 'RESERVED'
      ? Config.VOCABULARY.CONVERSATION_STATE.WAITING_CONFIRMATION
      : Config.VOCABULARY.CONVERSATION_STATE.BOOKED;
    const cleared = ConversationRepository.clearPatientRescheduleSession(phone, next);
    if (!cleared.ok) return cleared;
    return Result.ok({ reply: 'تم إلغاء عملية تغيير الموعد. بقي موعدك الأصلي دون تغيير.', conversationState: next });
  },

  _back: function(phone, session, options) {
    if (session.reschedule_phase === 'RESCHEDULE_BUS_SELECTION') {
      if (session.reschedule_search_mode === 'THIS_WEEK' ||
          session.reschedule_search_mode === 'NEXT_WEEK') {
        return this._searchDates(phone, session, session.reschedule_search_mode, options, 0);
      }
      if (session.reschedule_search_mode === 'CUSTOM_DATE') {
        const savedDate = ConversationRepository.updatePatientRescheduleSession(
          phone, 'RESCHEDULE_DATE_SELECTION',
          { reschedule_selected_date: '', reschedule_candidate_ids: [], reschedule_page: 0 }
        );
        if (!savedDate.ok) return savedDate;
        return Result.ok({
          reply: 'أرسل التاريخ المطلوب بالصيغة YYYY-MM-DD.',
          conversationState: 'RESCHEDULE_DATE_SELECTION',
          deliveryOptions: this._phaseOptions(savedDate.data.session, options)
        });
      }
      const saved = ConversationRepository.updatePatientRescheduleSession(phone, 'RESCHEDULE_MENU', {
        reschedule_search_mode: '', reschedule_selected_date: '',
        reschedule_candidate_ids: [], reschedule_selected_slot_id: '', reschedule_page: 0
      });
      if (!saved.ok) return saved;
      return this._menuReply(saved.data.session, options && options.channel);
    }
    if (session.reschedule_phase === 'RESCHEDULE_DATE_SELECTION') {
      const saved = ConversationRepository.updatePatientRescheduleSession(phone, 'RESCHEDULE_MENU', {
        reschedule_search_mode: '', reschedule_selected_date: '',
        reschedule_candidate_ids: [], reschedule_selected_slot_id: '', reschedule_page: 0
      });
      if (!saved.ok) return saved;
      return this._menuReply(saved.data.session, options && options.channel);
    }
    if (session.reschedule_phase === 'RESCHEDULE_CONFIRMATION') {
      return this._search(phone, session, session.reschedule_search_mode,
        session.reschedule_selected_date, Number(session.reschedule_page) || 0, options);
    }
    if (session.reschedule_phase === 'RESCHEDULE_MENU') {
      return this._menuReply(session, options && options.channel);
    }
    return this._cancel(phone, session);
  },

  _menuReply: function(session, channel) {
    return Result.ok({
      reply: 'اختر طريقة البحث عن موعد بديل:',
      conversationState: 'RESCHEDULE_MENU',
      deliveryOptions: this._menuOptions({ channel: channel })
    });
  },

  _menuRows: function() {
    return [
      { id: 'RESCHEDULE_NEAREST', title: 'أقرب المواعيد' },
      { id: 'RESCHEDULE_THIS_WEEK', title: 'الأيام السبعة القادمة' },
      { id: 'RESCHEDULE_NEXT_WEEK', title: 'الأسبوع القادم' },
      { id: 'RESCHEDULE_CUSTOM_DATE', title: 'تاريخ مخصص' },
      { id: 'RESCHEDULE_CANCEL', title: 'إلغاء' }
    ];
  },

  _menuOptions: function(options) {
    return this._deliveryOptions(this._menuRows(), options);
  },

  _candidateReply: function(session, page, options) {
    const rows = page.items.map(function(slot) {
      const bus = BusNumberCalculator.fromSlot(slot);
      return {
        id: 'RESCHEDULE_SELECT_SLOT:' + slot.slot_id,
        title: DateUtils.formatClinicWeekdayDateDisplay(slot.date),
        description: 'الباص رقم ' + (bus.ok ? bus.data.busNumber : '?')
      };
    });
    if (page.offset > 0) rows.push({ id: 'RESCHEDULE_PREVIOUS_PAGE', title: 'السابق' });
    if (page.hasMore) rows.push({ id: 'RESCHEDULE_NEXT_PAGE', title: 'التالي' });
    rows.push({ id: 'RESCHEDULE_BACK', title: 'رجوع' });
    rows.push({ id: 'RESCHEDULE_CANCEL', title: 'إلغاء' });
    return Result.ok({
      reply: 'المواعيد المتاحة — اختر التاريخ ورقم الباص:',
      conversationState: 'RESCHEDULE_BUS_SELECTION',
      deliveryOptions: this._deliveryOptions(rows, options)
    });
  },

  _confirmOptions: function(options) {
    return this._deliveryOptions([
      { id: 'RESCHEDULE_CONFIRM', title: 'تأكيد' },
      { id: 'RESCHEDULE_BACK', title: 'رجوع' },
      { id: 'RESCHEDULE_CANCEL', title: 'إلغاء' }
    ], options);
  },

  _buttonOptions: function(rows) {
    return { suppressOneTapNote: true, interactiveButtons: rows.slice(0, 3) };
  },

  _deliveryOptions: function(rows, options) {
    const limited = rows.slice(0, 10);
    if (options && options.channel === 'TELEGRAM') {
      return { suppressOneTapNote: true, interactiveButtons: limited };
    }
    return {
      suppressOneTapNote: true,
      interactiveList: {
        buttonTitle: 'عرض الخيارات',
        sections: [{ title: 'تغيير الموعد', rows: limited }]
      }
    };
  },

  _phaseOptions: function(session, options) {
    const phase = session && session.reschedule_phase || 'RESCHEDULE_MENU';
    if (phase === 'RESCHEDULE_PROCESSING') return null;
    let rows = [];
    if (phase === 'RESCHEDULE_MENU') {
      rows = this._menuRows();
    } else if (phase === 'RESCHEDULE_DATE_SELECTION') {
      let dates = session.reschedule_candidate_ids || [];
      if (typeof dates === 'string') {
        try { dates = JSON.parse(dates); }
        catch (e) { dates = []; }
      }
      if (session.reschedule_search_mode !== 'CUSTOM_DATE' && Array.isArray(dates)) {
        dates.forEach(function(date) {
          if (DateUtils.normalizeDate(date) === date) {
            rows.push({
              id: 'RESCHEDULE_SELECT_DATE:' + date,
              title: DateUtils.formatClinicWeekdayDateDisplay(date)
            });
          }
        });
      }
      rows.push({ id: 'RESCHEDULE_BACK', title: 'رجوع' });
      rows.push({ id: 'RESCHEDULE_CANCEL', title: 'إلغاء' });
    } else if (phase === 'RESCHEDULE_CONFIRMATION') {
      rows = [
        { id: 'RESCHEDULE_CONFIRM', title: 'تأكيد' },
        { id: 'RESCHEDULE_BACK', title: 'رجوع' },
        { id: 'RESCHEDULE_CANCEL', title: 'إلغاء' }
      ];
    } else {
      rows = [
        { id: 'RESCHEDULE_BACK', title: 'رجوع' },
        { id: 'RESCHEDULE_CANCEL', title: 'إلغاء' }
      ];
    }
    rows.push({ id: 'HAMZAWE_RECOVER_BOOKING', title: 'إعادة بدء الحجز' });
    return rows.length <= 3
      ? this._buttonOptions(rows)
      : this._deliveryOptions(rows, options);
  },

  _invalidReply: function(session, options) {
    const processing = session && session.reschedule_phase === 'RESCHEDULE_PROCESSING';
    return Result.ok({
      reply: processing
        ? 'يجري إكمال تغيير الموعد السابق. انتظر نتيجة العملية قبل اختيار إجراء آخر.'
        : 'لم أفهم الاختيار. استخدم الخيارات الظاهرة أو اختر «إعادة بدء الحجز».',
      conversationState: session && session.reschedule_phase || 'RESCHEDULE_MENU',
      deliveryOptions: processing ? null : this._phaseOptions(session, options)
    });
  }
};
