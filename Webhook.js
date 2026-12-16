/**
 * Webhook.gs — Meta Cloud / B2 trusted ingress.
 */
function HAMZAWE_DOPOST_INTERNAL_(e) {
  // Telegram ingress (Telegram gateway contract, batch T4 / A13).
  // The Telegram Worker posts to this same Web App with ?channel=telegram.
  // Those envelopes never reach the WhatsApp parser: they are signed with a
  // different secret, and a failed WhatsApp parse would log the raw body.
  // Every other request takes the unchanged WhatsApp path below.
  if (e && e.parameter && e.parameter.channel === 'telegram') {
    return TelegramWebhook.handle(e);
  }

  try {
    const parsed = WhatsAppAdapter.parseIncomingPayload(e);

    if (!parsed) {
      LogRepository.write({
        timestamp: Clock.now(),
        command: 'WEBHOOK_PARSE_FAILED',
        phone: '',
        slotId: '',
        stage: 'END',
        success: false,
        durationMs: null,
        error: 'INVALID_OR_UNVERIFIED_ENVELOPE'
      });
      return ContentService.createTextOutput('IGNORED');
    }

    if (parsed.eventType === 'STATUS') {
      LogRepository.write({
        timestamp: Clock.now(),
        command: 'WEBHOOK_STATUS_IGNORED',
        phone: '',
        slotId: '',
        stage: 'END',
        success: true,
        durationMs: null,
        error: null
      });
      return ContentService.createTextOutput('OK');
    }

    // Channel plumbing (Telegram gateway contract, batch T1).
    // The WhatsApp adapter stamps channel 'WHATSAPP' on every event, and a
    // missing channel means the same thing. Any other channel is not served
    // by this webhook yet (its adapter, identity binding and outbound routing
    // arrive in later batches), so it is refused before idempotency, Router
    // and reply: fail-closed, no state touched, and no WhatsApp reply is ever
    // sent to a foreign-channel identity. The log row carries no phone.
    var eventChannel = parsed.channel || 'WHATSAPP';
    if (eventChannel !== 'WHATSAPP') {
      LogRepository.write({
        timestamp: Clock.now(),
        command: 'WEBHOOK_CHANNEL_UNSUPPORTED',
        phone: '',
        slotId: '',
        stage: 'END',
        success: true,
        durationMs: null,
        error: JSON.stringify({ channel: String(eventChannel).slice(0, 40) })
      });
      return ContentService.createTextOutput('OK');
    }

    // Interactive lists are valid inbound user messages just like text and
    // reply buttons. The adapter has already validated and canonicalized the
    // transport row ID; do not discard it at the webhook allowlist boundary.
    if (parsed.messageType &&
        parsed.messageType !== 'TEXT' &&
        parsed.messageType !== 'BUTTON' &&
        parsed.messageType !== 'INTERACTIVE_BUTTON' &&
        parsed.messageType !== 'INTERACTIVE_LIST') {
      LogRepository.write({
        timestamp: Clock.now(),
        command: 'WEBHOOK_UNSUPPORTED_MESSAGE',
        phone: parsed.phone || '',
        slotId: '',
        stage: 'END',
        success: true,
        durationMs: null,
        error: JSON.stringify({ messageType: parsed.messageType })
      });
      return ContentService.createTextOutput('OK');
    }

    var claimResult = ProcessedMessagesService.claim(
      parsed.messageId || null,
      parsed.phone,
      parsed.message
    );

    if (!claimResult.ok) {
      LogRepository.write({
        timestamp: Clock.now(),
        command: 'WEBHOOK_CLAIM_FAILED',
        phone: parsed.phone,
        slotId: '',
        stage: 'IDEMPOTENCY',
        success: false,
        durationMs: null,
        error: claimResult.error ? JSON.stringify(claimResult.error) : 'CLAIM_FAILED'
      });
      return ContentService.createTextOutput('OK');
    }

    if (claimResult.data && claimResult.data.status === 'DUPLICATE') {
      return ContentService.createTextOutput('OK');
    }

    const routerContext = {
      phone: parsed.phone,
      message: parsed.message,
      messageId: parsed.messageId,
      timestampMs: parsed.timestampMs
    };
    // Optional: only present when the adapter declared a channel, so the
    // context shape is unchanged for parsers that do not set it.
    if (parsed.channel) routerContext.channel = parsed.channel;
    const result = Router.dispatch(routerContext);

    if (typeof ConversationRepository !== 'undefined' &&
        typeof ConversationRepository.recordInboundMessage === 'function') {
      var inboundRecorded = ConversationRepository.recordInboundMessage(
        parsed.phone,
        parsed.messageId,
        parsed.timestampMs
      );
      if (!inboundRecorded.ok) {
        LogRepository.write({
          timestamp: Clock.now(),
          command: 'WEBHOOK_INBOUND_METADATA_FAILED',
          phone: parsed.phone,
          slotId: '',
          stage: 'METADATA',
          success: false,
          durationMs: null,
          error: JSON.stringify(inboundRecorded.error)
        });
      }
    }

    if (!result.ok) {
      LogRepository.write({
        timestamp: Clock.now(),
        command: 'WEBHOOK_ROUTER_FAILED',
        phone: parsed.phone,
        slotId: '',
        stage: 'END',
        success: false,
        durationMs: null,
        error: JSON.stringify(result.error)
      });
      return ContentService.createTextOutput('OK');
    }

    if (result.data && result.data.reply) {
      const sendResult = MessagingPolicyService.sendReply(
        parsed.phone,
        result.data.reply,
        result.data.deliveryOptions || null
      );
      if (!sendResult.ok) {
        LogRepository.write({
          timestamp: Clock.now(),
          command: 'WEBHOOK_SEND_FAILED',
          phone: parsed.phone,
          slotId: '',
          stage: 'END',
          success: false,
          durationMs: null,
          error: JSON.stringify(sendResult.error)
        });
      }
    }

    return ContentService.createTextOutput('OK');
  } catch (err) {
    try {
      LogRepository.write({
        timestamp: Clock.now(),
        command: 'WEBHOOK_CRASH',
        phone: '',
        slotId: '',
        stage: 'END',
        success: false,
        durationMs: null,
        error: err.message || 'Unknown error in doPost'
      });
    } catch (logErr) {}
    return ContentService.createTextOutput('ERROR_LOGGED');
  }
}


/**
 * Optional request-scoped latency trace. Disabled for ordinary traffic.
 * Worker adds perf_trace only when staging diagnostics are explicitly enabled.
 */
function doPost(e) {
  var traceId = e && e.parameter ? String(e.parameter.perf_trace || '') : '';
  if (!/^[a-f0-9-]{36}$/i.test(traceId)) {
    return HAMZAWE_DOPOST_INTERNAL_(e);
  }
  var startedAt = Clock.now().getTime();
  try {
    return HAMZAWE_DOPOST_INTERNAL_(e);
  } finally {
    try {
      Logger.log('HAMZAWE_PERF_TRACE_GAS=' + JSON.stringify({
        traceId: traceId,
        channel: e && e.parameter && e.parameter.channel === 'telegram' ? 'TELEGRAM' : 'WHATSAPP',
        appScriptDurationMs: Math.max(0, Clock.now().getTime() - startedAt)
      }));
    } catch (diagnosticError) {}
  }
}
