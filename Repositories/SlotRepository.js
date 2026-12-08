const SlotRepository = {

  findById: function(slotId) {
    // Legacy best-effort read contract: a storage failure collapses to null
    // exactly like an absent row. Callers that must tell the two apart use
    // findByIdResult() (TD-01) — never inside an atomic mutation boundary.
    try {
      var result = GoogleSheets.findRowByColumn(Config.VOCABULARY.SHEETS.AVAILABILITY, 'slot_id', slotId);
      return result ? result : null;
    } catch (e) {
      return null;
    }
  },

  /**
   * TD-01 (2026-09-03 debt remediation) — Result-based single-row read.
   * Unlike findById(), this keeps absence and failure distinct:
   *   read succeeded, row absent → Result.ok(null)
   *   storage/read failure       → Result.fail('SLOT_READ_FAILED', ...)
   * A storage error must never masquerade as SLOT_NOT_FOUND for callers
   * that revalidate state before a safe mutation (fresh-read semantics).
   */
  findByIdResult: function(slotId) {
    try {
      var row = GoogleSheets.findRowByColumn(Config.VOCABULARY.SHEETS.AVAILABILITY, 'slot_id', slotId);
      return Result.ok(row || null);
    } catch (e) {
      return Result.fail(
        'SLOT_READ_FAILED',
        'Failed to read slot ' + slotId + ' (storage failure, not absence)',
        { slotId: slotId, message: e.message }
      );
    }
  },

  findByStatus: function(status) {
    try {
      return GoogleSheets.queryRows(Config.VOCABULARY.SHEETS.AVAILABILITY, function(row) {
        return row.status === status;
      });
    } catch (e) {
      return [];
    }
  },

  findAvailableByDate: function(dateStr) {
    try {
      return GoogleSheets.queryRows(Config.VOCABULARY.SHEETS.AVAILABILITY, function(row) {
        if (row.date !== dateStr) return false;
        if (row.status !== Config.VOCABULARY.STATUS.FREE) return false;
        if (!SlotRepository._isAvailable(row.is_available)) return false;
        return true;
      });
    } catch (e) {
      return [];
    }
  },

  findByPhoneAndStatus: function(phone, status) {
    try {
      var results = GoogleSheets.queryRows(Config.VOCABULARY.SHEETS.AVAILABILITY, function(row) {
        return row.phone === phone && row.status === status;
      });
      return results.length ? results[0] : null;
    } catch (e) {
      return null;
    }
  },

  /**
   * Result-based read for callers that must distinguish an empty result
   * from a storage failure. The legacy query() contract remains unchanged.
   */
  queryResult: function(predicateFn) {
    try {
      var rows = GoogleSheets.queryRows(
        Config.VOCABULARY.SHEETS.AVAILABILITY,
        predicateFn
      );
      return Result.ok(rows);
    } catch (e) {
      return Result.fail('UNEXPECTED_ERROR', e.message, e.stack);
    }
  },

  query: function(predicateFn) {
    var result = SlotRepository.queryResult(predicateFn);
    return result.ok ? result.data : [];
  },

  atomicUpdate: function(slotId, decisionFn) {
    return Lock.runExclusive('slot:' + slotId, function() {
      return SlotRepository._atomicUpdateWithoutLock(slotId, decisionFn);
    });
  },

  /**
   * Internal mutation path for a caller that already owns the script-wide
   * LockService lock. Do not call unless Lock.runExclusive is currently held.
   * Keeps the same fresh-read, decision, and checked-write semantics as
   * atomicUpdate without attempting to acquire the non-reentrant script lock.
   */
  atomicUpdateWithinScriptLock: function(slotId, decisionFn) {
    return SlotRepository._atomicUpdateWithoutLock(slotId, decisionFn);
  },

  /**
   * B6 fenced Availability mutation. Ownership validation and the repository's
   * fresh-read / checked-write sequence execute under one ScriptLock.
   * Do not call from inside another Lock.runExclusive callback.
   */
  atomicUpdateForB6Lifecycle: function(slotId, phone, operationId, ownerToken, decisionFn) {
    if (typeof decisionFn !== 'function') {
      return Result.fail('INVALID_ATOMIC_UPDATE_DECISION', 'A slot decision callback is required');
    }
    return AppointmentRepository.withB6LifecycleOwnership(
      phone,
      operationId,
      ownerToken,
      function() {
        return SlotRepository._atomicUpdateWithoutLock(slotId, decisionFn);
      }
    );
  },

  /** ADR-017: cross-repository recovery boundary. Do not call atomicUpdate() or another lock wrapper inside. */
  runBookingRecoveryExclusive: function(operationFn) {
    if (typeof operationFn !== 'function') return Result.fail('INVALID_BOOKING_RECOVERY_OPERATION', 'A booking recovery operation callback is required');
    return Lock.runExclusive('patient-booking-recovery', operationFn, 5000);
  },

  _atomicUpdateWithoutLock: function(slotId, decisionFn) {
    // TD-01: fresh read must distinguish "read succeeded, row absent"
    // (→ SLOT_NOT_FOUND) from "storage read failed" (→ Result.fail).
    // The legacy findById() swallowed storage exceptions into null and
    // let a failure surface as SLOT_NOT_FOUND — unacceptable for the
    // fresh-re-read / stale-evidence-rejection path M4-F depends on.
    var readResult = SlotRepository.findByIdResult(slotId);
    if (!readResult.ok) {
      return readResult;
    }
    var slot = readResult.data;
    if (!slot) {
      return Result.fail('SLOT_NOT_FOUND', 'Slot ' + slotId + ' does not exist');
    }
    var decision = decisionFn(slot);
    if (!decision.ok) return decision;

    // Skip update if decision.data is empty (no fields to update)
    if (!decision.data || Object.keys(decision.data).length === 0) {
      return Result.ok({ slotId: slotId });
    }

    var updated = GoogleSheets.updateRowByColumn(
      Config.VOCABULARY.SHEETS.AVAILABILITY, 'slot_id', slotId, decision.data
    );

    if (!updated) {
      return Result.fail(
        'UPDATE_FAILED',
        'Failed to update slot ' + slotId + ' during atomicUpdate',
        { slotId: slotId, data: decision.data }
      );
    }

    return Result.ok(Object.assign({ slotId: slotId }, decision.data));
  },

  /**
   * Expire open slots as one repository-owned critical section.
   * Candidate discovery and final state/time validation use the same fresh
   * snapshot while holding the script-wide lock shared with atomic slot writes.
   * Only the status column is written; row snapshots are never written back.
   */
  expirePassedFreeSlots: function(nowMs) {
    return Lock.runExclusive('maintenance-expiration', function() {
      var rows;
      try {
        rows = GoogleSheets.getAllRows(Config.VOCABULARY.SHEETS.AVAILABILITY);
      } catch (e) {
        return Result.fail('SLOT_EXPIRATION_READ_FAILED',
          'Failed to read Availability during expiration', { message: e.message });
      }

      var seenIds = {};
      var rowNumbers = [];
      for (var i = 0; i < rows.length; i++) {
        var row = rows[i];
        if (!row || !row.slot_id || !Number.isInteger(row._rowNumber)) {
          return Result.fail('SLOT_EXPIRATION_INVALID_ROW',
            'Availability contains a row without a valid slot_id/row number',
            { rowNumber: row && row._rowNumber });
        }
        var id = String(row.slot_id);
        if (seenIds[id]) {
          return Result.fail('SLOT_EXPIRATION_DUPLICATE_SLOT_ID',
            'Duplicate slot_id prevents safe expiration',
            { slotId: id });
        }
        seenIds[id] = true;

        if (row.status !== Config.VOCABULARY.STATUS.FREE) continue;
        var slotTime = LegacySlotTimeParser.toComparableTime(row.sort_key);
        if (slotTime === null || slotTime >= nowMs) continue;
        rowNumbers.push(row._rowNumber);
      }

      if (rowNumbers.length === 0) return Result.ok({ expired: 0, writes: 0 });
      try {
        var write = GoogleSheets.updateColumnValuesByRowNumbers(
          Config.VOCABULARY.SHEETS.AVAILABILITY,
          'status',
          rowNumbers,
          Config.VOCABULARY.STATUS.EXPIRED
        );
        return Result.ok({ expired: write.updated, writes: write.writes });
      } catch (e) {
        return Result.fail('SLOT_EXPIRATION_WRITE_FAILED',
          'Failed to write expired slot statuses', { message: e.message });
      }
    });
  },

  /**
   * Clean all expired RESERVED holds from one fresh Availability snapshot.
   * Discovery, identity checks, expiry checks, StateMachine validation and
   * writes share the script-wide lock. This replaces per-candidate point
   * reads/lock acquisitions while preserving the final freshness boundary.
   */
  cleanupExpiredReservations: function(nowMs, targetSlotId, lockKey) {
    return Lock.runExclusive(lockKey || 'maintenance-reservation-cleanup', function() {
      var rows;
      try {
        rows = GoogleSheets.getAllRows(Config.VOCABULARY.SHEETS.AVAILABILITY);
      } catch (e) {
        return Result.fail('RESERVATION_CLEANUP_READ_FAILED',
          'Failed to read Availability during expired reservation cleanup', { message: e.message });
      }
      var seenIds = {};
      var rowNumbers = [];
      var staleExpiryMarkerRowNumbers = [];
      var skipped = 0;
      var targetRow = null;
      var targetOutcome = null;
      for (var i = 0; i < rows.length; i++) {
        var row = rows[i];
        if (!row || !row.slot_id || !Number.isInteger(row._rowNumber) || row._rowNumber < 2) {
          return Result.fail('RESERVATION_CLEANUP_INVALID_ROW',
            'Availability contains a row without a valid slot identity/row number',
            { rowNumber: row && row._rowNumber });
        }
        var id = String(row.slot_id);
        if (seenIds[id]) {
          return Result.fail('RESERVATION_CLEANUP_DUPLICATE_SLOT_ID',
            'Duplicate slot_id prevents safe reservation cleanup', { slotId: id });
        }
        seenIds[id] = true;
        if (targetSlotId && id === String(targetSlotId)) targetRow = row;
        if (targetSlotId && id !== String(targetSlotId)) continue;
        var rawUntil = row.reserved_until_unix;
        // A prior run may have released the slot but failed while clearing
        // reserved_until_unix. FREE rows with a remaining marker are safe,
        // independent reconciliation candidates; retry this metadata cleanup
        // without re-entering the reservation lifecycle.
        if (row.status === Config.VOCABULARY.STATUS.FREE) {
          if (rawUntil !== '' && rawUntil !== null && rawUntil !== undefined &&
              !(typeof rawUntil === 'string' && rawUntil.trim() === '')) {
            staleExpiryMarkerRowNumbers.push(row._rowNumber);
            if (targetSlotId) targetOutcome = { status: 'SKIPPED_STATE', currentStatus: row.status };
          } else if (targetSlotId) {
            targetOutcome = { status: 'SKIPPED_STATE', currentStatus: row.status };
          }
          continue;
        }
        if (row.status !== Config.VOCABULARY.STATUS.RESERVED) {
          if (targetSlotId) targetOutcome = { status: 'SKIPPED_STATE', currentStatus: row.status };
          continue;
        }
        // Empty/missing timestamps are not epoch zero. Fail closed by
        // leaving the reservation untouched and reporting it as skipped.
        if (rawUntil === '' || rawUntil === null || rawUntil === undefined ||
            (typeof rawUntil === 'string' && rawUntil.trim() === '')) {
          skipped++;
          if (targetSlotId) targetOutcome = { status: 'SKIPPED_STATE', reason: 'INVALID_EXPIRY' };
          continue;
        }
        var until = Number(rawUntil);
        if (!isFinite(until)) {
          skipped++;
          if (targetSlotId) targetOutcome = { status: 'SKIPPED_STATE', reason: 'INVALID_EXPIRY' };
          continue;
        }
        if (until >= nowMs) {
          if (targetSlotId) targetOutcome = { status: 'SKIPPED_NOT_EXPIRED', reservedUntilUnix: until };
          continue;
        }
        var nextStatus = StateMachine.resolve(row.status, 'CleanupReservation');
        if (nextStatus !== Config.VOCABULARY.STATUS.FREE) {
          return Result.fail('RESERVATION_CLEANUP_INVALID_TRANSITION',
            'StateMachine rejected expired reservation cleanup', { slotId: id, status: row.status });
        }
        rowNumbers.push(row._rowNumber);
      }
      if (targetSlotId && !targetRow) {
        return Result.fail('NOT_FOUND', 'Slot ' + targetSlotId + ' does not exist');
      }
      if (!rowNumbers.length && !staleExpiryMarkerRowNumbers.length) {
        return Result.ok(Object.assign({
          cleaned: 0,
          skipped: targetSlotId && targetOutcome ? 1 : skipped,
          writes: 0,
          staleExpiryMarkersCleared: 0
        }, targetSlotId ? targetOutcome || { status: 'SKIPPED_STATE', currentStatus: targetRow.status } : {}));
      }
      // Sheets does not provide a transaction across multiple setValues calls.
      // Keep the expiry marker and RESERVED state until patient ownership fields
      // are cleared; publish FREE only after that succeeds. The final marker
      // stage also includes FREE rows left with stale metadata by an earlier
      // partial failure, making the last stage safely retryable on a later run.
      var completedWrites = 0;
      function writeStage(targetRows, fields, stage) {
        if (!targetRows.length) return null;
        try {
          var result = GoogleSheets.updateRowsFieldsByRowNumbers(
            Config.VOCABULARY.SHEETS.AVAILABILITY, targetRows, fields
          );
          completedWrites += result.writes || 0;
          return null;
        } catch (error) {
          var writeDetails = error.details || {};
          completedWrites += writeDetails.completedWrites || 0;
          return Result.fail('RESERVATION_CLEANUP_PARTIAL_WRITE',
            'Expired reservation cleanup stopped during ' + stage,
            {
              stage: stage,
              message: error.message,
              candidateCount: targetRows.length,
              // Number of rows whose complete field set for THIS stage was
              // confirmed by successful range writes. The failed range is
              // excluded because its persisted effects are unknown.
              completedRows: writeDetails.completedRows || 0,
              completedWrites: completedWrites,
              failedRange: writeDetails.failedRange || null,
              retryable: true
            });
        }
      }

      var failure = writeStage(rowNumbers, {
        patient_name: '',
        reserved_until: ''
      }, 'CLEAR_NON_OWNER_FIELDS');
      if (failure) return failure;

      // Keep phone as the last ownership lookup key until all other patient
      // fields have cleared. It is written alone before the state transition.
      failure = writeStage(rowNumbers, { phone: '' }, 'CLEAR_OWNER_PHONE');
      if (failure) return failure;

      failure = writeStage(rowNumbers, {
        status: Config.VOCABULARY.STATUS.FREE
      }, 'RELEASE_RESERVATION');
      if (failure) return failure;

      // Include rows left FREE with stale markers by a previous run. If this
      // write fails, the next invocation rediscovers them independently.
      var markerRows = rowNumbers.concat(staleExpiryMarkerRowNumbers).sort(function(a, b) { return a - b; });
      failure = writeStage(markerRows, { reserved_until_unix: '' }, 'CLEAR_EXPIRY_MARKER');
      if (failure) return failure;

      return Result.ok({
        cleaned: rowNumbers.length,
        skipped: skipped,
        writes: completedWrites,
        staleExpiryMarkersCleared: staleExpiryMarkerRowNumbers.length,
        status: targetSlotId ? (rowNumbers.length ? 'CLEANED' : (targetOutcome ? targetOutcome.status : 'SKIPPED_STATE')) : undefined,
        slotId: targetSlotId || undefined
      });
    });
  },

  // Compatibility API retained for existing callers. It delegates to the
  // same locked, fresh-snapshot, StateMachine-validated, staged cleanup path
  // instead of maintaining a second single-row mutation implementation.
  cleanupExpiredReservation: function(slotId, nowMs) {
    var result = SlotRepository.cleanupExpiredReservations(nowMs, slotId, 'maintenance');
    if (!result.ok) return result;
    return Result.ok({
      status: result.data.status || (result.data.cleaned > 0 ? 'CLEANED' : 'SKIPPED_STATE'),
      slotId: slotId,
      currentStatus: result.data.currentStatus,
      reason: result.data.reason,
      reservedUntilUnix: result.data.reservedUntilUnix,
      staleExpiryMarkersCleared: result.data.staleExpiryMarkersCleared || 0
    });
  },

  insert: function(slotFields) {
    var record = Object.assign(
      { slot_id: IdGenerator.generateSlotId(), status: Config.VOCABULARY.STATUS.FREE },
      slotFields
    );
    GoogleSheets.appendRow(Config.VOCABULARY.SHEETS.AVAILABILITY, record);
    return Result.ok(record);
  },

  _isAvailable: function(value) {
    if (value === true) return true;
    if (typeof value === 'string') {
      var trimmed = value.trim().toUpperCase();
      if (trimmed === 'TRUE') return true;
    }
    return false;
  },

  /**
   * M4-C Continuation §12 — public operational-availability flag check
   * for reservation decision functions running inside atomicUpdate.
   * Same truth as the internal read predicate: true / 'TRUE' only.
   */
  isOperationallyAvailable: function(value) {
    return SlotRepository._isAvailable(value);
  }
};

SlotRepository.findLatestSortKey = function() {
  try {
    var all = GoogleSheets.getAllRows(Config.VOCABULARY.SHEETS.AVAILABILITY);
    if (all.length === 0) return Result.ok(null);

    var maxKey = null;
    for (var i = 0; i < all.length; i++) {
      var key = all[i].sort_key;
      if (key && (maxKey === null || key > maxKey)) {
        maxKey = key;
      }
    }
    return Result.ok(maxKey);
  } catch (e) {
    return Result.fail('AVAILABILITY_QUERY_FAILED', 'Failed to read Availability sheet for latest sort key', e.message);
  }
};

SlotRepository.insertBatch = function(slots) {
  if (!slots || slots.length === 0) return Result.ok({ inserted: 0 });

  var headers = GoogleSheets.getHeaders(Config.VOCABULARY.SHEETS.AVAILABILITY);
  var rows = slots.map(function(slot) {
    return headers.map(function(h) {
      return slot.hasOwnProperty(h) ? slot[h] : '';
    });
  });

  return GoogleSheets.appendRows(Config.VOCABULARY.SHEETS.AVAILABILITY, rows);
};
