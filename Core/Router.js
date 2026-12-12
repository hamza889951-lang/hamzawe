/**
 * ═══════════════════════════════════════
 * CONTRACT — Router
 * ═══════════════════════════════════════
 *
 * يضمن:
 * - dispatch(context): نقطة الدخول الوحيدة لتوجيه أي رسالة واردة
 *   إلى الخدمة المناسبة. يستلم context كائنًا يحتوي phone + message
 *   (وقابل للتوسع مستقبلًا: messageId, timestamp, senderName...).
 * - Canonicalizes Arabic-Indic (٠-٩) and Eastern Arabic/Persian (۰-۹)
 *   decimal digits to ASCII in inbound message text before ANY routing,
 *   so patient, rescheduling and doctor flows share the same input behavior.
 * - تطبيع رقم الهاتف قبل تسليمه إلى BookingService: WhatsAppAdapter لا
 *   يطبّع الرقم حسب عقده، لذلك Router يستدعي PhoneUtils.normalize().
 *   BookingService يملك قراءة Conversation الوحيدة للمسار العادي، ويعيد
 *   توجيهًا محدودًا للحالات الخاصة؛ Router لا يقرأ Conversations مباشرة.
 * - M4-A Doctor Identity gate عبر DoctorAuthorizationService:
 *   Actor مصرح له فقط يدخل DoctorControlEntry؛ أي أخرى (unknown /
 *   unauthorized / identity failure) تنساب إلى patient routing الحالي.
 *   لا يتعامل Router مع أي Sheets أو Calendar أو Settings أو WhatsApp.
 * - BOOKED consistency gate: قبل توجيه أي رسالة من حالة BOOKED، يُستدعى
 *   ActiveAppointmentReconciliationService للتحقق من وجود موعد CONFIRMED
 *   authoritative. Router لا يقرأ Availability بنفسه ولا يقرر صلاحية الموعد.
 * - إرجاع Result من الخدمة المستهدفة — دون أي تعديل أو إثراء من Router.
 *
 * لا يضمن:
 * - أي منطق عمل — مجرد توجيه بناءً على جدول الحالات المعتمد وحد الـ
 *   authorization المحدد هويته خارجياً، مع hand-off لحدود Application
 *   المتخصصة عند الحاجة.
 * - أي معرفة بـ Sheets أو Calendar أو UltraMsg.
 * - تحديد من هو الطبيب business-wise — هذا من DoctorAuthorizationService.
 * - أي نصوص ردود — كل النصوص داخل الخدمات.
 *
 * ═══════════════════════════════════════
 * جدول التوجيه النهائي (معتمد من المشرف)
 * ═══════════════════════════════════════
 *
 * | الحالة               | الإدخال      | الإجراء                              |
 * |----------------------|-------------|--------------------------------------|
 * | Authorized Doctor    | أي رسالة    | DoctorControlEntry.enter              |
 * | NO_CONVERSATION      | أي رسالة    | BookingService.handleIncomingMessage |
 * | MENU_MAIN            | أي رسالة    | BookingService.handleIncomingMessage |
 * | WAITING_NAME         | أي رسالة    | BookingService.handleIncomingMessage |
 * | WAITING_CONFIRMATION | "1"         | BookingService.handleIncomingMessage |
 * | WAITING_CONFIRMATION | "2"         | ChangeService.changeReservation      |
 * | WAITING_CONFIRMATION | غير ذلك     | BookingService.handleIncomingMessage |
 * | BOOKED + active      | "2"         | ChangeService.changeConfirmed...     |
 * | BOOKED + active      | "3"         | CancelService.cancelAppointment       |
 * | BOOKED + active      | غير ذلك     | BookingService.handleIncomingMessage |
 * | BOOKED + stale       | أي رسالة    | ActiveAppointmentReconciliationService |
 *
 * ═══════════════════════════════════════
 * فلسفة التصميم
 * ═══════════════════════════════════════
 * Router يفحص محتوى الرسالة فقط عند الحاجة لتحديد الوجهة. في حالة BOOKED
 * توجد أولًا consistency gate واحدة لاختبار وجود موعد CONFIRMED فعلي؛ إذا
 * كانت الحالة stale، يقوم الحد المتخصص بإصلاح جلسة Conversation ويعيد الرد
 * مباشرة، ولا تصل الرسالة إلى Change/Cancel/B6.
 *
 * Router لا يتعامل مباشرة مع Availability أو Calendar أو B6.
 */
