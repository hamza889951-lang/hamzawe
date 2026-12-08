/**
 * MessagingPolicyService
 *
 * Provider-neutral outbound messaging policy.
 *
 * Responsibilities:
 * - distinguish conversational replies from proactive notifications;
 * - use the last verified inbound message timestamp for the WhatsApp
 *   service-window decision;
 * - use plain text only when policy permits;
 * - require an explicitly configured WhatsApp template outside that window;
 * - never know Graph API URLs, tokens, or provider payload details.
 * - (T4) route a reply by the inbound channel context and prefer Telegram for
 *   patient-facing proactive kinds with an active binding, falling back to the
 *   WhatsApp policy above on any failure.
 */
const MessagingPolicyService = {
  WINDOW_MS: 24 * 60 * 60 * 1000,

  KINDS: {
    REMINDER: 'REMINDER',
    REMINDER_NO_BUS: 'REMINDER_NO_BUS',
    DISRUPTION_PROPOSAL: 'DISRUPTION_PROPOSAL',
    DISRUPTION_NO_ALTERNATIVE: 'DISRUPTION_NO_ALTERNATIVE',
    OPS_LIVENESS: 'OPS_LIVENESS',
    B6_RECOVERY: 'B6_RECOVERY',
    GENERIC_PROACTIVE: 'GENERIC_PROACTIVE'
  },

  // Telegram gateway contract (T4, E7): only patient-facing proactive kinds may
  // go through Telegram. Operations/staff alerts (OPS_LIVENESS, B6_RECOVERY)
  // and anything generic always stay on WhatsApp.
  TELEGRAM_PROACTIVE_KINDS: [
    'REMINDER',
    'REMINDER_NO_BUS',
    'DISRUPTION_PROPOSAL',
    'DISRUPTION_NO_ALTERNATIVE'
  ],

  /**
   * channelContext (optional, T4): { channel: 'TELEGRAM', externalId, requestKey }.
   * Absent means the WhatsApp path below, byte for byte as before.
   */
  sendReply: function(phone, text, deliveryOptions, channelContext) {
    if (channelContext && channelContext.channel === 'TELEGRAM') {
      return this._sendReplyViaTelegram(text, deliveryOptions, channelContext);
    }

    deliveryOptions = deliveryOptions || {};

    if (deliveryOptions.interactiveList) {
      var listSend = WhatsAppAdapter.sendInteractiveList(
        phone,
        text,
        deliveryOptions.interactiveList
      );
      if (listSend.ok) return listSend;

      try {
        LogRepository.write({
          timestamp: Clock.now(),
          command: 'WHATSAPP_INTERACTIVE_LIST_REPLY_FAILED',
          phone: phone,
          slotId: '',
          stage: 'PRESENTATION',
          success: false,
          durationMs: null,
          error: JSON.stringify(listSend.error)
        });
      } catch (e) {}

      if (deliveryOptions.fallbackToText !== false) {
        return WhatsAppAdapter.sendText(phone, text);
      }
      return listSend;
    }

    if (Array.isArray(deliveryOptions.interactiveButtons) &&
        deliveryOptions.interactiveButtons.length > 0) {
      var interactiveSend = WhatsAppAdapter.sendInteractiveButtons(
        phone,
        text,
        deliveryOptions.interactiveButtons
      );
      if (interactiveSend.ok) return interactiveSend;

      try {
        LogRepository.write({
          timestamp: Clock.now(),
          command: 'WHATSAPP_INTERACTIVE_REPLY_FAILED',
          phone: phone,
          slotId: '',
          stage: 'PRESENTATION',
          success: false,
          durationMs: null,
          error: JSON.stringify(interactiveSend.error)
        });
      } catch (e) {}

      if (deliveryOptions.fallbackToText !== false) {
        return WhatsAppAdapter.sendText(phone, text);
      }
      return interactiveSend;
    }

    if (deliveryOptions.templateKind) {
      var templateResult = WhatsAppTemplateRepository.getTemplate(
        deliveryOptions.templateKind,
        {
          templateName: deliveryOptions.templateName,
          templateLanguage: deliveryOptions.templateLanguage,
          templateParameters: deliveryOptions.templateParameters,
          buttonPayloads: deliveryOptions.buttonPayloads
        }
      );

      if (templateResult.ok) {
        var templateSend = WhatsAppAdapter.sendTemplate(
          phone,
          templateResult.data.name,
          templateResult.data.language,
          templateResult.data.parameters,
          templateResult.data.buttonPayloads
        );
        if (templateSend.ok) return templateSend;

        try {
          LogRepository.write({
            timestamp: Clock.now(),
            command: 'WHATSAPP_TEMPLATE_REPLY_FAILED',
            phone: phone,
            slotId: '',
            stage: 'PRESENTATION',
            success: false,
            durationMs: null,
            error: JSON.stringify(templateSend.error)
          });
        } catch (e) {}

        if (deliveryOptions.fallbackToText !== false) {
          return WhatsAppAdapter.sendText(phone, text);
        }
        return templateSend;
      }

      try {
        LogRepository.write({
          timestamp: Clock.now(),
          command: 'WHATSAPP_TEMPLATE_CONFIG_FAILED',
          phone: phone,
          slotId: '',
          stage: 'PRESENTATION',
          success: false,
          durationMs: null,
          error: JSON.stringify(templateResult.error)
        });
      } catch (e) {}

      if (deliveryOptions.fallbackToText !== false) {
        return WhatsAppAdapter.sendText(phone, text);
      }
      return templateResult;
    }

    return WhatsAppAdapter.sendText(phone, text);
  },

  sendProactive: function(phone, text, options) {
    options = options || {};
    var kind = options.kind || this.KINDS.GENERIC_PROACTIVE;

    // Telegram first for eligible patient notifications. Fall back only
    // when no Telegram attempt occurred or the Worker explicitly rejected the
    // request before delivery. An ambiguous outcome must never trigger a
    // second channel send that could duplicate a message already accepted.
    if (this.TELEGRAM_PROACTIVE_KINDS.indexOf(kind) !== -1) {
      var viaTelegram = this._tryProactiveViaTelegram(phone, text, options, kind);
      if (viaTelegram && viaTelegram.outcome === 'SENT') return viaTelegram.result;
      if (viaTelegram && viaTelegram.outcome === 'UNKNOWN') {
        this._logTelegramProactive('TELEGRAM_PROACTIVE_OUTCOME_UNKNOWN', phone, kind, viaTelegram.result && viaTelegram.result.error);
        return Result.fail(
          'TELEGRAM_PROACTIVE_OUTCOME_UNKNOWN',
          'Telegram delivery outcome is unknown; WhatsApp fallback was suppressed',
          { code: viaTelegram.result && viaTelegram.result.error ? viaTelegram.result.error.code : 'UNKNOWN' }
        );
      }
      // NOT_ATTEMPTED and DEFINITELY_NOT_SENT may safely continue to WhatsApp.
    }

    var nowMs = Clock.now().getTime();

    var conversation = null;
    try {
      conversation = ConversationRepository.findByPhone(phone);
    } catch (e) {
      return Result.fail(
        'WHATSAPP_MESSAGING_POLICY_READ_FAILED',
        'Unable to inspect inbound-message timing before proactive send',
        e.message || String(e)
      );
    }

    var lastInboundMs = conversation && conversation.last_inbound_at_ms !== ''
      ? Number(conversation.last_inbound_at_ms)
      : NaN;

    var forceTemplate = Array.isArray(options.buttonPayloads) &&
      options.buttonPayloads.length > 0;

    if (!forceTemplate &&
        isFinite(lastInboundMs) &&
        lastInboundMs > 0 &&
        lastInboundMs <= nowMs &&
        nowMs - lastInboundMs < this.WINDOW_MS) {
      return WhatsAppAdapter.sendText(phone, text);
    }

    var templateResult = WhatsAppTemplateRepository.getTemplate(kind, options);
    if (!templateResult.ok) return templateResult;

    return WhatsAppAdapter.sendTemplate(
      phone,
      templateResult.data.name,
      templateResult.data.language,
      templateResult.data.parameters,
      templateResult.data.buttonPayloads
    );
  },

  _sendReplyViaTelegram: function(text, deliveryOptions, channelContext) {
    if (typeof TelegramAdapter === 'undefined' || !TelegramAdapter.isEnabled()) {
      return Result.fail('TELEGRAM_DISABLED', 'Telegram channel is not enabled');
    }
    var sendPolicy = deliveryOptions && deliveryOptions.suppressOneTapNote === true
      ? { suppressOneTapNote: true }
      : undefined;
    return TelegramAdapter.sendMessage(
      channelContext.externalId,
      text,
      TelegramAdapter.buildReplyMarkup(deliveryOptions),
      'rp_' + channelContext.requestKey,
      sendPolicy
    );
  },

  /**
   * Returns an explicit transport outcome:
   * SENT, NOT_ATTEMPTED, DEFINITELY_NOT_SENT, or UNKNOWN.
   */
  _tryProactiveViaTelegram: function(phone, text, options, kind) {
    if (typeof TelegramAdapter === 'undefined' ||
        typeof ChannelBindingRepository === 'undefined' ||
        !TelegramAdapter.isEnabled()) {
      return { outcome: 'NOT_ATTEMPTED', result: null };
    }

    var binding = ChannelBindingRepository.findActiveByPhone(
      ChannelBindingRepository.CHANNELS.TELEGRAM,
      phone
    );
    if (!binding.ok) {
      this._logTelegramProactive('TELEGRAM_PROACTIVE_BINDING_UNAVAILABLE', phone, kind, binding.error);
      return { outcome: 'NOT_ATTEMPTED', result: binding };
    }
    if (binding.data === null) {
      return { outcome: 'NOT_ATTEMPTED', result: null };
    }

    // Reminder delivery is duplicate-suppression-first: after an ambiguous
    // Worker/Hub result, do not issue a second POST within this same call.
    // Other proactive kinds retain the adapter's existing default behavior.
    var sendPolicy = (kind === this.KINDS.REMINDER || kind === this.KINDS.REMINDER_NO_BUS)
      ? { retryAmbiguous: false }
      : undefined;
    var sent = TelegramAdapter.sendMessage(
      binding.data.externalId,
      text,
      TelegramAdapter.buildReplyMarkup(options),
      'pr_' + ULID.generate(),
      sendPolicy
    );
    if (sent.ok) return { outcome: 'SENT', result: sent };

    this._logTelegramProactive('TELEGRAM_PROACTIVE_FAILED', phone, kind, sent.error);
    var code = sent.error && sent.error.code ? sent.error.code : 'UNKNOWN';
    if (code === 'TELEGRAM_BOT_BLOCKED' || code === 'TELEGRAM_HUB_REJECTED') {
      return { outcome: 'DEFINITELY_NOT_SENT', result: sent };
    }
    if (code === 'TELEGRAM_DISABLED' || code === 'TELEGRAM_NOT_CONFIGURED') {
      return { outcome: 'NOT_ATTEMPTED', result: sent };
    }
    return { outcome: 'UNKNOWN', result: sent };
  },

  _logTelegramProactive: function(command, phone, kind, error) {
    try {
      LogRepository.write({
        timestamp: Clock.now(),
        command: command,
        phone: phone,
        slotId: '',
        stage: 'PRESENTATION',
        success: false,
        durationMs: null,
        error: JSON.stringify({ kind: kind, code: error && error.code ? error.code : null })
      });
    } catch (e) {}
  }

};
