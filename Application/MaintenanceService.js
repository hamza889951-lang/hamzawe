const MaintenanceService = {

  runCleanup: function() {
    var nowMs = Clock.now().getTime();
    var candidateQuery = SlotRepository.queryResult(function(row) {
      if (row.status !== Config.VOCABULARY.STATUS.RESERVED) return false;
      var until = Number(row.reserved_until_unix);
      if (isNaN(until)) return false;
      return until < nowMs;
    });
    if (!candidateQuery.ok) {
      return Result.fail(
        'MAINTENANCE_CLEANUP_QUERY_FAILED',
        'Failed to read Availability while finding expired reservations',
        candidateQuery.error
      );
    }
    var expiredCandidates = candidateQuery.data;

    if (expiredCandidates.length === 0) {
      return Result.ok({ cleaned: 0, skipped: 0 });
    }

    var cleaned = 0;
    var skipped = 0;

    for (var i = 0; i < expiredCandidates.length; i++) {
      var candidate = expiredCandidates[i];
      var result = SlotRepository.cleanupExpiredReservation(candidate.slot_id, nowMs);

      if (!result.ok) {
        return result;
      }

      if (result.data && result.data.status === 'CLEANED') {
        cleaned++;
      } else if (
        result.data &&
        (result.data.status === 'SKIPPED_STATE' || result.data.status === 'SKIPPED_NOT_EXPIRED')
      ) {
        skipped++;
      }
    }

    return Result.ok({ cleaned: cleaned, skipped: skipped });
  },

  runExpiration: function() {
    var nowMs = Clock.now().getTime();
    var result = SlotRepository.expirePassedFreeSlots(nowMs);
    if (!result.ok) {
      return Result.fail(
        'MAINTENANCE_EXPIRATION_FAILED',
        'Failed to safely expire passed FREE slots',
        result.error
      );
    }
    return Result.ok({ expired: result.data.expired });

  },

  run: function() {
    var cleanupResult = this.runCleanup();
    var expirationResult = this.runExpiration();
    var confirmedReconciliationResult;
    try {
      confirmedReconciliationResult = ConfirmedAppointmentReconciliationService.run();
    } catch (e) {
      confirmedReconciliationResult = Result.fail('CONFIRMED_RECONCILIATION_EXCEPTION', e.message || 'Confirmed appointment reconciliation failed', e.stack);
    }
    var cleaned = (cleanupResult.ok) ? cleanupResult.data.cleaned : 0;
    var expired = (expirationResult.ok) ? expirationResult.data.expired : 0;
    var cleanupOk = cleanupResult.ok;
    var expirationOk = expirationResult.ok;
    var confirmedReconciliationOk = !!(confirmedReconciliationResult && confirmedReconciliationResult.ok);
    var confirmedReconciliation = confirmedReconciliationOk ? confirmedReconciliationResult.data : null;
    var allOk = cleanupOk && expirationOk && confirmedReconciliationOk;

    LogRepository.write({
      timestamp: Clock.now(), command: 'MAINTENANCE_RUN', phone: '', slotId: '',
      stage: 'END', success: allOk, durationMs: null,
      error: JSON.stringify({ cleaned: cleaned, expired: expired, cleanupOk: cleanupOk, expirationOk: expirationOk, confirmedReconciliation: confirmedReconciliationOk ? confirmedReconciliation : confirmedReconciliationResult && confirmedReconciliationResult.error })
    });

    if (allOk) return Result.ok({ cleaned: cleaned, expired: expired, confirmedReconciliation: confirmedReconciliation });

    return Result.fail('MAINTENANCE_PARTIAL_FAILURE', 'One or more maintenance sub-stages failed', { cleaned: cleaned, expired: expired, cleanupOk: cleanupOk, expirationOk: expirationOk, confirmedReconciliationOk: confirmedReconciliationOk, confirmedReconciliation: confirmedReconciliationResult && confirmedReconciliationResult.error });
  }
};
