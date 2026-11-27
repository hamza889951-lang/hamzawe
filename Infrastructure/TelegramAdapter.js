/**
 * ═══════════════════════════════════════
 * CONTRACT — TelegramAdapter (inbound T2 + outbound T4)
 * ═══════════════════════════════════════
 * Telegram gateway contract — حدود النقل لقناة Telegram.
 *
 * الصادر (T4): يرسل عبر Hub فقط (طلب موقّع إلى /hub_send)، لا يتصل بـ Telegram
 * API مباشرة ولا يحمل توكن البوت. كل طلب يحمل requestId يمنع Hub تكرار الإرسال
 * عند إعادة المحاولة، ومحاولة واحدة إضافية فقط عند فشل النقل أو HTTP >= 500.
 *
 * يضمن:
 * - التحقق من envelope الوارد من Worker العيادة: الإصدار، وعمر الحدث،
 *   وتوقيع HMAC-SHA256 على JSON.stringify(event) بسر مستقل
 *   (TELEGRAM_GATEWAY_SECRET)، ومطابقة botId مع TELEGRAM_EXPECTED_BOT_ID.
 *   يتبع نفس نمط WhatsAppAdapter دون مشاركة أي سر أو كود معه (عزل القنوات).
 * - تطبيع الحدث إلى شكل موحد دون أي تفسير للهوية: لا يُنتج `phone` لحدث
 *   عادي، لأن الهوية (رقم الهاتف) تُحسم في ChannelIdentityService.
 * - تنظيف رقم جهة الاتصال إلى أرقام فقط (8 إلى 15 خانة).
 * - إعادة التحقق من ملكية الرقم: ownedBySender لا تكون true إلا إذا كان
 *   contact.userId رقميًا ويساوي fromId.
 * - ترجمة أزرار المريض فقط إلى الأوامر الموحدة. أي معرّف آخر (ومنه كل
 *   معرّفات الطبيب) يُرفض: Fail-closed.
 * - الحدث يُقبل من محادثة خاصة فقط (externalId === fromId، أرقام موجبة).
 * - إرجاع null عند أي خلل (لا استثناءات).
 *
 * لا يضمن / لا يفعل:
 * - لا اتصال بـ Telegram API (التوكن عند Hub فقط). UrlFetchApp يُستخدم لـ Hub وحده.
 * - لا ربط للهوية ولا قراءة لأي ورقة.
 * - لا يعتمد على Telegram update_id (غير موجود في رسائل المنصة الفعلية)؛
 *   معرّف الرسالة يأتي جاهزًا من Worker بصيغة tg_<chat>_<msg> أو tg_cb_<id>.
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
    HUB_INGRESS_SECRET: 'TELEGRAM_HUB_INGRESS_SECRET',
    EXPECTED_BOT_ID: 'TELEGRAM_EXPECTED_BOT_ID',
    HUB_URL: 'TELEGRAM_HUB_URL',
    HUB_SEND_SECRET: 'TELEGRAM_HUB_SEND_SECRET',
    CLINIC_SLUG: 'TELEGRAM_CLINIC_SLUG'
  },

  HUB_VERSION: 'v1',
  HUB_SEND_ATTEMPTS: 2,
  MAX_REPLY_LENGTH: 4096,
  MAX_INLINE_BUTTONS: 3,
  MAX_BUTTON_TEXT: 40,
  CALLBACK_PREFIX: '/hz ',
  DEFAULT_CONTACT_LABEL: 'مشاركة رقمي',

  MESSAGE_TYPES: { TEXT: 'TEXT', BUTTON: 'BUTTON', CONTACT: 'CONTACT' },

  // أزرار المريض فقط. معرّفات الطبيب غير موجودة هنا عمدًا: تحكم الطبيب
  // يبقى على واتساب، وأي زر خارج هذه الخريطة يُرفض.
  PATIENT_BUTTON_MAP: {
    HAMZAWE_CONFIRM: '1',
    HAMZAWE_CHANGE: '2',
    HAMZAWE_CANCEL: '3',
    HAMZAWE_DECLINE: '2',
    HAMZAWE_START_BOOKING: 'START_BOOKING',
    RESCHEDULE_NEAREST: 'RESCHEDULE_NEAREST',
    RESCHEDULE_THIS_WEEK: 'RESCHEDULE_THIS_WEEK',
    RESCHEDULE_NEXT_WEEK: 'RESCHEDULE_NEXT_WEEK',
    RESCHEDULE_CUSTOM_DATE: 'RESCHEDULE_CUSTOM_DATE',
    RESCHEDULE_SELECT_DATE: 'RESCHEDULE_SELECT_DATE',
    RESCHEDULE_NEXT_PAGE: 'RESCHEDULE_NEXT_PAGE',
    RESCHEDULE_PREVIOUS_PAGE: 'RESCHEDULE_PREVIOUS_PAGE',
    RESCHEDULE_CONFIRM: 'RESCHEDULE_CONFIRM',
    RESCHEDULE_BACK: 'RESCHEDULE_BACK',
    RESCHEDULE_CANCEL: 'RESCHEDULE_CANCEL'
  },

  // تسميات أزرار المريض، مطابقة لكتالوج قوالب واتساب
  // (docs/operations/WHATSAPP_META_TEMPLATES_CATALOG_v1.md).
  PATIENT_BUTTON_LABELS: {
    HAMZAWE_CONFIRM: 'تأكيد الحجز',
    HAMZAWE_CHANGE: 'تغيير الموعد',
    HAMZAWE_CANCEL: 'إلغاء الموعد',
    HAMZAWE_DECLINE: 'رفض الموعد البديل',
    HAMZAWE_START_BOOKING: 'حجز موعد',
    RESCHEDULE_NEAREST: 'أقرب المواعيد',
    RESCHEDULE_THIS_WEEK: 'هذا الأسبوع',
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
      if (payload && payload.signedPayload) return this._parseDirectHubPayload(payload);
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
      if (messageId.length > 80 || !/^tg_(?:cb_)?[0-9]+(?:_[0-9]+)?$/.test(messageId)) return null;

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
        if (Object.prototype.hasOwnProperty.call(this.PATIENT_BUTTON_MAP, buttonPayload)) {
          canonicalMessage = this.PATIENT_BUTTON_MAP[buttonPayload];
        } else if (/^(RESCHEDULE_SELECT_SLOT|RESCHEDULE_SELECT_DATE):[A-Za-z0-9_-]{1,100}$/.test(buttonPayload)) {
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
   * Direct Telebot Creator Hub ingress. The signature covers the exact
   * signedPayload string because Apps Script Web Apps do not expose request
   * headers to doPost(e).
   */
  _parseDirectHubPayload: function(wrapper) {
    try {
      var raw = wrapper.signedPayload;
      var signature = String(wrapper.signature || '');
      if (typeof raw !== 'string' || raw.length > 16384 ||
          !/^[a-f0-9]{64}$/i.test(signature)) return null;
      var props = PropertiesService.getScriptProperties();
      var secret = props.getProperty(this.PROPERTY_KEYS.HUB_INGRESS_SECRET);
      if (!secret || !this._constantTimeEqual(this._hmacHex(raw, secret), signature.toLowerCase())) return null;
      var payload = JSON.parse(raw);
      if (!payload || payload.hubVersion !== 'v1') return null;
      var timestampMs = Number(payload.timestampMs);
      if (!isFinite(timestampMs) || timestampMs <= 0 ||
          Math.abs(Clock.now().getTime() - timestampMs) > this.GATEWAY_MAX_AGE_MS) return null;
      var expectedClinic = props.getProperty(this.PROPERTY_KEYS.CLINIC_SLUG);
      var expectedBotId = props.getProperty(this.PROPERTY_KEYS.EXPECTED_BOT_ID);
      if (!expectedClinic || String(payload.clinic || '') !== expectedClinic ||
          !expectedBotId || String(payload.botId || '') !== expectedBotId) return null;
      var update = payload.update;
      if (!update || typeof update !== 'object') return null;
      var externalId = this._numericString(update.chatId);
      var fromId = this._numericString(update.fromId);
      if (!externalId || !fromId || externalId !== fromId) return null;
      var kind = String(update.kind || '');
      var messageId = String(update.messageId || '');
      // Telegram callback_query.id is an opaque string, not a numeric message id.
      // Keep the existing numeric format for ordinary messages, but accept a
      // bounded Telegram-safe callback identifier and require an exact binding.
      if (kind === 'callback') {
        var callbackId = String(update.callbackId || '');
        if (!/^[A-Za-z0-9_-]{1,64}$/.test(callbackId) ||
            messageId !== 'tg_cb_' + callbackId || messageId.length > 80) return null;
      } else if (!/^tg_[0-9]{1,20}_[0-9]{1,20}$/.test(messageId) || messageId.length > 80) {
        return null;
      }
      var messageType = 'TEXT';
      var message = '';
      var buttonPayload = null;
      var contact = null;
      if (kind === 'callback') {
        buttonPayload = String(update.callbackData || '');
        if (buttonPayload.indexOf(this.CALLBACK_PREFIX) === 0) buttonPayload = buttonPayload.slice(this.CALLBACK_PREFIX.length);
        if (Object.prototype.hasOwnProperty.call(this.PATIENT_BUTTON_MAP, buttonPayload)) {
          message = this.PATIENT_BUTTON_MAP[buttonPayload];
        } else if (/^(RESCHEDULE_SELECT_SLOT|RESCHEDULE_SELECT_DATE):[A-Za-z0-9_-]{1,100}$/.test(buttonPayload)) {
          message = buttonPayload;
        } else {
          return null;
        }
        messageType = 'BUTTON';
      } else if (kind === 'message') {
        if (update.contact && typeof update.contact === 'object') {
          messageType = 'CONTACT';
          var userId = this._numericString(update.contact.userId);
          contact = { phone: this.normalizeContactPhone(update.contact.phone), ownedBySender: userId !== '' && userId === fromId };
        } else {
          if (typeof update.text !== 'string' || update.text.length > this.MAX_TEXT_LENGTH) return null;
          message = update.text;
        }
      } else {
        return null;
      }
      var dateS = Number(update.dateS);
      if (!isFinite(dateS) || dateS <= 0) return null;
      return {
        eventType: 'MESSAGE', channel: this.CHANNEL, provider: this.PROVIDER,
        externalId: externalId, fromId: fromId, messageId: messageId,
        messageType: messageType, message: message, buttonPayload: buttonPayload,
        contact: contact, timestampMs: dateS * 1000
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
   * callback_data = '/hz ' + معرّف الزر، وهي الصيغة التي تشترطها المنصة وHub.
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
        entries.push({ id: b && b.id, title: b && b.title });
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
    for (i = 0; i < entries.length && rows.length < this.MAX_INLINE_BUTTONS; i++) {
      var id = entries[i].id;
      if (typeof id !== 'string' ||
          (!Object.prototype.hasOwnProperty.call(this.PATIENT_BUTTON_MAP, id) &&
           !/^(RESCHEDULE_SELECT_SLOT|RESCHEDULE_SELECT_DATE):[A-Za-z0-9_-]{1,100}$/.test(id))) {
        continue;
      }
      var title = typeof entries[i].title === 'string' && entries[i].title.trim()
        ? entries[i].title.trim().slice(0, this.MAX_BUTTON_TEXT)
        : (kindLabels && kindLabels[id]) || this.PATIENT_BUTTON_LABELS[id];
      rows.push([{ text: title, callback_data: this.CALLBACK_PREFIX + id }]);
    }
    return rows.length > 0 ? { inline_keyboard: rows } : null;
  },

  /**
   * يرسل رسالة إلى محادثة تيليغرام عبر Hub.
   * @param {string} chatId عنوان المحادثة (أرقام)
   * @param {string} text
   * @param {Object|null} replyMarkup من buildReplyMarkup
   * @param {string} requestId مفتاح عدم التكرار لدى Hub (<= 80)
   * @returns {Result} ok({ duplicate, telegramMessageId }) | fail(code)
   *   TELEGRAM_NOT_CONFIGURED | INVALID_ARGUMENT | TELEGRAM_HUB_UNREACHABLE |
   *   TELEGRAM_HUB_BAD_RESPONSE | TELEGRAM_BOT_BLOCKED | TELEGRAM_HUB_REJECTED
   */
  sendMessage: function(chatId, text, replyMarkup, requestId) {
    if (!this._numericString(chatId) || typeof text !== 'string' || text === '' ||
        typeof requestId !== 'string' || requestId === '' || requestId.length > 80) {
      return Result.fail('INVALID_ARGUMENT', 'A numeric chatId, non-empty text and a requestId are required');
    }

    var props = PropertiesService.getScriptProperties();
    var hubUrl = props.getProperty(this.PROPERTY_KEYS.HUB_URL);
    var secret = props.getProperty(this.PROPERTY_KEYS.HUB_SEND_SECRET);
    var clinic = props.getProperty(this.PROPERTY_KEYS.CLINIC_SLUG);
    if (!hubUrl || !secret || !clinic) {
      return Result.fail('TELEGRAM_NOT_CONFIGURED', 'Hub send configuration is incomplete');
    }

    // Add a short usage hint only when this message actually carries a keyboard.
    // Keep it inside the existing message so buttons and their text stay atomic.
    var hasButtons = !!(replyMarkup && (
      (Array.isArray(replyMarkup.inline_keyboard) && replyMarkup.inline_keyboard.length > 0) ||
      (Array.isArray(replyMarkup.keyboard) && replyMarkup.keyboard.length > 0)
    ));
    var oneTapNote = 'ملاحظة: يرجى الضغط على الزر مرة واحدة فقط.';
    var outgoingText = text;
    if (hasButtons && outgoingText.indexOf(oneTapNote) === -1) {
      outgoingText = outgoingText.slice(0, Math.max(0, this.MAX_REPLY_LENGTH - oneTapNote.length - 2)) + '\n\n' + oneTapNote;
    }

    var payload = {
      hubVersion: this.HUB_VERSION,
      timestampMs: Clock.now().getTime(),
      clinic: clinic,
      requestId: requestId,
      op: 'sendMessage',
      chatId: String(chatId),
      text: outgoingText.slice(0, this.MAX_REPLY_LENGTH)
    };
    if (replyMarkup) payload.replyMarkup = replyMarkup;

    // One body, one signature, one requestId for every attempt: the Hub
    // records the requestId only after a successful send, so a retry can
    // never produce a second message.
    var body = JSON.stringify(payload);
    var signature = this._hmacHex(body, secret);

    var lastFailure = null;
    for (var attempt = 0; attempt < this.HUB_SEND_ATTEMPTS; attempt++) {
      var response;
      try {
        response = UrlFetchApp.fetch(hubUrl, {
          method: 'post',
          contentType: 'application/json',
          payload: body,
          headers: { 'X-Hub-Signature': signature },
          muteHttpExceptions: true
        });
      } catch (e) {
        // Safe diagnostic only: never persist exception.message (it may contain URL or request data).
        var exceptionName = e && typeof e.name === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,39}$/.test(e.name)
          ? e.name
          : 'UnknownError';
        lastFailure = {
          code: 'TELEGRAM_HUB_UNREACHABLE',
          message: 'FETCH_EXCEPTION_' + exceptionName + '_ATTEMPT_' + (attempt + 1)
        };
        continue;
      }

      var status = response.getResponseCode();
      if (status >= 500) {
        lastFailure = {
          code: 'TELEGRAM_HUB_UNREACHABLE',
          message: 'HTTP_STATUS_' + status + '_ATTEMPT_' + (attempt + 1)
        };
        continue;
      }
      if (status !== 200) {
        return Result.fail('TELEGRAM_HUB_UNREACHABLE', 'HTTP_STATUS_' + status);
      }

      var parsed;
      try {
        parsed = JSON.parse(response.getContentText());
      } catch (e) {
        return Result.fail('TELEGRAM_HUB_BAD_RESPONSE', 'HTTP_200_RESPONSE_NOT_JSON');
      }

      // The platform wraps the command's answer: { ok, result: { ok, ... } }.
      var answer = parsed && parsed.ok === true ? parsed.result : null;
      if (answer && answer.ok === true) {
        return Result.ok({
          duplicate: answer.duplicate === true,
          telegramMessageId: answer.telegramMessageId === undefined ? null : answer.telegramMessageId
        });
      }

      var rawHubError = answer && typeof answer.error === 'string' ? answer.error : 'unknown';
      // Keep only a short machine-readable code; never log the response body.
      var hubError = /^[a-z][a-z0-9_]{0,39}$/.test(rawHubError) ? rawHubError : 'unclassified';
      return Result.fail(
        hubError === 'bot_blocked' ? 'TELEGRAM_BOT_BLOCKED' : 'TELEGRAM_HUB_REJECTED',
        'HUB_REJECTED_' + hubError
      );
    }

    return Result.fail(lastFailure.code, lastFailure.message);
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
