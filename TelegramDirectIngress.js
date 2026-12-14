/**
 * Telegram Direct Hub Ingress — isolated transport proof of concept.
 *
 * This endpoint is intentionally NOT the production TelegramWebhook path.
 * It authenticates and normalizes a Hub request, records a sanitized trace,
 * and returns an acknowledgement. It never claims a message, resolves an
 * identity, invokes Router, touches booking data, or sends a Telegram reply.
 *
 * Request: POST ?channel=telegram-direct-poc
 * Body: { signedPayload: "<exact JSON string>", signature: "<HMAC-SHA256 hex>" }
 * signedPayload JSON: { hubVersion, timestampMs, clinic, update }
 *
 * TELEGRAM_HUB_INGRESS_SECRET must contain the existing Hub -> clinic secret
 * (same value currently used as HUB_TO_CLINIC_SECRET by the Worker), copied
 * into the isolated staging Script Properties. No new secret is generated.
 */
const TelegramDirectIngress = {
  MAX_BODY_CHARS: 64 * 1024,
  MAX_AGE_MS: 5 * 60 * 1000,
  HUB_VERSION: 'v1',
  CALLBACK_PREFIX: '/hz ',
  PROPERTY_KEYS: {
    ENABLED: 'TELEGRAM_DIRECT_POC_ENABLED',
    SECRET: 'TELEGRAM_HUB_INGRESS_SECRET',
    EXPECTED_BOT_ID: 'TELEGRAM_EXPECTED_BOT_ID',
    CLINIC_SLUG: 'TELEGRAM_CLINIC_SLUG'
  },

  handle: function(e) {
    var payload;
    try {
      var props = PropertiesService.getScriptProperties();
      if (props.getProperty(this.PROPERTY_KEYS.ENABLED) !== 'true') {
        return this._json({ ok: false, error: 'DIRECT_POC_DISABLED' });
      }

      var raw = e && e.postData && typeof e.postData.contents === 'string'
        ? e.postData.contents : '';
      if (!raw || raw.length > this.MAX_BODY_CHARS) {
        return this._json({ ok: false, error: 'INVALID_BODY' });
      }

      var outer = JSON.parse(raw);
      if (!outer || typeof outer.signedPayload !== 'string' ||
          typeof outer.signature !== 'string') {
        return this._json({ ok: false, error: 'INVALID_ENVELOPE' });
      }

      var secret = props.getProperty(this.PROPERTY_KEYS.SECRET);
      if (!secret || !this._verifyHmac(outer.signedPayload, secret, outer.signature)) {
        this._log('TELEGRAM_DIRECT_POC_REJECTED', 'INVALID_SIGNATURE');
        return this._json({ ok: false, error: 'INVALID_SIGNATURE' });
      }

      payload = JSON.parse(outer.signedPayload);
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        return this._json({ ok: false, error: 'INVALID_PAYLOAD' });
      }
      if (payload.hubVersion !== this.HUB_VERSION) {
        return this._json({ ok: false, error: 'UNSUPPORTED_HUB_VERSION' });
      }

      var nowMs = Clock.now().getTime();
      var timestampMs = Number(payload.timestampMs);
      if (!isFinite(timestampMs) || Math.abs(nowMs - timestampMs) > this.MAX_AGE_MS) {
        this._log('TELEGRAM_DIRECT_POC_REJECTED', 'STALE_REQUEST');
        return this._json({ ok: false, error: 'STALE_REQUEST' });
      }

      var expectedClinic = props.getProperty(this.PROPERTY_KEYS.CLINIC_SLUG);
      if (!expectedClinic || payload.clinic !== expectedClinic) {
        this._log('TELEGRAM_DIRECT_POC_REJECTED', 'CLINIC_MISMATCH');
        return this._json({ ok: false, error: 'CLINIC_MISMATCH' });
      }

      var expectedBotId = props.getProperty(this.PROPERTY_KEYS.EXPECTED_BOT_ID);
      if (!expectedBotId) {
        return this._json({ ok: false, error: 'BOT_ID_NOT_CONFIGURED' });
      }
      if (String(payload.botId || '') !== String(expectedBotId)) {
        this._log('TELEGRAM_DIRECT_POC_REJECTED', 'BOT_ID_MISMATCH');
        return this._json({ ok: false, error: 'BOT_ID_MISMATCH' });
      }

      var normalized = this._normalizeUpdate(payload.update, timestampMs, expectedBotId);
      if (!normalized.ok) {
        this._log('TELEGRAM_DIRECT_POC_REJECTED', normalized.error);
        return this._json({ ok: false, error: normalized.error });
      }

      // Deliberately transport-only: no Router, identity, idempotency, Sheets,
      // Calendar, Conversation, Availability or outbound messaging.
      this._log('TELEGRAM_DIRECT_POC_ACCEPTED', normalized.messageType);
      return this._json({
        ok: true,
        accepted: true,
        poc: true,
        messageType: normalized.messageType
      });
    } catch (err) {
      this._log('TELEGRAM_DIRECT_POC_FAILED', 'UNEXPECTED_ERROR');
      return this._json({ ok: false, error: 'UNEXPECTED_ERROR' });
    }
  },

  _normalizeUpdate: function(update, hubTimestampMs, botId) {
    if (!update || typeof update !== 'object' || Array.isArray(update)) {
      return { ok: false, error: 'INVALID_UPDATE' };
    }

    var chatId = this._numericId(update.chatId);
    var fromId = this._numericId(update.fromId);
    if (!chatId || !fromId || chatId !== fromId) {
      return { ok: false, error: 'INVALID_CHAT' };
    }

    var base = {
      channel: 'TELEGRAM',
      provider: 'TELEGRAM_BOT',
      botId: String(botId),
      eventType: 'MESSAGE',
      externalId: chatId,
      fromId: fromId
    };

    if (update.kind === 'message') {
      if (typeof update.messageId !== 'string' || update.messageId.length > 80 ||
          !/^tg_[0-9]+_[0-9]+$/.test(update.messageId)) {
        return { ok: false, error: 'INVALID_MESSAGE_ID' };
      }
      var dateMs = Number(update.dateS) * 1000;
      var timestampMs = isFinite(dateMs) && dateMs > 0 ? Math.round(dateMs) : hubTimestampMs;

      if (update.contact !== undefined && update.contact !== null) {
        var contact = update.contact;
        if (typeof contact !== 'object' ||
            typeof contact.phone !== 'string' || contact.phone.length > 32 ||
            typeof contact.userId !== 'string' || contact.userId.length > 20) {
          return { ok: false, error: 'INVALID_CONTACT' };
        }
        return { ok: true, messageType: 'CONTACT', event: Object.assign(base, {
          messageId: update.messageId,
          messageType: 'CONTACT',
          contact: { phone: contact.phone, userId: contact.userId },
          timestampMs: timestampMs
        }) };
      }

      var text = update.text === undefined || update.text === null ? '' : update.text;
      if (typeof text !== 'string' || text.length > 4096) {
        return { ok: false, error: 'INVALID_TEXT' };
      }
      return { ok: true, messageType: 'TEXT', event: Object.assign(base, {
        messageId: update.messageId,
        messageType: 'TEXT',
        text: text,
        timestampMs: timestampMs
      }) };
    }

    if (update.kind === 'callback') {
      if (typeof update.messageId !== 'string' || update.messageId.length > 80 || !/^tg_cb_[0-9]+$/.test(update.messageId)) {
        return { ok: false, error: 'INVALID_MESSAGE_ID' };
      }
      var data = update.callbackData;
      if (typeof data !== 'string' || data.length > 64 || data.indexOf(this.CALLBACK_PREFIX) !== 0) {
        return { ok: true, ignored: true, messageType: 'IGNORED_CALLBACK' };
      }
      var buttonPayload = data.slice(this.CALLBACK_PREFIX.length);
      if (!/^[A-Z_]{1,40}$/.test(buttonPayload)) {
        return { ok: true, ignored: true, messageType: 'IGNORED_CALLBACK' };
      }
      return { ok: true, messageType: 'BUTTON', event: {
        channel: 'TELEGRAM',
        provider: 'TELEGRAM_BOT',
        botId: String(botId),
        eventType: 'MESSAGE',
        messageId: update.messageId,
        externalId: chatId,
        fromId: fromId,
        messageType: 'BUTTON',
        buttonPayload: buttonPayload,
        timestampMs: hubTimestampMs
      } };
    }

    return { ok: false, error: 'INVALID_KIND' };
  },

  _numericId: function(value) {
    if (typeof value === 'number' && isFinite(value) && value > 0 && Math.floor(value) === value) {
      value = String(value);
    }
    return typeof value === 'string' && /^[0-9]{1,20}$/.test(value) ? value : '';
  },

  _verifyHmac: function(data, secret, signature) {
    if (typeof signature !== 'string' || !/^[0-9a-f]{64}$/i.test(signature)) return false;
    var digest = Utilities.computeHmacSha256Signature(data, secret, Utilities.Charset.UTF_8);
    var expected = digest.map(function(byte) {
      var n = (byte + 256) % 256;
      var h = n.toString(16);
      return h.length === 1 ? '0' + h : h;
    }).join('');
    return this._constantTimeEqual(expected, signature.toLowerCase());
  },

  _constantTimeEqual: function(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
    var different = 0;
    for (var i = 0; i < a.length; i++) different |= a.charCodeAt(i) ^ b.charCodeAt(i);
    return different === 0;
  },

  _log: function(command, code) {
    try {
      LogRepository.write({
        timestamp: Clock.now(),
        command: command,
        phone: '',
        slotId: '',
        stage: 'END',
        success: command === 'TELEGRAM_DIRECT_POC_ACCEPTED',
        durationMs: null,
        error: JSON.stringify({ code: String(code || '').slice(0, 48) })
      });
    } catch (err) {}
  },

  _json: function(value) {
    var output = ContentService.createTextOutput(JSON.stringify(value));
    if (output && typeof output.setMimeType === 'function' && ContentService.MimeType) {
      output.setMimeType(ContentService.MimeType.JSON);
    }
    return output;
  }
};
