/**
 * ═══════════════════════════════════════
 * CONTRACT — TelegramAdapter (inbound T2 + outbound T4)
 * ═══════════════════════════════════════
 * Telegram gateway contract — حدود النقل لقناة Telegram.
 *
 * الصادر: يرسل طلبًا موقّعًا إلى Cloudflare Telegram Worker؛ لا يحتفظ Apps Script
 * بتوكن البوت ولا يتصل بـ Telegram Bot API مباشرة.
 *
 * يضمن:
 * - التحقق من Envelope الوارد الموقّع من Worker.
 * - تطبيع الحدث والتحقق من هوية المحادثة الخاصة.
 * - التحقق من ملكية جهة الاتصال وأزرار المريض فقط.
 * - الإرسال إلى Cloudflare Worker /hub_send ثم Telebot Creator Hub.
 *
 * لا يملك منطق الهوية أو الحجز أو تخزين المحادثات.
 */
const TelegramAdapter = {
  CHANNEL: 'TELEGRAM',
  PROVIDER: 'TELEGRAM_BOT',

  GATEWAY_VERSION: 'v1',
  GATEWAY_MAX_AGE_MS: 5 * 60 * 1000,

  MAX_TEXT_LENGTH: 4096,
  MIN_PHONE_DIGITS: 8,
  MAX_PHONE_DIGITS: 15,

  PROPERTY_KEYS: {
    ENABLED: 'TELEGRAM_ENABLED',
    GATEWAY_SECRET: 'TELEGRAM_GATEWAY_SECRET',
    EXPECTED_BOT_ID: 'TELEGRAM_EXPECTED_BOT_ID',
    HUB_URL: 'TELEGRAM_HUB_SEND_URL',
    HUB_SEND_SECRET: 'TELEGRAM_HUB_SEND_SECRET',
    CLINIC_SLUG: 'TELEGRAM_CLINIC_SLUG'
  },

  MAX_REPLY_LENGTH: 4096,
  MAX_INLINE_BUTTONS: 10,
  MAX_BUTTON_TEXT: 40,
  CALLBACK_PREFIX: '/hz ',
  DEFAULT_CONTACT_LABEL: 'مشاركة رقمي',

  MESSAGE_TYPES: { TEXT: 'TEXT', BUTTON: 'BUTTON', CONTACT: 'CONTACT' },

  // Patient-only shared HAMZAWE intent catalog. Resolved lazily so this
  // adapter remains safe under Apps Script's cross-file load ordering.
  PATIENT_BUTTON_MAP: null,
  _patientButtonMap: function() {
    return PatientInteractiveIntentMap;
  },

  // تسميات أزرار المريض، مطابقة لكتالوج قوالب واتساب
  // (docs/operations/WHATSAPP_META_TEMPLATES_CATALOG_v1.md).
  PATIENT_BUTTON_LABELS: {
    HAMZAWE_CONFIRM: 'تأكيد الحجز',
    HAMZAWE_CHANGE: 'تغيير الموعد',
    HAMZAWE_CANCEL: 'إلغاء الموعد',
    HAMZAWE_DECLINE: 'رفض الموعد البديل',
    HAMZAWE_START_BOOKING: 'حجز موعد',
    HAMZAWE_RECOVER_BOOKING: 'إعادة بدء الحجز',
    RESCHEDULE_NEAREST: 'أقرب المواعيد',
    RESCHEDULE_THIS_WEEK: 'الأيام السبعة القادمة',
    RESCHEDULE_NEXT_WEEK: 'الأسبوع القادم',
    RESCHEDULE_CUSTOM_DATE: 'تاريخ مخصص',
    RESCHEDULE_SELECT_DATE: 'تاريخ محدد',
    RESCHEDULE_NEXT_PAGE: 'التالي',
    RESCHEDULE_PREVIOUS_PAGE: 'السابق',
    RESCHEDULE_CONFIRM: 'تأكيد',
    RESCHEDULE_BACK: 'رجوع',
    RESCHEDULE_CANCEL: 'إلغاء'
  },

  // تسميات تتغير بحسب نوع الرسالة: زر التأكيد في اقتراح الموعد البديل يؤكد
  // الموعد البديل لا الحجز الأول.
  KIND_BUTTON_LABELS: {
    DISRUPTION_PROPOSAL: {
      HAMZAWE_CONFIRM: 'تأكيد الموعد البديل',
      HAMZAWE_DECLINE: 'رفض الموعد البديل'
    }
  },

  /**
   * مفتاح التفعيل. القيمة الحرفية 'true' فقط تفعّل القناة؛ أي غياب أو فشل
   * قراءة = معطّلة (Fail-closed).
   * @returns {boolean}
   */
  isEnabled: function() {
    try {
      var value = PropertiesService.getScriptProperties()
        .getProperty(this.PROPERTY_KEYS.ENABLED);
      return value === 'true';
    } catch (e) {
      return false;
    }
  },

  /**
   * @param {Object} e - Apps Script doPost event
   * @returns {Object|null} الحدث الموحد أو null
   */
  parseIncomingPayload: function(e) {
    try {
      var payload = JSON.parse(e.postData.contents || '');
      var envelope = payload && payload.event ? payload : null;
      if (!envelope) return null;

      var verify = this._verifyGatewayEnvelope(envelope);
      if (!verify.ok) return null;

      var event = envelope.event;
      var expectedBotId = PropertiesService.getScriptProperties()
        .getProperty(this.PROPERTY_KEYS.EXPECTED_BOT_ID);
      if (!expectedBotId || String(event.botId || '') !== expectedBotId) return null;

      if (event.channel !== this.CHANNEL) return null;
      if (event.eventType !== 'MESSAGE') return null;

      var externalId = this._numericString(event.externalId);
      var fromId = this._numericString(event.fromId);
      if (!externalId || !fromId || externalId !== fromId) return null;

      var messageId = typeof event.messageId === 'string' ? event.messageId : '';
      if (messageId.length > 80 || !/^(?:tg_[1-9][0-9]{0,19}(?:_[1-9][0-9]{0,19})?|tg_cb_[A-Za-z0-9_-]{1,64})$/.test(messageId)) return null;

      var timestampMs = Number(event.timestampMs);
      if (!isFinite(timestampMs) || timestampMs <= 0) return null;

      var messageType = String(event.messageType || '');
      var canonicalMessage = '';
      var buttonPayload = null;
      var contact = null;

      if (messageType === this.MESSAGE_TYPES.TEXT) {
        if (typeof event.text !== 'string' || event.text.length > this.MAX_TEXT_LENGTH) return null;
        canonicalMessage = event.text;
      } else if (messageType === this.MESSAGE_TYPES.BUTTON) {
        buttonPayload = String(event.buttonPayload || '');
        var patientButtonMap = this._patientButtonMap();
        if (Object.prototype.hasOwnProperty.call(patientButtonMap, buttonPayload)) {
          canonicalMessage = patientButtonMap[buttonPayload];
        } else if (/^(RESCHEDULE_SELECT_SLOT|RESCHEDULE_SELECT_DATE):[A-Za-z0-9_-]{1,56}$/.test(buttonPayload)) {
          canonicalMessage = buttonPayload;
        } else {
          return null;
        }
      } else if (messageType === this.MESSAGE_TYPES.CONTACT) {
        if (!event.contact || typeof event.contact !== 'object') return null;
        var userId = this._numericString(event.contact.userId);
        contact = {
          phone: this.normalizeContactPhone(event.contact.phone),
          ownedBySender: userId !== '' && userId === fromId
        };
      } else {
        return null;
      }

      return {
        eventType: 'MESSAGE',
        channel: this.CHANNEL,
        provider: this.PROVIDER,
        externalId: externalId,
        fromId: fromId,
        messageId: messageId,
        messageType: messageType,
        message: canonicalMessage,
        buttonPayload: buttonPayload,
        contact: contact,
        timestampMs: timestampMs
      };
    } catch (err) {
      return null;
    }
  },

  /**
   * أرقام فقط. لا يُفترض أن Telegram يرسل الرقم بصيغة محددة، فتُزال كل
   * الأحرف غير الرقمية (+ والمسافات والشرطات والأقواس) ثم يُتحقق من الطول.
   * @param {*} raw
   * @returns {string} أرقام فقط، أو '' إذا لم يكن الرقم صالحًا
   */
  normalizeContactPhone: function(raw) {
    if (typeof raw !== 'string' && typeof raw !== 'number') return '';
    var digits = String(raw).replace(/\D/g, '');
    if (digits.length < this.MIN_PHONE_DIGITS || digits.length > this.MAX_PHONE_DIGITS) return '';
    return digits;
  },

  /**
   * يبني reply_markup لتيليغرام من deliveryOptions الموحد للردود:
   *  - requestContact  -> زر مشاركة جهة الاتصال (لوحة مفاتيح مؤقتة).
   *  - interactiveButtons [{id, title}] أو buttonPayloads [id] -> أزرار inline
   *    لأزرار المريض فقط؛ أي معرّف خارج PATIENT_BUTTON_MAP (ومنه الطبيب)
   *    يُسقط زره ويبقى النص.
   *  - interactiveList وأي شكل آخر -> لا أزرار (النص يكفي).
   * callback_data = '/hz ' + معرّف الزر، وهي مساحة أسماء الأزرار المعتمدة داخل HAMZAWE.
   * @returns {Object|null}
   */
  buildReplyMarkup: function(deliveryOptions) {
    if (!deliveryOptions || typeof deliveryOptions !== 'object') return null;

    if (deliveryOptions.requestContact) {
      var requested = deliveryOptions.requestContact;
      var label = requested && typeof requested.buttonLabel === 'string' && requested.buttonLabel
        ? requested.buttonLabel.slice(0, this.MAX_BUTTON_TEXT)
        : this.DEFAULT_CONTACT_LABEL;
      return {
        keyboard: [[{ text: label, request_contact: true }]],
        resize_keyboard: true,
        one_time_keyboard: true
      };
    }

    var entries = [];
    var i;
    if (Array.isArray(deliveryOptions.interactiveButtons)) {
      for (i = 0; i < deliveryOptions.interactiveButtons.length; i++) {
        var b = deliveryOptions.interactiveButtons[i];
        entries.push({ id: b && b.id, title: b && b.title, description: b && b.description });
      }
    } else if (Array.isArray(deliveryOptions.buttonPayloads)) {
      for (i = 0; i < deliveryOptions.buttonPayloads.length; i++) {
        entries.push({ id: deliveryOptions.buttonPayloads[i], title: null });
      }
    }

    var kind = deliveryOptions.kind || deliveryOptions.templateKind;
    var kindLabels = typeof kind === 'string' &&
      Object.prototype.hasOwnProperty.call(this.KIND_BUTTON_LABELS, kind)
      ? this.KIND_BUTTON_LABELS[kind]
      : null;

    var rows = [];
    var patientButtonMap = this._patientButtonMap();
    for (i = 0; i < entries.length && rows.length < this.MAX_INLINE_BUTTONS; i++) {
      var id = entries[i].id;
      if (typeof id !== 'string' ||
          (!Object.prototype.hasOwnProperty.call(patientButtonMap, id) &&
           !/^(RESCHEDULE_SELECT_SLOT|RESCHEDULE_SELECT_DATE):[A-Za-z0-9_-]{1,56}$/.test(id))) {
        continue;
      }
      var title = typeof entries[i].title === 'string' && entries[i].title.trim()
        ? entries[i].title.trim()
        : (kindLabels && kindLabels[id]) || this.PATIENT_BUTTON_LABELS[id];
      if (typeof entries[i].description === 'string' && entries[i].description.trim()) {
        title += ' — ' + entries[i].description.trim();
      }
      rows.push([{ text: title.slice(0, this.MAX_BUTTON_TEXT), callback_data: this.CALLBACK_PREFIX + id }]);
    }
    return rows.length > 0 ? { inline_keyboard: rows } : null;
  },

  /**
   * يرسل رسالة إلى Cloudflare Telegram Worker؛ Worker وحده يملك Bot Token.
   * ترسل سياسات التذكير retryAmbiguous=false لمنع POST ثانٍ بعد نتيجة غامضة؛
   * بقية المستدعين يحتفظون بسلوك إعادة المحاولة الافتراضي السابق.
   */
  sendMessage: function(chatId, text, replyMarkup, requestId, sendPolicy) {
    if (!this._numericString(chatId) || typeof text !== 'string' || text === '' ||
        typeof requestId !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(requestId)) {
      return Result.fail('INVALID_ARGUMENT', 'A numeric chatId, non-empty text and a requestId are required');
    }
    var retryAmbiguous = !(sendPolicy && sendPolicy.retryAmbiguous === false);
    var props = PropertiesService.getScriptProperties();
    var hubUrl = props.getProperty(this.PROPERTY_KEYS.HUB_URL);
    var secret = props.getProperty(this.PROPERTY_KEYS.HUB_SEND_SECRET);
    var clinic = props.getProperty(this.PROPERTY_KEYS.CLINIC_SLUG);
    if (!hubUrl || !secret || !clinic ||
        !/^https:\/\/[A-Za-z0-9.-]+(?::[0-9]+)?\/hub_send$/.test(hubUrl) ||
        !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(clinic)) {
      return Result.fail('TELEGRAM_NOT_CONFIGURED', 'Hub send configuration is incomplete');
    }
    var hasButtons = !!(replyMarkup && (
      (Array.isArray(replyMarkup.inline_keyboard) && replyMarkup.inline_keyboard.length > 0) ||
      (Array.isArray(replyMarkup.keyboard) && replyMarkup.keyboard.length > 0)
    ));
    var oneTapNote = 'ملاحظة: يرجى الضغط على الزر مرة واحدة فقط.';
    var outgoingText = text;
    var suppressOneTapNote = !!(sendPolicy && sendPolicy.suppressOneTapNote === true);
    if (hasButtons && !suppressOneTapNote && outgoingText.indexOf(oneTapNote) === -1) {
      outgoingText = outgoingText.slice(0, Math.max(0, this.MAX_REPLY_LENGTH - oneTapNote.length - 2)) + '\n\n' + oneTapNote;
    }
    var payload = {
      clinic: clinic,
      timestampMs: Clock.now().getTime(),
      requestId: requestId,
      op: 'sendMessage',
      chatId: String(chatId),
      text: outgoingText.slice(0, this.MAX_REPLY_LENGTH)
    };
    if (replyMarkup) payload.replyMarkup = replyMarkup;

    // Default behavior retains the legacy retry. Reminder sends opt out
    // because an ambiguous result may follow upstream acceptance; TBC's
    // bounded request ring is not a durable idempotency guarantee.
    var body = JSON.stringify(payload);
    var signature = this._hmacHex(body, secret);
    var firstFailure = null;
    // Once any attempt has an ambiguous outcome, a later rejection cannot
    // prove that the earlier request was not delivered. Preserve UNKNOWN so
    // callers never trigger a cross-channel fallback after a possible send.
    function failOrPreserveAmbiguous(code, message) {
      var failure = firstFailure || { code: code, message: message };
      return Result.fail(failure.code, failure.message);
    }
    for (var attempt = 0; attempt < 2; attempt++) {
      var response;
      try {
        response = UrlFetchApp.fetch(hubUrl, {
          method: 'post', contentType: 'application/json', payload: body,
          headers: { 'X-Hub-Signature': signature }, muteHttpExceptions: true,
          followRedirects: false
        });
      } catch (e) {
        var exceptionName = e && typeof e.name === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,39}$/.test(e.name)
          ? e.name : 'UnknownError';
        if (!firstFailure) firstFailure = {
          code: 'TELEGRAM_HUB_UNREACHABLE',
          message: 'FETCH_EXCEPTION_' + exceptionName + '_ATTEMPT_1'
        };
        if (!retryAmbiguous) return Result.fail(firstFailure.code, firstFailure.message);
        continue;
      }
      var status = response.getResponseCode();
      var answer = null;
      try { answer = JSON.parse(response.getContentText()); }
      catch (e) {
        if (status >= 500) {
          if (!firstFailure) firstFailure = { code: 'TELEGRAM_HUB_UNREACHABLE', message: 'HTTP_STATUS_' + status };
          if (!retryAmbiguous) return Result.fail(firstFailure.code, firstFailure.message);
          continue;
        }
        if (status >= 400) {
          return failOrPreserveAmbiguous('TELEGRAM_HUB_REJECTED', 'HTTP_STATUS_' + status);
        }
        return Result.fail('TELEGRAM_HUB_BAD_RESPONSE', 'HTTP_200_RESPONSE_NOT_JSON');
      }
      if (status >= 500) {
        if (answer && answer.error === 'bot_blocked') {
          return failOrPreserveAmbiguous('TELEGRAM_BOT_BLOCKED', 'WORKER_REJECTED_BOT_BLOCKED');
        }
        // These Worker responses are emitted before the upstream Hub send.
        // They prove no Telegram delivery attempt was made.
        if (answer && (
          answer.error === 'HUB_SEND_NOT_CONFIGURED' ||
          answer.error === 'HUB_WEBHOOK_URL_INVALID'
        )) {
          return failOrPreserveAmbiguous('TELEGRAM_NOT_CONFIGURED', 'WORKER_REJECTED_CONFIGURATION');
        }
        if (answer && answer.error === 'TELEGRAM_HUB_REDIRECT_REJECTED') {
          return failOrPreserveAmbiguous('TELEGRAM_HUB_REJECTED', 'WORKER_REJECTED_REDIRECT');
        }
        // A timeout, upstream 5xx, or malformed upstream response is
        // ambiguous: the Hub may already have accepted the message.
        if (!firstFailure) firstFailure = { code: 'TELEGRAM_HUB_UNREACHABLE', message: 'HTTP_STATUS_' + status };
        if (!retryAmbiguous) return Result.fail(firstFailure.code, firstFailure.message);
        continue;
      }
      if (status !== 200) {
        var statusError = answer && typeof answer.error === 'string' &&
          /^[a-z][a-z0-9_]{0,39}$/.test(answer.error) ? answer.error : 'unknown';
        return failOrPreserveAmbiguous(
          statusError === 'bot_blocked' ? 'TELEGRAM_BOT_BLOCKED' : 'TELEGRAM_HUB_REJECTED',
          'WORKER_REJECTED_' + statusError.toUpperCase()
        );
      }
      if (answer && answer.ok === true) {
        return Result.ok({
          duplicate: answer.duplicate === true,
          telegramMessageId: answer.telegramMessageId === undefined ? null : answer.telegramMessageId
        });
      }
      var rawError = answer && typeof answer.error === 'string' ? answer.error : 'unknown';
      var safeError = /^[a-z][a-z0-9_]{0,39}$/.test(rawError) ? rawError : 'unclassified';
      return failOrPreserveAmbiguous(
        safeError === 'bot_blocked' ? 'TELEGRAM_BOT_BLOCKED' : 'TELEGRAM_HUB_REJECTED',
        'WORKER_REJECTED_' + safeError.toUpperCase()
      );
    }
    return Result.fail(firstFailure.code, firstFailure.message);
  },

  _hmacHex: function(data, secret) {
    var digest = Utilities.computeHmacSha256Signature(data, secret, Utilities.Charset.UTF_8);
    return digest.map(function(byte) {
      var n = (byte + 256) % 256;
      var h = n.toString(16);
      return h.length === 1 ? '0' + h : h;
    }).join('');
  },

  _numericString: function(value) {
    if (typeof value === 'number' && isFinite(value) && value > 0 && Math.floor(value) === value) {
      value = String(value);
    }
    return typeof value === 'string' && /^[0-9]{1,20}$/.test(value) ? value : '';
  },

  _verifyGatewayEnvelope: function(envelope) {
    if (envelope.gatewayVersion !== this.GATEWAY_VERSION) {
      return Result.fail('INVALID_GATEWAY_VERSION', 'Unsupported gateway envelope version');
    }

    var timestampMs = Number(envelope.gatewayTimestampMs);
    if (!isFinite(timestampMs) ||
        Math.abs(Clock.now().getTime() - timestampMs) > this.GATEWAY_MAX_AGE_MS) {
      return Result.fail('STALE_GATEWAY_EVENT', 'Gateway event is outside the accepted age window');
    }

    var secret = PropertiesService.getScriptProperties().getProperty(
      this.PROPERTY_KEYS.GATEWAY_SECRET
    );
    if (!secret || !envelope.signature || !envelope.event) {
      return Result.fail('GATEWAY_AUTH_CONFIG_MISSING', 'Gateway authentication material is incomplete');
    }

    var canonical = JSON.stringify(envelope.event);
    var expected = this._hmacHex(canonical, secret);

    if (!this._constantTimeEqual(expected, String(envelope.signature))) {
      return Result.fail('INVALID_GATEWAY_SIGNATURE', 'Gateway signature verification failed');
    }

    return Result.ok({ verified: true });
  },

  _constantTimeEqual: function(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
    var different = 0;
    for (var i = 0; i < a.length; i++) different |= a.charCodeAt(i) ^ b.charCodeAt(i);
    return different === 0;
  }
};
