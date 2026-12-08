/**
 * ═══════════════════════════════════════
 * CONTRACT — BookingService
 * ═══════════════════════════════════════
 *
 * يضمن:
 * - إدارة كامل رحلة الحجز داخل ملف واحد:
 *   MENU_MAIN → WAITING_NAME → WAITING_CONFIRMATION → BOOKED
 *   (قرار معماري صريح من المشرف: رفض ConversationOrchestrator في v1)
 * - عدم معرفة أي تفاصيل تخزين للمحادثة — يتعامل فقط مع عمليات
 *   ConversationRepository محددة المعنى (moveToWaitingName...)
 * - الالتزام الكامل بـ ADR-013: لا يستدعي أي Service آخر إطلاقًا.
 * - يعيد Result يحمل { reply, conversationState } فقط.
 *
 * لا يضمن:
 * - إرسال الرسالة عبر WhatsApp — مسؤولية Presentation (Webhook)
 *   الذي يستدعي WhatsAppAdapter.sendMessage() بعد استلام Result من هنا.
 * - أي تعامل مع BOOKED خارج الرد الإرشادي — التغيير/الإلغاء الفعلي
 *   خدمات مستقلة (CancelService/ChangeService) تُربط عبر Router
 *   مستقبلًا، وليس من هنا (ADR-013).
 *
 * ═══════════════════════════════════════
 * تعديل بقرار مراجعة معمارية من المشرف (بعد بناء ChangeService)
 * ═══════════════════════════════════════
 * - اختيار "أقرب فتحة قابلة للحجز" لم يعد منطقًا داخليًا خاصًا بهذا
 *   الملف. استُخرج إلى Application/SlotSelection.gs (ADR-019) لأن
 *   ChangeService احتاج نفس المنطق تمامًا؛ استمرار نسخه هنا كان
 *   يخالف CAS-005. الدالة الداخلية _findEarliestBookableSlot حُذفت،
 *   ويُستدعى بدلاً منها SlotSelection.findEarliestBookable() مباشرة.
 * - مدة الفتحة الزمنية (لحساب endTime عند التأكيد) لم تعد تُقرأ عبر
 *   ثابتين محليين (SETTINGS_KEY_SLOT_DURATION / DEFAULT_SLOT_DURATION_MINUTES)
 *   ولا عبر دالة داخلية خاصة. أصبحت SettingsRepository.getSlotDurationMinutes()
 *   مصدر الحقيقة الوحيد (قرار المشرف: هذا إعداد تشغيلي وليس ثابتًا،
 *   فمكانه Repository وليس Config ولا أي Service).
 * - هذان التعديلان داخليان بحتًا: توقيع handleIncomingMessage() وشكل
 *   الـ Result لم يتغيّرا إطلاقًا.
 * - إصلاح إضافي (قرار مشرف): نتيجة SlotRepository.atomicUpdate التي
 *   تخزّن calendar_event_id بعد إنشاء حدث التقويم لم تعد تُتجاهل —
 *   فشلها الآن يُعيد Result.fail بوضوح بدل المرور الصامت (نفس الإصلاح
 *   طُبّق في ChangeService.changeConfirmedAppointment).
 * - إصلاح اتساق (توصية مشرف غير مانعة): تحقق ملكية الهاتف
 *   (freshSlot.phone === phone) أُضيف داخل atomicUpdate عند تأكيد
 *   الحجز، بنفس نمط الفحص المعتمد في ChangeService — ليس لأن السيناريو
 *   متوقع هنا، بل لتوحيد القاعدة على كل عملية حساسة في النظام.
 * - إصلاح عرض (بعد مراجعة الشيت الفعلي): حقلا date/time القادمان من
 *   Google Sheets هما كائنا Date خام، فدمجهما مباشرة في نص الرد كان
 *   ينتج toString() افتراضيًا غير مقروء. أُضيفت
 *   DateUtils.formatDateDisplay()/formatTimeDisplay() دالتا عرض بحتتان
 *   لا تمسان أي منطق عمل وتُستخدمان الآن عند بناء نص الرد فقط.
 * - أمر تنفيذ معماري (Separation of Internal Time Model and Patient
 *   Presentation): رسائل الرد للمريض تعرض الآن رقم "الباص" (قيمة
 *   عرض مشتقة عبر Utils/BusNumberCalculator.gs، لا تُخزَّن في أي
 *   مكان) وبداية دوام العيادة من Settings.work_start. لا يوجد تراجع
 *   احتياطي يعرض slot.time للمريض إذا تعذّر حساب رقم الباص. وصف/عنوان
 *   حدث Google Calendar أيضًا يعرضان رقم الباص الآن (Projection بحت —
 *   startTime/endTime الحقيقيان لم يتغيّرا إطلاقًا.
 *
 * ═══════════════════════════════════════
 * ديون معمارية موثّقة (لا تُصلح الآن بقرار المشرف)
 * ═══════════════════════════════════════
 * ADR-014: منطق تنفيذ ReserveSlot و ConfirmReservation (التحقق من
 * الانتقال + التحديث الذري) موجود هنا مباشرة داخل الـ Service بدل أن
 * يكون Command مستقلاً حقيقيًا. مسموح مؤقتًا في v1. يُستخرج إلى
 * Command مستقل في Domain/Application فقط عند إعادة استخدامه من أكثر
 * من Service (ADR-015).
 *
 * ADR-016 / ملاحظة تنفيذية مؤقتة بخصوص sort_key:
 * تحويل sort_key إلى قيمة قابلة للمقارنة يمر عبر LegacySlotTimeParser
 * (ملف مؤقت بالكامل). أي منطق هنا يعتمد على شكل sort_key الحالي
 * يُعتبر مؤقتًا وقابلًا للحذف/التعديل فور اعتماد الـ Generator الجديد،
 * وليس مرجعًا تصميميًا دائمًا.
 *
 * ملاحظة توثيقية (ليست ACR) بخصوص ADR-006:
 * التأكيد يلمس موردين (Slot ثم Calendar) دون ذرّية كاملة بينهما. هذا
 * هو الشرط الذي حدده ADR-006 لبناء TransactionManager مستقبلًا.
 * التزامًا بتأجيل ذلك القرار وبساطة CAS-012، الفشل الجزئي هنا يُسجَّل
 * بوضوح في LOG_SYSTEM (عبر CommandExecutor) دون آلية Rollback تلقائية.
 *
 * ⚠️ افتراض بيانات يحتاج تأكيد المشرف مقابل البيانات الفعلية:
 * - شكل تخزين sort_key الفعلي (يُعالج عبر LegacySlotTimeParser).
 */
