/**
 * ═══════════════════════════════════════
 * CONTRACT — TelegramWebhook (T4)
 * ═══════════════════════════════════════
 * Telegram gateway contract — نقطة دخول قناة Telegram.
 *
 * يُستدعى من doPost فقط عندما يحمل الطلب ?channel=telegram (Worker العيادة).
 * التدفق: تفعيل ← تحقق ← claim ← هوية ← Router ← رد.
 *
 * يضمن:
 * - Fail-closed: القناة معطّلة (TELEGRAM_ENABLED != 'true') ← لا تحليل ولا claim
 *   ولا Router ولا إرسال.
 * - لا يمر أي حدث تيليغرام بمحوّل واتساب، ولا يُسجَّل جسم أي طلب خام في اللوج
 *   (فقد يحمل هاتفًا ونص مريض). صفوف اللوج تحمل رمز الخطأ فقط.
 * - claim بمفتاح معرّف الرسالة (msg_tg_...) قبل أي أثر، فلا تُعالَج رسالة مرتين.
 * - عنوان غير مربوط لا يصل إلى Router ولا ينشئ Conversation (ChannelIdentityService).
 * - Router يستقبل (phone, message, channel='TELEGRAM')، فبوابة الطبيب لا تعمل
 *   على هذه القناة (T1/C2)، والمحادثة واحدة لكل هاتف.
 * - لا يستدعي recordInboundMessage أبدًا: last_inbound_at_ms يخص نافذة
 *   واتساب (24 ساعة) ولا نافذة في تيليغرام (T1/C3).
 * - رد واحد على الأكثر لكل حدث وارد، مفتاحه requestId مشتق من معرّف الرسالة.
 * - فشل الإرسال يُسجَّل ولا يغيّر حالة الحجز؛ ونجاح استلام الحدث لا يعني نجاح الرد.
 * - doPost الحالي يعيد OK حتى عند فشل Router؛ هذا السلوك موروث ومتطابق هنا.
 *
 * لا يضمن / لا يفعل:
 * - لا يعرف PropertiesService ولا UrlFetchApp ولا Sheets ولا واتساب.
 * - لا يملك أي قاعدة حجز: كل شيء عبر Router.
 */
const TelegramWebhook = {

  handle: function(e) {
    var self = this;
    var direct = !!(e && e.parameter && e.parameter.transport === 'hub-direct');
    var output = function(value, legacyText) {
      // ContentService always redirects to a one-time googleusercontent URL.
      // Telebot Creator's HTTP client cannot reliably preserve/follow that POST
      // redirect, so direct Hub ingress returns a small, fixed HTML envelope.
      // The Hub extracts only this <pre> payload and validates the exact JSON.
      if (direct) {
        return HtmlService.createHtmlOutput(
          '<!doctype html><html><body><pre id="hub-response">' +
          JSON.stringify(value) + '</pre></body></html>'
        );
      }
      return ContentService.createTextOutput(legacyText);
    };
    var ok = function() { return output({ ok: true, accepted: true }, 'OK'); };
    var reject = function(error, legacyText) {
      return output({ ok: false, accepted: false, error: error }, legacyText || 'IGNORED');
    };

    try {
      if (!TelegramAdapter.isEnabled()) {
        self._log('TELEGRAM_CHANNEL_DISABLED', '', true, 'END', null);
        return direct ? reject('CHANNEL_DISABLED') : ok();
      }

      var parsed = TelegramAdapter.parseIncomingPayload(e);
      if (!parsed) {
        // The raw body is deliberately NOT logged (phone numbers, patient text).
        self._log('TELEGRAM_PARSE_FAILED', '', false, 'END', 'INVALID_OR_UNVERIFIED_ENVELOPE');
        return reject('INVALID_OR_UNVERIFIED_ENVELOPE');
      }

      var claim = ProcessedMessagesService.claim(parsed.messageId, '', parsed.message);
      if (!claim.ok) {
        self._log('TELEGRAM_CLAIM_FAILED', '', false, 'IDEMPOTENCY',
          claim.error ? JSON.stringify(claim.error) : 'CLAIM_FAILED');
        return ok();
      }
      if (claim.data && claim.data.status === 'DUPLICATE') return ok();

      var identity = ChannelIdentityService.resolve(parsed);
      if (!identity.ok) {
        self._log('TELEGRAM_IDENTITY_FAILED', '', false, 'IDENTITY',
          JSON.stringify({ code: identity.error ? identity.error.code : null }));
        return ok();
      }

      var channelContext = {
        channel: 'TELEGRAM',
        externalId: parsed.externalId,
        requestKey: parsed.messageId
      };

      if (!identity.data.route) {
        self._reply('', identity.data.reply, identity.data.deliveryOptions, channelContext);
        return ok();
      }

      var phone = identity.data.phone;
      var result = Router.dispatch({
        phone: phone,
        message: parsed.message,
        messageId: parsed.messageId,
        timestampMs: parsed.timestampMs,
        channel: 'TELEGRAM'
      });

      if (!result.ok) {
        self._log('TELEGRAM_ROUTER_FAILED', phone, false, 'END', JSON.stringify(result.error));
        return ok();
      }

      if (result.data && result.data.reply) {
        self._reply(phone, result.data.reply, result.data.deliveryOptions || null, channelContext);
      }
      return ok();
    } catch (err) {
      try {
        self._log('TELEGRAM_WEBHOOK_CRASH', '', false, 'END', err && err.message ? err.message : 'Unknown error');
      } catch (logErr) {}
      return reject('PROCESSING_ERROR', 'ERROR_LOGGED');
    }
  },

  _reply: function(phone, reply, deliveryOptions, channelContext) {
    var sent = MessagingPolicyService.sendReply(phone, reply, deliveryOptions, channelContext);
    if (!sent.ok) {
      // The adapter message is a strict, sanitized diagnostic token (status/phase only).
      // Do not log response bodies, exception messages, URLs, headers, or request payloads.
      var diagnostic = sent.error && typeof sent.error.message === 'string' &&
        /^(?:FETCH_EXCEPTION_[A-Za-z][A-Za-z0-9_]{0,39}_ATTEMPT_[12]|HTTP_STATUS_[1-5][0-9]{2}(?:_ATTEMPT_[12])?|HTTP_200_RESPONSE_NOT_JSON|HUB_REJECTED_[a-z][a-z0-9_]{0,39})$/.test(sent.error.message)
        ? sent.error.message
        : 'NO_SAFE_DIAGNOSTIC';
      this._log('TELEGRAM_SEND_FAILED', phone, false, 'END',
        JSON.stringify({ code: sent.error ? sent.error.code : null, diagnostic: diagnostic }));
    }
  },

  // A logging failure must never change the HTTP answer or abort the flow.
  _log: function(command, phone, success, stage, error) {
    try {
      LogRepository.write({
        timestamp: Clock.now(),
        command: command,
        phone: phone,
        slotId: '',
        stage: stage,
        success: success,
        durationMs: null,
        error: error
      });
    } catch (logErr) {}
  }
};
