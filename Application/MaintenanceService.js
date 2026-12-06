const MaintenanceService = {

  runCleanup: function() {
    var nowMs = Clock.now().getTime();
    var result = SlotRepository.cleanupExpiredReservations(nowMs);
    if (!result.ok) {
      return Result.fail(
        'MAINTENANCE_CLEANUP_FAILED',
        'Failed to safely clean expired reservations',
        result.error
      );
    }
    return Result.ok({ cleaned: result.data.cleaned, skipped: result.data.skipped, staleExpiryMarkersCleared: result.data.staleExpiryMarkersCleared || 0 });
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