const Router = {

  /**
   * نقطة الدخول الوحيدة لتوجيه أي رسالة واردة.
   *
   * @param {Object} context - { phone: string, message: string,
   *        channel?: string }  (channel اختيارية: غيابها = القناة التقليدية؛
   *        قابل للتوسع مستقبلًا: messageId, timestamp, senderName...)
   * @returns {Result} data: من الخدمة الفرعية المستهدفة —patient paths
   *   تعيد { reply, conversationState }، وDoctorControlEntry يعيد
   *   { entryStatus, controlContext }.
   */
  /**
   * Convert Arabic-Indic and Eastern Arabic/Persian decimal digits to ASCII.
   * This is lexical normalization only: it does not parse, trim, or otherwise
   * alter the user's message.
   * @param {*} value
   * @returns {*}
   */
  _normalizeInboundDigits(value) {
    if (typeof value !== 'string') return value;
    return value.replace(/[\u0660-\u0669\u06F0-\u06F9]/g, function(digit) {
      var code = digit.charCodeAt(0);
      return String(code - (code >= 0x06F0 ? 0x06F0 : 0x0660));
    });
  },

  dispatch(context) {

    // ─────────────────────────────
    // 0. Robustness — ممنوع الـRouter أن يرمي على Context فاسد.
    // ─────────────────────────────
    if (!context || typeof context !== 'object') {
      return Result.fail('INVALID_CONTEXT', 'Router context is required');
    }

    var rawPhone = context.phone;
    var message = context.message;
    if (typeof rawPhone !== 'string' || !rawPhone) {
      return Result.fail('INVALID_CONTEXT', 'Router context requires a phone');
    }

    // Locale-independent numeric input normalization is deliberately applied
    // once at the shared dispatch boundary, before doctor or patient routing.
    // Only decimal digit glyphs change; Arabic text, punctuation and spacing
    // remain byte-for-byte equivalent. Non-string payloads are left untouched.
    message = this._normalizeInboundDigits(message);

    // ─────────────────────────────
    // 1. تطبيع رقم الهاتف (قرار مشرف)
    //    WhatsAppAdapter لا يطبّع الرقم حسب عقده. BookingService owns
    //    the Conversation lookup after this normalization boundary.
    // ─────────────────────────────
    var phone = PhoneUtils.normalize(rawPhone);

    // ─────────────────────────────
    // 1b. القناة (Telegram gateway contract — T1، C2)
    //     غياب `channel` = القناة التقليدية (توافق خلفي حرفي).
    //     تحكم الطبيب يبقى على القناة التقليدية فقط: أي `channel` معلنة
    //     وغيرها (أو غير نصية) تتجاوز بوابة الطبيب وتُعامل كمريض حتى لو
    //     طابق الرقم هوية الطبيب. Fail-closed.
    // ─────────────────────────────
    var declaredChannel = context.channel;
    var doctorControlChannel =
      declaredChannel === undefined ||
      declaredChannel === null ||
      declaredChannel === '' ||
      declaredChannel === 'WHATSAPP';

    // ─────────────────────────────
    // 2. M4-A Doctor Identity & Authorization gate
    //    Fail-closed: authorized doctor فقط يصل إلى DoctorControlEntry.
    //    أي fail/unavailable/unauthorized ينساب إلى patient routing
    //    الحالي — لا يوجد أي fallback إلى DOCTOR.
    //    ملاحظة: typeof guard تعني أن عدم وجود الـM4-A boundary (أثناء
    //    تشغيل bundles قديمة / جزئية) لا يرمي ReferenceError، وإنما
    //    fail-closed إلى patient flow.
    // ─────────────────────────────
    if (doctorControlChannel &&
        typeof DoctorAuthorizationService !== 'undefined' &&
        typeof DoctorControlEntry !== 'undefined') {
      var doctorAuth = DoctorAuthorizationService.authorizeDoctor(phone);
      if (doctorAuth.ok && doctorAuth.data && doctorAuth.data.authorized === true) {
        var entryResult = DoctorControlEntry.enter(doctorAuth.data);
        if (!entryResult.ok) return entryResult;
        // M4-C Continuation: routing-only hand-off of the accepted entry
        // context + raw message to the doctor interaction boundary. Router
        // parses nothing; typeof guard keeps older/partial bundles
        // fail-closed on the read-only M4-A entry result.
        if (typeof DoctorControlInteractionService !== 'undefined') {
          return DoctorControlInteractionService.handle(
            entryResult.data.controlContext,
            message
          );
        }
        return entryResult;
      }
    }

    // ADR-017: both verified patient channels dispatch the same canonical
    // recovery command through this existing Router. Phone identity comes
    // exclusively from the normalized, authenticated inbound context.
    if (message === 'PATIENT_RECOVER_BOOKING') {
      if (typeof PatientBookingRecoveryService === 'undefined' || !PatientBookingRecoveryService ||
          typeof PatientBookingRecoveryService.recover !== 'function') {
        return Result.fail('PATIENT_BOOKING_RECOVERY_UNAVAILABLE',
          'Patient booking recovery application boundary is unavailable');
      }
      return PatientBookingRecoveryService.recover(phone);
    }

    // BookingService owns the single fresh Conversation lookup. Ordinary
    // states are handled there; special states return a bounded route directive.
    if (typeof BookingService === 'undefined' ||
        !BookingService ||
        typeof BookingService.handleIncomingMessageFromRouter !== 'function') {
      return Result.fail('BOOKING_ROUTER_HANDOFF_UNAVAILABLE',
        'BookingService router handoff boundary is unavailable');
    }
    var bookingDispatchResult = BookingService.handleIncomingMessageFromRouter(phone, message);
    if (!bookingDispatchResult || !bookingDispatchResult.ok) {
      return bookingDispatchResult || Result.fail('BOOKING_ROUTER_HANDOFF_FAILED',
        'BookingService returned no dispatch Result');
    }
    var routeDirective = bookingDispatchResult.data && bookingDispatchResult.data._routerDispatch;
    if (!routeDirective) return bookingDispatchResult;
    var currentState = routeDirective.conversationState;
    var normalizedMessage = (message || '').trim();

    // ─────────────────────────────
    // 4. BOOKED consistency gate
    //    Conversation.state is not authoritative proof of an active
    //    appointment. The Application reconciliation boundary checks the
    //    authoritative Availability rows before any BOOKED dispatch.
    //    A typeof guard preserves fail-closed operation of older/partial
    //    bundles that do not contain the new boundary yet.
    // ─────────────────────────────
    if (currentState === Config.VOCABULARY.CONVERSATION_STATE.BOOKED &&
        typeof ActiveAppointmentReconciliationService !== 'undefined') {
      var reconciliationResult = ActiveAppointmentReconciliationService.reconcileBookedConversation(phone);
      if (!reconciliationResult.ok) return reconciliationResult;

      if (reconciliationResult.data && reconciliationResult.data.staleCleared === true) {
        return Result.ok({
          reply: reconciliationResult.data.reply,
          conversationState: reconciliationResult.data.conversationState
        });
      }
    }

    // ─────────────────────────────
    // 5. التوجيه حسب جدول الحالات
    // ─────────────────────────────

    // --- PATIENT-RESCHEDULING-INTERACTIVE-v1: persisted patient flow ---
    // The Router performs routing only. The application boundary owns phase
    // validation, expiry, intent parsing, candidate freshness and all writes.
    // Doctor authorization has already returned above; these are patient-only
    // states and must never fall through to ordinary booking handling.
    var rescheduleStates = [
      'RESCHEDULE_MENU',
      'RESCHEDULE_DATE_SELECTION',
      'RESCHEDULE_BUS_SELECTION',
      'RESCHEDULE_CONFIRMATION',
      'RESCHEDULE_PROCESSING'
    ];
    if (rescheduleStates.indexOf(currentState) !== -1) {
      if (typeof PatientRescheduleService === 'undefined' ||
          !PatientRescheduleService ||
          typeof PatientRescheduleService.handleIncomingMessage !== 'function') {
        return Result.fail(
          'RESCHEDULE_SERVICE_UNAVAILABLE',
          'Patient rescheduling session is active but its application boundary is unavailable'
        );
      }
      return PatientRescheduleService.handleIncomingMessage(phone, message, {
        channel: declaredChannel || 'WHATSAPP'
      });
    }

    // --- M4-F: WAITING_DISRUPTION_CONFIRMATION → PatientDisruptionService ---
    // Routing-only hand-off. The Router does not inspect expiry, does not
    // parse the response, does not mutate Slots/Calendar/B6, and does not
    // send WhatsApp. PatientDisruptionService owns the interaction semantics.
    // Reached only by patient rows: the M4-A doctor gate returns earlier, and
    // doctor states are disjoint from this one.
    if (currentState === Config.VOCABULARY.CONVERSATION_STATE.WAITING_DISRUPTION_CONFIRMATION) {
      if (typeof PatientDisruptionService !== 'undefined') {
        return PatientDisruptionService.handleIncomingMessage(phone, message);
      }
      return BookingService.handleUnsupportedRouterState(phone);
    }

    // --- PATIENT-RESCHEDULING-INTERACTIVE-v1 entry ---
    // Both appointment lifecycle states enter the same interactive flow;
    // the application boundary receives only the authoritative source status.
    if (currentState === Config.VOCABULARY.CONVERSATION_STATE.WAITING_CONFIRMATION
        && normalizedMessage === '2') {
      if (typeof PatientRescheduleService === 'undefined' ||
          typeof PatientRescheduleService.begin !== 'function') {
        return Result.fail('RESCHEDULE_SERVICE_UNAVAILABLE',
          'Patient rescheduling application boundary is unavailable');
      }
      return PatientRescheduleService.begin(phone, Config.VOCABULARY.STATUS.RESERVED, declaredChannel || 'WHATSAPP');
    }

    if (currentState === Config.VOCABULARY.CONVERSATION_STATE.BOOKED
        && normalizedMessage === '2') {
      if (typeof PatientRescheduleService === 'undefined' ||
          typeof PatientRescheduleService.begin !== 'function') {
        return Result.fail('RESCHEDULE_SERVICE_UNAVAILABLE',
          'Patient rescheduling application boundary is unavailable');
      }
      return PatientRescheduleService.begin(phone, Config.VOCABULARY.STATUS.CONFIRMED, declaredChannel || 'WHATSAPP');
    }

    // --- BOOKED + "3" → إلغاء ---
    if (currentState === Config.VOCABULARY.CONVERSATION_STATE.BOOKED
        && normalizedMessage === '3') {
      return CancelService.cancelAppointment(phone);
    }

    // Remaining Router-owned state: BOOKED with a non-action message.
    return BookingService.handleBookedFallback();
  }
};
