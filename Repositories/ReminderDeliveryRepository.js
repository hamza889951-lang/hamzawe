/**
 * ReminderDeliveryRepository
 *
 * Durable, reminder-specific delivery ledger. The repository is the only
 * authority for reminder delivery state. All read/claim/state transitions
 * execute under the existing script-wide Lock.
 *
 * Runtime never creates or migrates the sheet. Missing/unready schema fails
 * closed, intentionally preventing sends until the separately authorized
 * legacy cutover has prepared the sheet and META row.
 */
const ReminderDeliveryRepository = {
  SHEET_NAME: 'ReminderDeliveries',
  SCHEMA_VERSION: '1',
  META_KEY: '__META__',
  _schemaValidated: false,
  beginExecution: function() { this._schemaValidated = false; },
  REMINDER_KIND: 'REMINDER_240M_V1',
  HEADERS: [
    'reminder_key', 'record_type', 'slot_id', 'calendar_event_id',
    'reminder_kind', 'scheduled_for_ms', 'state', 'attempt_count',
    'claimed_at_ms', 'updated_at_ms', 'provider', 'provider_message_id',
    'error_code', 'retryable', 'schema_version', 'cutover_at_ms'
  ],

  buildIdentity: function(slot) {
    if (!slot || !slot.slot_id || !slot.calendar_event_id) {
      return Result.fail('REMINDER_IDENTITY_INCOMPLETE',
        'slot_id and calendar_event_id are required for reminder identity');
    }
    var scheduledForMs = LegacySlotTimeParser.toComparableTime(slot.sort_key);
    if (!isFinite(scheduledForMs) || scheduledForMs <= 0) {
      return Result.fail('REMINDER_IDENTITY_TIME_INVALID',
        'A canonical appointment start is required for reminder identity');
    }
    var canonical = [
      String(slot.slot_id),
      String(slot.calendar_event_id),
      this.REMINDER_KIND,
      String(scheduledForMs)
    ].join('|');
    try {
      var digest = Utilities.computeDigest(
        Utilities.DigestAlgorithm.SHA_256,
        canonical,
        Utilities.Charset.UTF_8
      );
      var hex = digest.map(function(byte) {
        var n = (byte + 256) % 256;
        var h = n.toString(16);
        return h.length === 1 ? '0' + h : h;
      }).join('');
      return Result.ok({
        reminderKey: 'rmd_' + hex,
        slotId: String(slot.slot_id),
        calendarEventId: String(slot.calendar_event_id),
        reminderKind: this.REMINDER_KIND,
        scheduledForMs: scheduledForMs
      });
    } catch (e) {
      return Result.fail('REMINDER_IDENTITY_HASH_FAILED',
        'Unable to derive stable reminder identity', { message: e.message || String(e) });
    }
  },

  _readLedger: function(reminderKey) {
    var headers = null;
    var validateSchema = !this._schemaValidated;
    var metaLookup;
    var recordLookup = { rows: [], truncated: false };
    try {
      if (validateSchema) headers = GoogleSheets.getHeaders(this.SHEET_NAME);
      metaLookup = GoogleSheets.findRowsByColumnValue(
        this.SHEET_NAME, 'reminder_key', this.META_KEY, 2
      );
      if (reminderKey && reminderKey !== this.META_KEY) {
        recordLookup = GoogleSheets.findRowsByColumnValue(
          this.SHEET_NAME, 'reminder_key', reminderKey, 2
        );
      }
    } catch (e) {
      return Result.fail('REMINDER_LEDGER_READ_FAILED',
        'Reminder delivery ledger is unavailable', { message: e.message || String(e) });
    }
    if (validateSchema) {
      if (!Array.isArray(headers)) {
        return Result.fail('REMINDER_LEDGER_SCHEMA_INVALID', 'Reminder ledger headers are invalid');
      }
      var headerSeen = {};
      for (var h = 0; h < headers.length; h++) {
        var headerName = String(headers[h] || '');
        if (headerSeen[headerName]) {
          return Result.fail('REMINDER_LEDGER_SCHEMA_INVALID',
            'Reminder delivery ledger contains a duplicate header: ' + headerName);
        }
        headerSeen[headerName] = true;
      }
      for (var i = 0; i < this.HEADERS.length; i++) {
        if (headers.indexOf(this.HEADERS[i]) === -1) {
          return Result.fail('REMINDER_LEDGER_SCHEMA_INVALID',
            'Reminder delivery ledger is missing required header: ' + this.HEADERS[i]);
        }
      }
      this._schemaValidated = true;
    }
    if (!metaLookup || !Array.isArray(metaLookup.rows) ||
        metaLookup.truncated === true || metaLookup.rows.length !== 1) {
      return Result.fail('REMINDER_LEDGER_NOT_READY',
        'Reminder delivery ledger must contain exactly one META row');
    }
    var meta = metaLookup.rows[0];
    if (meta.record_type !== 'META' ||
        meta.state !== 'READY' ||
        String(meta.schema_version) !== this.SCHEMA_VERSION ||
        !isFinite(Number(meta.cutover_at_ms)) ||
        Number(meta.cutover_at_ms) <= 0) {
      return Result.fail('REMINDER_LEDGER_NOT_READY',
        'Reminder delivery ledger has no valid one-time cutover META row');
    }
    if (!recordLookup || !Array.isArray(recordLookup.rows)) {
      return Result.fail('REMINDER_LEDGER_READ_INVALID',
        'Reminder ledger point lookup returned an invalid result');
    }
    if (recordLookup.truncated === true || recordLookup.rows.length > 1) {
      return Result.fail('REMINDER_LEDGER_DUPLICATE_KEY',
        'Duplicate reminder_key prevents safe delivery', { reminderKey: reminderKey });
    }
    return Result.ok({
      meta: meta,
      record: recordLookup.rows.length ? recordLookup.rows[0] : null
    });
  },

  _isEligibleSlot: function(slot, identity, nowMs) {
    if (!slot ||
        String(slot.slot_id) !== identity.slotId ||
        String(slot.calendar_event_id || '') !== identity.calendarEventId ||
        slot.status !== Config.VOCABULARY.STATUS.CONFIRMED ||
        !SlotRepository.isOperationallyAvailable(slot.is_available) ||
        ReminderService._isReminderAlreadySent(slot.Reminder_sent)) return false;
    var freshStart = LegacySlotTimeParser.toComparableTime(slot.sort_key);
    return freshStart === identity.scheduledForMs &&
      freshStart > nowMs &&
      freshStart <= nowMs + Config.SYSTEM_POLICY.REMINDER_LEAD_MINUTES * 60000;
  },

  claim: function(slotId, nowMs) {
    return Lock.runExclusive('reminder-claim:' + slotId, function() {
      var slotResult = SlotRepository.findByIdResult(slotId);
      if (!slotResult || slotResult.ok !== true || !slotResult.data) {
        return slotResult && slotResult.ok === true
          ? Result.fail('REMINDER_SLOT_NOT_FOUND', 'Reminder slot no longer exists')
          : (slotResult || Result.fail('REMINDER_SLOT_READ_FAILED', 'Unable to read reminder slot'));
      }
      var slot = slotResult.data;
      var identityResult = ReminderDeliveryRepository.buildIdentity(slot);
      if (!identityResult.ok) return identityResult;
      var identity = identityResult.data;
      if (!ReminderDeliveryRepository._isEligibleSlot(slot, identity, nowMs)) {
        return Result.ok({ claimed: false, reason: 'SLOT_NOT_ELIGIBLE', identity: identity });
      }

      var ledger = ReminderDeliveryRepository._readLedger(identity.reminderKey);
      if (!ledger.ok) return ledger;
      var cutoverAtMs = Number(ledger.data.meta.cutover_at_ms);
      if (cutoverAtMs > nowMs) {
        return Result.fail('REMINDER_LEDGER_CUTOVER_IN_FUTURE',
          'Reminder delivery ledger cutover timestamp is in the future; delivery is blocked');
      }
      var existing = ledger.data.record;
      if (existing) {
        var state = String(existing.state || '');
        if (state === 'FAILED' && (existing.retryable === true || String(existing.retryable).toUpperCase() === 'TRUE')) {
          var retryUpdate = {
            state: 'IN_PROGRESS',
            attempt_count: Number(existing.attempt_count || 0) + 1,
            claimed_at_ms: nowMs,
            updated_at_ms: nowMs,
            provider: '',
            provider_message_id: '',
            error_code: '',
            retryable: false
          };
          try {
            var retryWritten = GoogleSheets.updateRowByColumn(
              ReminderDeliveryRepository.SHEET_NAME, 'reminder_key',
              identity.reminderKey, retryUpdate
            );
            if (!retryWritten) return Result.fail('REMINDER_CLAIM_WRITE_FAILED',
              'Unable to persist reminder retry claim');
          } catch (e) {
            return Result.fail('REMINDER_CLAIM_WRITE_FAILED',
              'Unable to persist reminder retry claim', { message: e.message || String(e) });
          }
          return Result.ok({ claimed: true, identity: identity, attempt: retryUpdate.attempt_count });
        }
        return Result.ok({ claimed: false, reason: state || 'EXISTING_STATE', state: state, identity: identity });
      }

      // A reminder already inside the lead window at the recorded cutover
      // has unknowable pre-ledger history. Suppress it even if the operator
      // omitted a per-slot LEGACY_UNKNOWN seed row during preparation.
      var wasEligibleAtCutover = identity.scheduledForMs > cutoverAtMs &&
        identity.scheduledForMs <= cutoverAtMs +
          Config.SYSTEM_POLICY.REMINDER_LEAD_MINUTES * 60000;
      if (wasEligibleAtCutover) {
        var legacyUnknownRow = {
          reminder_key: identity.reminderKey,
          record_type: 'DELIVERY',
          slot_id: identity.slotId,
          calendar_event_id: identity.calendarEventId,
          reminder_kind: identity.reminderKind,
          scheduled_for_ms: identity.scheduledForMs,
          state: 'LEGACY_UNKNOWN',
          attempt_count: 0,
          claimed_at_ms: '',
          updated_at_ms: nowMs,
          provider: '',
          provider_message_id: '',
          error_code: 'LEGACY_CUTOVER_WINDOW',
          retryable: false,
          schema_version: '',
          cutover_at_ms: ''
        };
        try {
          GoogleSheets.appendRow(ReminderDeliveryRepository.SHEET_NAME, legacyUnknownRow);
        } catch (legacyWriteError) {
          return Result.fail('REMINDER_LEGACY_GUARD_WRITE_FAILED',
            'Unable to persist legacy reminder suppression record',
            { message: legacyWriteError.message || String(legacyWriteError) });
        }
        return Result.ok({
          claimed: false,
          reason: 'LEGACY_CUTOVER_WINDOW',
          state: 'LEGACY_UNKNOWN',
          identity: identity
        });
      }

      var row = {
        reminder_key: identity.reminderKey,
        record_type: 'DELIVERY',
        slot_id: identity.slotId,
        calendar_event_id: identity.calendarEventId,
        reminder_kind: identity.reminderKind,
        scheduled_for_ms: identity.scheduledForMs,
        state: 'IN_PROGRESS',
        attempt_count: 1,
        claimed_at_ms: nowMs,
        updated_at_ms: nowMs,
        provider: '',
        provider_message_id: '',
        error_code: '',
        retryable: false,
        schema_version: '',
        cutover_at_ms: ''
      };
      try {
        GoogleSheets.appendRow(ReminderDeliveryRepository.SHEET_NAME, row);
      } catch (e) {
        // If append outcome is ambiguous, the next claim re-reads the key and
        // suppresses delivery if the row exists. No provider call occurs here.
        return Result.fail('REMINDER_CLAIM_WRITE_FAILED',
          'Unable to persist reminder claim', { message: e.message || String(e) });
      }
      return Result.ok({ claimed: true, identity: identity, attempt: 1 });
    });
  },

  transition: function(reminderKey, nextState, fields) {
    return Lock.runExclusive('reminder-state:' + reminderKey, function() {
      var ledger = ReminderDeliveryRepository._readLedger(reminderKey);
      if (!ledger.ok) return ledger;
      var current = ledger.data.record;
      if (!current || current.record_type !== 'DELIVERY') {
        return Result.fail('REMINDER_LEDGER_RECORD_NOT_FOUND',
          'Reminder delivery record does not exist', { reminderKey: reminderKey });
      }
      var allowed = current.state === 'IN_PROGRESS' &&
        ['SENT', 'FAILED', 'UNKNOWN'].indexOf(nextState) !== -1;
      if (!allowed) {
        return Result.fail('REMINDER_STATE_TRANSITION_INVALID',
          'Reminder delivery state transition is not allowed',
          { from: current.state, to: nextState });
      }
      var updatedAt = Clock.now().getTime();
      var metadata = Object.assign({ updated_at_ms: updatedAt }, fields || {});
      delete metadata.state;
      try {
        // Persist provider evidence/retryability first. The state column is
        // the commit point and is written last: partial metadata writes leave
        // IN_PROGRESS as the duplicate-suppression barrier.
        if (Object.keys(metadata).length) {
          var metadataWritten = GoogleSheets.updateRowByColumn(
            ReminderDeliveryRepository.SHEET_NAME, 'reminder_key', reminderKey, metadata
          );
          if (!metadataWritten) return Result.fail('REMINDER_STATE_WRITE_FAILED',
            'Reminder metadata update did not affect a row');
        }
        var stateWritten = GoogleSheets.updateRowByColumn(
          ReminderDeliveryRepository.SHEET_NAME, 'reminder_key', reminderKey,
          { state: nextState, updated_at_ms: updatedAt }
        );
        if (!stateWritten) return Result.fail('REMINDER_STATE_WRITE_FAILED',
          'Reminder state commit did not affect a row');
      } catch (e) {
        return Result.fail('REMINDER_STATE_WRITE_FAILED',
          'Unable to persist reminder state', { message: e.message || String(e) });
      }
      return Result.ok({ reminderKey: reminderKey, state: nextState });
    });
  },

  get: function(reminderKey) {
    return Lock.runExclusive('reminder-read:' + reminderKey, function() {
      var ledger = ReminderDeliveryRepository._readLedger(reminderKey);
      if (!ledger.ok) return ledger;
      var row = ledger.data.record;
      return Result.ok(row);
    });
  }
};