const BookingService = {

  /**
   * نقطة الدخول الوحيدة لهذا الـ Service.
   * @param {string} rawPhone
   * @param {string} rawMessage
   * @returns {Result} data: { reply: string, conversationState: string }
   */
  handleIncomingMessage(rawPhone, rawMessage) {
    return this._handleIncomingMessage(rawPhone, rawMessage, false);
  },

  /**
   * Router entry: BookingService owns the one fresh Conversation lookup.
   * Ordinary states are handled from that same row; special states return
   * only a bounded route directive for Router to dispatch.
   */
  handleIncomingMessageFromRouter(rawPhone, rawMessage) {
    return this._handleIncomingMessage(rawPhone, rawMessage, true);
  },

  _handleIncomingMessage(rawPhone, rawMessage, routerDispatch) {
    const normalizedPhone = PhoneUtils.normalize(rawPhone);
    const phoneCheck = Validators.validatePhone(normalizedPhone);
    if (!phoneCheck.ok) return phoneCheck;
    const phone = phoneCheck.data;
    const conversation = ConversationRepository.findByPhone(phone);

    if (routerDispatch && conversation &&
        this._requiresRouterDispatch(conversation.state, rawMessage)) {
      return Result.ok({ _routerDispatch: { conversationState: conversation.state } });
    }
    if (!conversation) return this._handleFirstContact(phone);

    switch (conversation.state) {
      case Config.VOCABULARY.CONVERSATION_STATE.MENU_MAIN:
        return this._handleMenuMain(phone);
      case Config.VOCABULARY.CONVERSATION_STATE.WAITING_NAME:
        return this._handleWaitingName(phone, rawMessage);
      case Config.VOCABULARY.CONVERSATION_STATE.WAITING_CONFIRMATION:
        return this._handleWaitingConfirmation(phone, rawMessage, conversation);
      case Config.VOCABULARY.CONVERSATION_STATE.BOOKED:
        return this._handleBooked();
      default:
        return this._handleUnknownState(phone);
    }
  },

  _requiresRouterDispatch(conversationState, rawMessage) {
    const state = Config.VOCABULARY.CONVERSATION_STATE;
    const rescheduleStates = [
      'RESCHEDULE_MENU', 'RESCHEDULE_DATE_SELECTION', 'RESCHEDULE_BUS_SELECTION',
      'RESCHEDULE_CONFIRMATION', 'RESCHEDULE_PROCESSING'
    ];
    return conversationState === state.BOOKED ||
      conversationState === state.WAITING_DISRUPTION_CONFIRMATION ||
      rescheduleStates.indexOf(conversationState) !== -1 ||
      (conversationState === state.WAITING_CONFIRMATION &&
       String(rawMessage === undefined || rawMessage === null ? '' : rawMessage).trim() === '2');
  },

  handleBookedFallback() {
    return this._handleBooked();
  },

  handleUnsupportedRouterState(rawPhone) {
    return this._handleUnknownState(PhoneUtils.normalize(rawPhone));
  },

  // ─────────────────────────────────────
  // معالجات كل حالة (Internal — لا تُستدعى من خارج الملف)
  // ─────────────────────────────────────

  _handleFirstContact(phone) {
    ConversationRepository.startNew(phone);

    const text = this._buildWelcomeMessage();

    return Result.ok({
      reply: text,
      conversationState: Config.VOCABULARY.CONVERSATION_STATE.MENU_MAIN,
      deliveryOptions: {
        interactiveButtons: [{
          id: 'HAMZAWE_START_BOOKING',
          title: 'حجز موعد'
        }]
      }
    });
  },

  /**
   * Builds first-contact greeting from the existing Settings row.
   * Missing or malformed optional values are omitted rather than guessed.
   */
  _buildWelcomeMessage() {
    let settings = null;
    try {
      const result = SettingsRepository.getSettingsResult();
      if (result && result.ok && result.data) settings = result.data;
    } catch (e) {
      settings = null;
    }

    if (!settings) {
      return 'أهلاً وسهلاً بك في عيادتنا 🌷\n' +
        'يسعدنا خدمتك. يمكنك البدء بحجز موعد من الزر أدناه.';
    }

    const clinicName = this._welcomeTextValue(settings.clinic_name);
    const doctorName = this._welcomeTextValue(settings.doctor_name);
    const dayNames = [
      ['sunday', 'الأحد'],
      ['monday', 'الاثنين'],
      ['tuesday', 'الثلاثاء'],
      ['wednesday', 'الأربعاء'],
      ['thursday', 'الخميس'],
      ['friday', 'الجمعة'],
      ['saturday', 'السبت']
    ];
    const workingDays = [];
    for (let i = 0; i < dayNames.length; i++) {
      const value = settings[dayNames[i][0]];
      if (value === true || (typeof value === 'string' && value.trim().toUpperCase() === 'TRUE')) {
        workingDays.push(dayNames[i][1]);
      }
    }

    const start = (typeof settings.work_start === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(settings.work_start.trim()) ? settings.work_start.trim() : '');
    const lines = ['أهلاً وسهلاً بك' + (clinicName ? ' في ' + clinicName : '') + ' 🌷'];
    if (doctorName) lines.push('يسعدنا استقبالكم لدى د. ' + doctorName + '.');
    else lines.push('يسعدنا خدمتك.');

    lines.push('معلومات الدوام لتسهيل حجز موعدك:');
    if (workingDays.length) lines.push('📅 أيام الدوام: ' + workingDays.join('، '));
    if (start) lines.push('🕘 بداية الدوام: ' + start);

    lines.push('يمكنك البدء بحجز موعدك من الزر أدناه، وسيعرض النظام المواعيد المتاحة وفق جدول العيادة والحجوزات القائمة.');
    lines.push('نتمنى لك دوام الصحة والعافية.');
    return lines.join('\n');
  },

  _welcomeTextValue(value) {
    if (typeof value !== 'string' && typeof value !== 'number') return '';
    const text = String(value).trim();
    if (!text || /^undefined|null$/i.test(text)) return '';
    return text;
  },

  _handleMenuMain(phone) {
    const transitionResult = ConversationRepository.moveToWaitingName(phone);
    if (!transitionResult || !transitionResult.ok) return transitionResult || Result.fail('CONVERSATION_STATE_WRITE_FAILED', 'Conversation state transition returned no Result');
    return Result.ok({
      reply: 'الرجاء إرسال اسمك الثلاثي لإكمال الحجز.',
      conversationState: Config.VOCABULARY.CONVERSATION_STATE.WAITING_NAME
    });
  },

  _handleWaitingName(phone, rawMessage) {
    const nameCheck = Validators.validatePatientName(rawMessage);
    if (!nameCheck.ok) {
      return Result.ok({
        reply: 'الاسم غير صالح، الرجاء إرسال اسمك الثلاثي كاملاً.',
        conversationState: Config.VOCABULARY.CONVERSATION_STATE.WAITING_NAME
      });
    }
    const patientName = nameCheck.data;

    // ── ADR-014: تنفيذ Command مباشر هنا، مؤقتًا، بموافقة المشرف ──
    const commandResult = CommandExecutor.execute(
      Config.VOCABULARY.COMMANDS.RESERVE_SLOT,
      { phone: phone },
      function() {
        const reservedUntil = DateUtils.addMinutes(
          Clock.now(),
          Config.SYSTEM_POLICY.RESERVATION_TIMEOUT_MINUTES
        );

        const reservationResult = BookingService._reserveEarliestBookable(
          phone,
          patientName,
          reservedUntil
        );
        if (!reservationResult.ok) return reservationResult;

        const slot = reservationResult.data.slot;

        // ── أمر تنفيذ معماري: رقم الباص قيمة عرض مشتقة، تُحسب هنا فقط ──
        const busResult = BusNumberCalculator.fromSlot(slot);
        if (!busResult.ok) return busResult;

        const workStartResult = BookingService._getClinicWorkStartDisplay();
        if (!workStartResult.ok) return workStartResult;

        return Result.ok({
          slotId: slot.slot_id,
          date: slot.date,
          time: slot.time,
          busNumber: busResult.data.busNumber,
          clinicWorkStartDisplay: workStartResult.data
        });
      }
    );

    if (!commandResult.ok) {
      if (commandResult.error && commandResult.error.code === 'NO_SLOT_AVAILABLE') {
        return Result.ok({
          reply: 'عذرًا، لا توجد مواعيد متاحة حاليًا. الرجاء المحاولة لاحقًا.',
          conversationState: Config.VOCABULARY.CONVERSATION_STATE.WAITING_NAME
        });
      }
      return commandResult;
    }

    const transitionResult = ConversationRepository.moveToWaitingConfirmation(
      phone, patientName, commandResult.data.slotId
    );
    if (!transitionResult || !transitionResult.ok) {
      BookingService._logPartialBookingState('RESERVATION_CONVERSATION_SYNC', 'RESERVATION_CREATED_CONVERSATION_WRITE_FAILED');
      return Result.ok({
        reply: 'تم حجز الموعد مؤقتاً، لكن تعذّر حفظ حالة المحادثة. لم يتم تأكيد الحجز. استخدم زر إعادة بدء الحجز لاستعادة الجلسة بأمان.',
        conversationState: Config.VOCABULARY.CONVERSATION_STATE.WAITING_NAME,
        deliveryOptions: { suppressOneTapNote: true, interactiveButtons: [{ id: 'HAMZAWE_RECOVER_BOOKING', title: 'إعادة بدء الحجز' }] }
      });
    }

    // ── قرار مالك المشروع: التاريخ يبقى ظاهرًا دائمًا مع رقم الباص ──
    // (رقم الباص وحده لا يخبر المريض بأي يوم هو الموعد)
    const preConfirmDisplay = 'بتاريخ ' + DateUtils.formatDateDisplay(commandResult.data.date) +
      ' — رقم الباص: ' + commandResult.data.busNumber +
      ' — يبدأ دوام العيادة الساعة ' + commandResult.data.clinicWorkStartDisplay;

    return Result.ok({
      reply: 'تم إيجاد موعد ' + preConfirmDisplay + '.\n' +
             '١️⃣ تأكيد الحجز\n' +
             '٢️⃣ تغيير الموعد\n' +
             'أرسل رقم الخيار المطلوب.',
      conversationState: Config.VOCABULARY.CONVERSATION_STATE.WAITING_CONFIRMATION,
      deliveryOptions: {
        templateKind: 'BOOKING_CONFIRMATION',
        templateParameters: [
          DateUtils.formatDateDisplay(commandResult.data.date),
          commandResult.data.busNumber,
          commandResult.data.clinicWorkStartDisplay
        ],
        buttonPayloads: [
          'HAMZAWE_CONFIRM',
          'HAMZAWE_CHANGE'
        ]
      }
    });
  },

  _handleWaitingConfirmation(phone, rawMessage, conversation) {
    if (!this._isConfirmationKeyword(rawMessage)) {
      var deliveryOptions = this._getWaitingConfirmationDeliveryOptions(conversation);
      return Result.ok({
        reply: 'تم إيجاد موعد لك.\n' +
               '١️⃣ تأكيد الحجز\n' +
               '٢️⃣ تغيير الموعد\n' +
               'أرسل رقم الخيار المطلوب.',
        conversationState: Config.VOCABULARY.CONVERSATION_STATE.WAITING_CONFIRMATION,
        deliveryOptions: deliveryOptions
      });
    }

    const slotId = conversation.slot_id;
    if (!slotId) {
      return Result.ok({
        reply: 'تعذّر تحديد الموعد المرتبط بجلسة الحجز. لم يتم إجراء أي تغيير على المواعيد. يمكنك استعادة الجلسة بأمان.',
        conversationState: Config.VOCABULARY.CONVERSATION_STATE.WAITING_CONFIRMATION,
        deliveryOptions: { suppressOneTapNote: true, interactiveButtons: [{ id: 'HAMZAWE_RECOVER_BOOKING', title: 'إعادة بدء الحجز' }] }
      });
    }

    // ── ADR-014: تنفيذ Command مباشر هنا، مؤقتًا، بموافقة المشرف ──
    // M4-F: the confirmation body is shared through confirmReservedSlot() so the
    // RESERVED disruption finalization reuses the EXISTING final-appointment
    // semantics instead of duplicating Calendar handling (CAS-005).
    const commandResult = BookingService.confirmReservedSlot(phone, slotId);

    if (!commandResult.ok) {
      const freshSlot = SlotRepository.findByIdResult(slotId);
      const confirmedPendingCalendar = !!(freshSlot.ok && freshSlot.data &&
        freshSlot.data.phone === phone &&
        freshSlot.data.status === Config.VOCABULARY.STATUS.CONFIRMED &&
        !freshSlot.data.calendar_event_id);
      if (confirmedPendingCalendar) {
        return Result.ok({
          reply: 'تم تثبيت الحجز، لكن تعذّر استكمال ربطه بالتقويم. لا تحاول إنشاء حجز آخر؛ يرجى التواصل مع العيادة لاستكمال التحقق.',
          conversationState: Config.VOCABULARY.CONVERSATION_STATE.WAITING_CONFIRMATION
        });
      }
      const staleReservationCodes = ['SLOT_OWNER_MISMATCH', 'SLOT_NOT_FOUND'];
      let recoverable = commandResult.error && staleReservationCodes.indexOf(commandResult.error.code) !== -1;
      if (!recoverable && commandResult.error && commandResult.error.code === 'INVALID_TRANSITION') {
        recoverable = !!(freshSlot.ok && freshSlot.data &&
          freshSlot.data.phone === phone &&
          freshSlot.data.status === Config.VOCABULARY.STATUS.CONFIRMED &&
          freshSlot.data.calendar_event_id);
      }
      const failure = {
        reply: 'تعذّر تأكيد الحجز حاليًا. الرجاء المحاولة مرة أخرى.',
        conversationState: Config.VOCABULARY.CONVERSATION_STATE.WAITING_CONFIRMATION
      };
      if (recoverable) {
        failure.deliveryOptions = { suppressOneTapNote: true,
          interactiveButtons: [{ id: 'HAMZAWE_RECOVER_BOOKING', title: 'إعادة بدء الحجز' }]
        };
      }
      return Result.ok(failure);
    }

    const transitionResult = ConversationRepository.moveToBooked(phone);
    if (!transitionResult || !transitionResult.ok) {
      BookingService._logPartialBookingState('CONFIRMED_CONVERSATION_SYNC', 'CONFIRMED_BOOKING_CONVERSATION_WRITE_FAILED');
      return Result.ok({
        reply: 'تم تأكيد حجزك بالفعل، لكن تعذّر تحديث حالة المحادثة. لم يتم إلغاء الحجز. اضغط الزر لاستعادة حالة حجزك.',
        conversationState: Config.VOCABULARY.CONVERSATION_STATE.WAITING_CONFIRMATION,
        deliveryOptions: { suppressOneTapNote: true, interactiveButtons: [{ id: 'HAMZAWE_RECOVER_BOOKING', title: 'إعادة بدء الحجز' }] }
      });
    }

    const confirmedDisplay = 'بتاريخ ' + DateUtils.formatDateDisplay(commandResult.data.date) +
      '\nرقم الباص: ' + commandResult.data.busNumber +
      '\nيبدأ دوام العيادة الساعة ' + commandResult.data.clinicWorkStartDisplay + '.';

    return Result.ok({
      reply: 'تم تأكيد حجزك بنجاح.\n' + confirmedDisplay +
        '\nيرجى الحضور ضمن وقت دوام العيادة.',
      conversationState: Config.VOCABULARY.CONVERSATION_STATE.BOOKED
    });
  },

  /**
   * M4-F seam — the EXISTING appointment-finalization semantics for a
   * RESERVED slot: the StateMachine-owned ConfirmReservation transition,
   * Calendar event creation, and calendar_event_id persistence, with the
   * ADR-006 partial-failure policy preserved (a Calendar event that cannot
   * be created or stored fails the command).
   *
   * Extracted verbatim from _handleWaitingConfirmation so the M4-F RESERVED
   * disruption finalization can reuse this logic instead of duplicating
   * Calendar handling (CAS-005 / ADR-015). The ordinary booking flow is
   * behaviourally unchanged: it now simply calls this seam.
   *
   * @param {string} phone
   * @param {string} slotId
   * @returns {Result} ok({ slotId, calendarEventId, date, time, busNumber })
   */
  _getWaitingConfirmationDeliveryOptions(conversation) {
    if (!conversation || !conversation.slot_id) return null;

    var slot = SlotRepository.findById(conversation.slot_id);
    if (!slot) return null;

    var busResult = BusNumberCalculator.fromSlot(slot);
    var workStartResult = this._getClinicWorkStartDisplay();
    if (!busResult.ok || !workStartResult.ok) return null;

    return {
      templateKind: 'BOOKING_CONFIRMATION',
      templateParameters: [
        DateUtils.formatDateDisplay(slot.date),
        busResult.data.busNumber,
        workStartResult.data
      ],
      buttonPayloads: [
        'HAMZAWE_CONFIRM',
        'HAMZAWE_CHANGE'
      ]
    };
  },

  confirmReservedSlot(phone, slotId) {
    // ── ADR-014: تنفيذ Command مباشر هنا، مؤقتًا، بموافقة المشرف ──
    return CommandExecutor.execute(
      Config.VOCABULARY.COMMANDS.CONFIRM_RESERVATION,
      { phone: phone, slotId: slotId },
      function() {
        // One operation-scoped Settings snapshot: avoid repeated Sheets reads
        // and keep external I/O outside the slot's ScriptLock critical section.
        var settingsResult = SettingsRepository.getSettingsResult();
        if (!settingsResult || !settingsResult.ok || !settingsResult.data) {
          return settingsResult && !settingsResult.ok
            ? settingsResult
            : Result.fail('SETTINGS_READ_FAILED', 'Unable to read clinic settings for reservation confirmation');
        }
        var settings = settingsResult.data;
        var workStart = BookingService._parseHourMinuteText(settings.work_start);
        if (!workStart) {
          return Result.fail('BOOKING_PRESENTATION_ERROR', 'Invalid work_start in Settings');
        }
        var clinicWorkStartDisplay = BookingService._formatArabicClinicTime(workStart.hour, workStart.minute);
        var slotDurationInfo = SettingsRepository.getSlotDurationInfo(settings);
        var slotDurationMinutes = slotDurationInfo.minutes;

        var confirmedBusNumber = null;

        const updateResult = SlotRepository.atomicUpdate(slotId, function(freshSlot) {
          if (freshSlot.phone !== phone) {
            return Result.fail(
              'SLOT_OWNER_MISMATCH',
              'Slot no longer belongs to this phone',
              { slotId: freshSlot.slot_id, phone: phone }
            );
          }
          const check = Validators.validateTransition(
            freshSlot.status,
            Config.VOCABULARY.COMMANDS.CONFIRM_RESERVATION
          );
          if (!check.ok) return check;

          const busResult = BusNumberCalculator.fromSlot(freshSlot);
          if (!busResult.ok) return busResult;

          confirmedBusNumber = busResult.data.busNumber;

          return Result.ok({ status: Config.VOCABULARY.STATUS.CONFIRMED });
        });

        if (!updateResult.ok) return updateResult;

        const slot = SlotRepository.findById(slotId);
        if (!slot) {
          return Result.fail(
            'SLOT_NOT_FOUND_AFTER_UPDATE',
            'Slot disappeared right after ConfirmReservation'
          );
        }

        // ⚠️ مؤقت — راجع ملاحظة sort_key في رأس الملف (ADR-016)
        const startMs = LegacySlotTimeParser.toComparableTime(slot.sort_key);
        const startTime = startMs !== null ? DateUtils.fromTimestamp(startMs) : null;
        // ── مدة الفتحة عبر SettingsRepository (مصدر الحقيقة الوحيد) ──
        const endTime = startTime
          ? DateUtils.addMinutes(startTime, slotDurationMinutes)
          : null;

        // ── أمر تنفيذ معماري: عرض رقم الباص للعيادة في التقويم ──
        // Presentation فقط — startTime/endTime الحقيقيان لم يتغيّرا،
        // لا تخزين لرقم الباص في أي Repository (يُحسب هنا فقط للعرض)
        const eventTitle = '#' + confirmedBusNumber + ' | ' + (slot.patient_name || phone);
        const eventDescription = 'رقم الهاتف: ' + phone +
          '\nالوقت الحقيقي: ' + DateUtils.formatTimeDisplay(startTime) +
          '\nslot_id: ' + slot.slot_id;

        // ─── نقطة الفشل الجزئي الموثّقة في رأس الملف (راجع ADR-006) ───
        const eventResult = CalendarRepository.createAppointmentEvent({
          title: eventTitle,
          startTime: startTime,
          endTime: endTime,
          description: eventDescription
        });

        if (!eventResult.ok) {
          return eventResult;
        }

        // ⚠️ نتيجة هذه الخطوة تُفحص إلزاميًا (قرار مشرف) — لا يجوز
        // تجاهلها: فشل صامت هنا يعني حدث تقويم بلا event_id مخزَّن،
        // ولن يستطيع CancelService/ChangeService حذفه لاحقًا، ولن
        // يُسجَّل الفشل في LOG_SYSTEM إن تم تجاهله.
        const storeEventResult = SlotRepository.atomicUpdate(slotId, function(freshSlot) {
          return Result.ok({ calendar_event_id: eventResult.data.eventId });
        });
        if (!storeEventResult.ok) return storeEventResult;

        return Result.ok({
          slotId: slotId,
          calendarEventId: eventResult.data.eventId,
          date: slot.date,
          time: slot.time,
          busNumber: confirmedBusNumber,
          clinicWorkStartDisplay: clinicWorkStartDisplay
        });
      }
    );
  },

  _handleBooked() {
    return Result.ok({
      reply: 'لديك حجز مؤكد حالياً.\n' +
             '٢️⃣ تغيير الموعد\n' +
             '٣️⃣ إلغاء الموعد\n' +
             'أرسل رقم الخيار المطلوب.',
      conversationState: Config.VOCABULARY.CONVERSATION_STATE.BOOKED,
      deliveryOptions: {
        templateKind: 'BOOKED_ACTIONS',
        buttonPayloads: [
          'HAMZAWE_CHANGE',
          'HAMZAWE_CANCEL'
        ]
      }
    });
  },

  _handleUnknownState(phone) {
    // Unknown states may belong to a durable operation. Never erase their
    // evidence or assume that the patient has no active appointment.
    return Result.ok({
      reply: 'تعذّر التحقق من حالة جلسة الحجز. لم يتم إجراء أي تغيير حفاظاً على حجزك. يرجى التواصل مع العيادة.',
      conversationState: null
    });
  },

  // ─────────────────────────────────────
  // أدوات داخلية (Internal helpers)
  // ─────────────────────────────────────

  _logPartialBookingState(stage, code) {
    try {
      if (typeof LogRepository === 'undefined' || !LogRepository ||
          typeof LogRepository.write !== 'function') return;
      LogRepository.write({
        timestamp: Clock.now(),
        command: 'PATIENT_BOOKING_SESSION_PARTIAL',
        phone: '',
        slotId: '',
        stage: String(stage || 'UNKNOWN'),
        success: false,
        durationMs: null,
        error: JSON.stringify({ code: String(code || 'PARTIAL_STATE_UNKNOWN') })
      });
    } catch (e) {
      // Diagnostic logging must never mask the patient-safe recovery response.
    }
  },

  _getClinicWorkStartDisplay() {
    try {
      const settings = SettingsRepository.getAll();
      const parsed = BookingService._parseHourMinuteText(settings.work_start);
      if (!parsed) {
        return Result.fail('BOOKING_PRESENTATION_ERROR', 'Invalid work_start in Settings');
      }
      return Result.ok(BookingService._formatArabicClinicTime(parsed.hour, parsed.minute));
    } catch (e) {
      return Result.fail(
        'BOOKING_PRESENTATION_ERROR',
        e.message || 'Unable to read clinic work_start for booking presentation'
      );
    }
  },

  _parseHourMinuteText(text) {
    const normalized = DateUtils.normalizeTime(text);
    if (!normalized) return null;
    const parts = normalized.split(':');
    return { hour: Number(parts[0]), minute: Number(parts[1]) };
  },

  _formatArabicClinicTime(hour, minute) {
    const suffix = hour < 12 ? 'صباحًا' : 'مساءً';
    let displayHour = hour % 12;
    if (displayHour === 0) displayHour = 12;
    const hh = displayHour < 10 ? '0' + displayHour : String(displayHour);
    const mm = minute < 10 ? '0' + minute : String(minute);
    return hh + ':' + mm + ' ' + suffix;
  },

  _isConfirmationKeyword(message) {
    if (!message || typeof message !== 'string') return false;
    const normalized = message.trim();
    return normalized === '1' || normalized === 'تأكيد' || normalized === 'نعم';
  },

  /**
   * Selects and atomically reserves one candidate. A race loss excludes that
   * candidate for this operation only. One loop iteration equals one
   * reservation atomicUpdate, with at most three attempts.
   */
  _reserveEarliestBookable(phone, patientName, reservedUntil) {
    const excludedSlotIds = [];

    for (let attempt = 0; attempt < 3; attempt++) {
      const selectionResult = SlotSelection.findEarliestBookable(excludedSlotIds);
      if (!selectionResult.ok) return selectionResult;

      const slot = selectionResult.data;
      const updateResult = SlotRepository.atomicUpdate(slot.slot_id, function(freshSlot) {
        const check = Validators.validateTransition(
          freshSlot.status,
          Config.VOCABULARY.COMMANDS.RESERVE_SLOT
        );
        if (!check.ok) return check;

        // M4-C Continuation §12: fresh re-verification inside the per-slot
        // atomic boundary — a stale optimistic candidate must not be
        // reserved after is_available became false.
        if (!SlotRepository.isOperationallyAvailable(freshSlot.is_available)) {
          return Result.fail(
            'SLOT_UNAVAILABLE',
            'Slot is no longer operationally available (is_available=false)',
            { slotId: freshSlot.slot_id }
          );
        }

        return Result.ok({
          status: Config.VOCABULARY.STATUS.RESERVED,
          phone: phone,
          patient_name: patientName,
          reserved_until: reservedUntil,
          reserved_until_unix: reservedUntil.getTime()
        });
      });

      if (updateResult.ok) return Result.ok({ slot: slot });

      if (updateResult.error &&
          (updateResult.error.code === 'INVALID_TRANSITION' ||
           updateResult.error.code === 'SLOT_UNAVAILABLE')) {
        excludedSlotIds.push(slot.slot_id);
        continue;
      }

      return updateResult;
    }

    return Result.fail('NO_SLOT_AVAILABLE', 'No bookable slot found');
  }
};
