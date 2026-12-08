/**
 * B6LifecycleService
 *
 * B6 application boundary for durable lifecycle ownership, checkpoints,
 * terminal proof, unresolved classification, recovery audit, and the internal
 * trusted-recovery seam. It is not a public endpoint and does not implement
 * Doctor Dashboard authentication.
 */
const B6LifecycleService = {
  COMMANDS: {
    CHANGE: 'CHANGE',
    CANCEL: 'CANCEL'
  },

  LIFECYCLE_STATES: {
    REJECTED_NO_EFFECT: 'REJECTED_NO_EFFECT',
    ACTIVE_PRE_EFFECT: 'ACTIVE_PRE_EFFECT',
    ACTIVE_POST_EFFECT: 'ACTIVE_POST_EFFECT',
    UNRESOLVED: 'UNRESOLVED',
    RECOVERY_REQUIRED: 'RECOVERY_REQUIRED',
    RESOLVED_CHANGE: 'RESOLVED_CHANGE',
    RESOLVED_CANCEL: 'RESOLVED_CANCEL',
    RELEASE_PENDING: 'RELEASE_PENDING',
    RELEASED: 'RELEASED'
  },

  OWNERSHIP_STATES: {
    NONE: 'NONE',
    HELD_ACTIVE: 'HELD_ACTIVE',
    HELD_UNRESOLVED: 'HELD_UNRESOLVED',
    HELD_RECOVERY: 'HELD_RECOVERY',
    RELEASE_PENDING: 'RELEASE_PENDING',
    RELEASED: 'RELEASED'
  },

  CHECKPOINTS: {
    OWNERSHIP_ACQUIRED: 'OWNERSHIP_ACQUIRED',
    OLD_APPOINTMENT_VERIFIED: 'OLD_APPOINTMENT_VERIFIED',
    NEW_SLOT_RESERVED: 'NEW_SLOT_RESERVED',
    NEW_SLOT_CONFIRMED: 'NEW_SLOT_CONFIRMED',
    CALENDAR_CREATE_ATTEMPTED: 'CALENDAR_CREATE_ATTEMPTED',
    CALENDAR_CREATE_CONFIRMED: 'CALENDAR_CREATE_CONFIRMED',
    CALENDAR_EVENT_ID_PERSISTED: 'CALENDAR_EVENT_ID_PERSISTED',
    OLD_CALENDAR_DELETE_ATTEMPTED: 'OLD_CALENDAR_DELETE_ATTEMPTED',
    OLD_CALENDAR_DELETE_CONFIRMED: 'OLD_CALENDAR_DELETE_CONFIRMED',
    OLD_SLOT_FREED: 'OLD_SLOT_FREED',
    TARGET_APPOINTMENT_VERIFIED: 'TARGET_APPOINTMENT_VERIFIED',
    CALENDAR_DELETE_ATTEMPTED: 'CALENDAR_DELETE_ATTEMPTED',
    CALENDAR_DELETE_CONFIRMED: 'CALENDAR_DELETE_CONFIRMED',
    SLOT_FREED: 'SLOT_FREED',
    TERMINAL_CHANGE_PROVEN: 'TERMINAL_CHANGE_PROVEN',
    TERMINAL_CANCEL_PROVEN: 'TERMINAL_CANCEL_PROVEN',
    RELEASE_PENDING: 'RELEASE_PENDING',
    RELEASED: 'RELEASED'
  },

  RECOVERY_DECISIONS: {
    RESOLVE_CHANGE: 'RESOLVE_CHANGE',
    RESOLVE_CANCEL: 'RESOLVE_CANCEL',
    CLOSE_RELEASE_PENDING: 'CLOSE_RELEASE_PENDING',
    CLEANUP_TERMINAL_CLAIM: 'CLEANUP_TERMINAL_CLAIM'
  },

  begin: function(phone, command) {
    var storesResult = this._ensureStores();
    if (!storesResult.ok) return storesResult;

    var latestResult = B6LifecycleRepository.latestByPhone(phone);
    if (!latestResult.ok) return latestResult;
    if (this._isBlockingJournalRecord(latestResult.data)) {
      return Result.fail(
        'B6_LIFECYCLE_JOURNAL_BLOCKED',
        'A prior B6 lifecycle record remains unresolved or release-pending',
        { phone: phone, operationId: latestResult.data.operation_id || '' }
      );
    }

    var ownershipResult = AppointmentRepository.acquireB6LifecycleOwnership(phone, command);
    if (!ownershipResult.ok) {
      this._diagnostic('B6_OWNERSHIP_BLOCKED', phone, '', ownershipResult.error);
      return ownershipResult;
    }

    var data = ownershipResult.data;
    if (data.status === 'REJECTED_NO_EFFECT') {
      return Result.fail(
        'NO_CONFIRMED_APPOINTMENT',
        'No confirmed appointment exists for this phone',
        { phone: phone, command: command }
      );
    }

    var ctx = {
      operationId: data.operationId,
      ownerToken: data.ownerToken,
      phone: data.phone,
      command: command,
      oldSlot: data.appointment || null,
      oldSlotId: data.appointment ? data.appointment.slot_id : '',
      newSlot: null,
      newSlotId: '',
      calendarEventId: '',
      calendarId: '',
      calendarCorrelationId: data.operationId,
      recoveryCaseId: data.recoveryCaseId || '',
      lifecycleState: this.LIFECYCLE_STATES.ACTIVE_PRE_EFFECT,
      ownershipState: data.ownershipState,
      lastCheckpoint: '',
      createdAt: Clock.now(),
      oldCalendarDeleteResult: null
    };

    if (data.status === 'RECOVERY_REQUIRED') {
      return this.enterUnresolved(
        ctx,
        'AMBIGUOUS_ACTIVE_APPOINTMENT',
        { activeCount: data.activeCount }
      );
    }

    var checkpointResult = this.recordCheckpoint(
      ctx,
      this.LIFECYCLE_STATES.ACTIVE_PRE_EFFECT,
      this.OWNERSHIP_STATES.HELD_ACTIVE,
      this.CHECKPOINTS.OWNERSHIP_ACQUIRED,
      {}
    );
    if (!checkpointResult.ok) {
      return this.enterUnresolved(
        ctx,
        'CHECKPOINT_PERSISTENCE_UNKNOWN',
        checkpointResult.error
      );
    }

    return Result.ok(ctx);
  },

  recordCheckpoint: function(ctx, lifecycleState, ownershipState, checkpoint, patch) {
    var record = this._buildRecord(ctx, lifecycleState, ownershipState, checkpoint, patch || {});
    var result = B6LifecycleRepository.appendCheckpoint(record);
    if (!result.ok) return result;

    ctx.lifecycleState = lifecycleState;
    ctx.ownershipState = ownershipState;
    ctx.lastCheckpoint = checkpoint;
    this._applyPatch(ctx, patch || {});
    return Result.ok(ctx);
  },

  enterUnresolved: function(ctx, reason, details) {
    if (!ctx.recoveryCaseId) ctx.recoveryCaseId = 'RCV_' + ULID.generate();

    var ownershipResult = AppointmentRepository.setB6LifecycleOwnershipState(
      ctx.phone,
      ctx.ownerToken,
      this.OWNERSHIP_STATES.HELD_UNRESOLVED,
      { recoveryCaseId: ctx.recoveryCaseId, unresolvedReason: reason }
    );

    var ownershipState = ownershipResult.ok
      ? this.OWNERSHIP_STATES.HELD_UNRESOLVED
      : this.OWNERSHIP_STATES.HELD_UNRESOLVED;

    var lifecycleRecord = this._buildRecord(
      ctx,
      this.LIFECYCLE_STATES.UNRESOLVED,
      ownershipState,
      ctx.lastCheckpoint || this.CHECKPOINTS.OWNERSHIP_ACQUIRED,
      {
        recovery_state: this.LIFECYCLE_STATES.RECOVERY_REQUIRED,
        recovery_case_id: ctx.recoveryCaseId,
        details: this._details({ reason: reason, details: details || null })
      }
    );

    var lifecycleResult = B6LifecycleRepository.appendCheckpoint(lifecycleRecord);
    var auditResult = B6RecoveryAuditRepository.append({
      recovery_case_id: ctx.recoveryCaseId,
      operation_id: ctx.operationId,
      operator_id: '',
      phone: ctx.phone,
      old_slot_id: ctx.oldSlotId,
      new_slot_id: ctx.newSlotId,
      initial_state: ctx.lifecycleState || this.LIFECYCLE_STATES.ACTIVE_PRE_EFFECT,
      evidence_summary: this._details({ reason: reason, details: details || null }),
      decision: this.LIFECYCLE_STATES.RECOVERY_REQUIRED,
      verification_result: lifecycleResult.ok ? 'RECOVERY_STATE_RECORDED' : 'LIFECYCLE_RECORD_AMBIGUOUS',
      release_result: 'OWNERSHIP_RETAINED'
    });

    var alertResult = B6RecoveryAlertRepository.notifyRecoveryRequired({
      operationId: ctx.operationId,
      recoveryCaseId: ctx.recoveryCaseId,
      reason: reason
    }, function(phone, message, options) {
      return MessagingPolicyService.sendProactive(phone, message, options);
    });

    this._diagnostic('B6_RECOVERY_REQUIRED', ctx.phone, ctx.oldSlotId, {
      reason: reason,
      operationId: ctx.operationId,
      recoveryCaseId: ctx.recoveryCaseId,
      ownershipResult: ownershipResult.ok ? null : ownershipResult.error,
      lifecycleResult: lifecycleResult.ok ? null : lifecycleResult.error,
      auditResult: auditResult.ok ? null : auditResult.error,
      alertResult: alertResult.ok ? null : alertResult.error
    });

    ctx.lifecycleState = this.LIFECYCLE_STATES.UNRESOLVED;
    ctx.ownershipState = this.OWNERSHIP_STATES.HELD_UNRESOLVED;

    return Result.fail(
      'RECOVERY_REQUIRED',
      'B6 lifecycle entered recovery-required state',
      {
        operationId: ctx.operationId,
        recoveryCaseId: ctx.recoveryCaseId,
        reason: reason,
        lifecycleRecorded: lifecycleResult.ok,
        auditRecorded: auditResult.ok,
        alertSent: alertResult.ok
      }
    );
  },

  rejectNoEffect: function(ctx, reason, details) {
    var rejected = this.recordCheckpoint(
      ctx,
      this.LIFECYCLE_STATES.REJECTED_NO_EFFECT,
      this.OWNERSHIP_STATES.HELD_ACTIVE,
      ctx.lastCheckpoint || this.CHECKPOINTS.OWNERSHIP_ACQUIRED,
      { details: this._details({ reason: reason, details: details || null }) }
    );
    if (!rejected.ok) {
      return this.enterUnresolved(ctx, 'CHECKPOINT_PERSISTENCE_UNKNOWN', rejected.error);
    }

    return this._releaseAfterTerminal(
      ctx,
      this.LIFECYCLE_STATES.REJECTED_NO_EFFECT,
      ctx.lastCheckpoint || this.CHECKPOINTS.OWNERSHIP_ACQUIRED
    );
  },

  completeTerminalChange: function(ctx) {
    return this._releaseAfterTerminal(
      ctx,
      this.LIFECYCLE_STATES.RESOLVED_CHANGE,
      this.CHECKPOINTS.TERMINAL_CHANGE_PROVEN
    );
  },

  completeTerminalCancel: function(ctx) {
    return this._releaseAfterTerminal(
      ctx,
      this.LIFECYCLE_STATES.RESOLVED_CANCEL,
      this.CHECKPOINTS.TERMINAL_CANCEL_PROVEN
    );
  },

  _releaseAfterTerminal: function(ctx, terminalState, terminalCheckpoint) {
    var terminal = this.recordCheckpoint(
      ctx,
      terminalState,
      ctx.ownershipState || this.OWNERSHIP_STATES.HELD_ACTIVE,
      terminalCheckpoint,
      {}
    );
    if (!terminal.ok) return this.enterUnresolved(ctx, 'CHECKPOINT_PERSISTENCE_UNKNOWN', terminal.error);

    // A recovery case identity is checkpointed before the final Properties
    // release boundary. If the post-release journal append is ambiguous, a
    // trusted recovery caller has a durable case reference and normal admission
    // remains blocked by the RELEASE_PENDING journal entry.
    if (!ctx.recoveryCaseId) ctx.recoveryCaseId = 'RCV_' + ULID.generate();

    // Contract order: durable journal fence first, durable ownership state
    // second, then claim deletion. A normal admission observes RELEASE_PENDING
    // and remains blocked even if the final RELEASED append later becomes
    // ambiguous.
    var pending = this.recordCheckpoint(
      ctx,
      this.LIFECYCLE_STATES.RELEASE_PENDING,
      this.OWNERSHIP_STATES.RELEASE_PENDING,
      this.CHECKPOINTS.RELEASE_PENDING,
      {}
    );
    if (!pending.ok) return this.enterUnresolved(ctx, 'CHECKPOINT_PERSISTENCE_UNKNOWN', pending.error);

    var stateResult = AppointmentRepository.setB6LifecycleOwnershipState(
      ctx.phone,
      ctx.ownerToken,
      this.OWNERSHIP_STATES.RELEASE_PENDING,
      { terminalState: terminalState, recoveryCaseId: ctx.recoveryCaseId }
    );
    if (!stateResult.ok) {
      return this.enterUnresolved(ctx, 'RELEASE_PENDING_PERSISTENCE_UNKNOWN', stateResult.error);
    }

    var releaseResult = AppointmentRepository.releaseB6LifecycleOwnership(ctx.phone, ctx.ownerToken);
    if (!releaseResult.ok) {
      B6RecoveryAuditRepository.append({
        recovery_case_id: ctx.recoveryCaseId || '',
        operation_id: ctx.operationId,
        operator_id: '',
        phone: ctx.phone,
        old_slot_id: ctx.oldSlotId,
        new_slot_id: ctx.newSlotId,
        initial_state: terminalState,
        evidence_summary: 'Terminal proof exists; ownership release did not complete.',
        decision: this.LIFECYCLE_STATES.RELEASE_PENDING,
        verification_result: 'TERMINAL_PROVEN',
        release_result: 'RELEASE_FAILED'
      });
      this._diagnostic('B6_RELEASE_FAILED', ctx.phone, ctx.oldSlotId, releaseResult.error);
      return Result.ok({
        terminalState: terminalState,
        releasePending: true,
        releaseError: releaseResult.error
      });
    }

    var released = this.recordCheckpoint(
      ctx,
      this.LIFECYCLE_STATES.RELEASED,
      this.OWNERSHIP_STATES.RELEASED,
      this.CHECKPOINTS.RELEASED,
      {}
    );
    if (!released.ok) {
      B6RecoveryAuditRepository.append({
        recovery_case_id: ctx.recoveryCaseId,
        operation_id: ctx.operationId,
        operator_id: '',
        phone: ctx.phone,
        old_slot_id: ctx.oldSlotId,
        new_slot_id: ctx.newSlotId,
        initial_state: terminalState,
        evidence_summary: 'Ownership release succeeded but RELEASED checkpoint persistence is ambiguous.',
        decision: this.LIFECYCLE_STATES.RECOVERY_REQUIRED,
        verification_result: 'TERMINAL_PROVEN_RELEASE_CHECKPOINT_UNKNOWN',
        release_result: 'PROPERTY_RELEASED_JOURNAL_UNCONFIRMED'
      });
      B6RecoveryAlertRepository.notifyRecoveryRequired({
        operationId: ctx.operationId,
        recoveryCaseId: ctx.recoveryCaseId,
        reason: 'RELEASE_CHECKPOINT_PERSISTENCE_UNKNOWN'
      }, function(phone, message, options) {
        return MessagingPolicyService.sendProactive(phone, message, options);
      });
      this._diagnostic('B6_RELEASE_CHECKPOINT_UNKNOWN', ctx.phone, ctx.oldSlotId, released.error);
      return Result.ok({
        terminalState: terminalState,
        released: true,
        releaseCheckpointUnknown: true,
        recoveryCaseId: ctx.recoveryCaseId
      });
    }

    return Result.ok({ terminalState: terminalState, released: true });
  },

  verifyReplacementAppointment: function(ctx) {
    var replacementResult = this._getSlotById(ctx.newSlotId);
    if (!replacementResult.ok) return replacementResult;
    var replacement = replacementResult.data;

    if (!replacement || replacement.status !== Config.VOCABULARY.STATUS.CONFIRMED ||
      replacement.phone !== ctx.phone) {
      return Result.fail('B6_REPLACEMENT_PROOF_FAILED', 'Replacement Slot is not a proven confirmed appointment');
    }

    var windowResult = this._calendarWindowForSlot(replacement);
    if (!windowResult.ok) return windowResult;

    // A create call can succeed in Calendar and fail before the event ID is
    // tagged/returned or persisted to Availability. During doctor recovery,
    // correlate the operation marker first; never create a replacement event.
    var candidateEventId = replacement.calendar_event_id || ctx.calendarEventId || '';
    var candidateCalendarId = ctx.calendarId || '';
    var matchesResult = CalendarRepository.findLifecycleEventsByOperationId(
      ctx.operationId,
      windowResult.data.start,
      windowResult.data.end,
      candidateCalendarId
    );
    if (!matchesResult.ok) return matchesResult;
    var matches = matchesResult.data.matches || [];
    if (matches.length !== 1) {
      return Result.fail(
        'B6_CALENDAR_CORRELATION_AMBIGUOUS',
        'Operation correlation did not produce exactly one replacement event',
        { count: matches.length, expectedEventId: candidateEventId || '' }
      );
    }
    if (!candidateEventId) candidateEventId = matches[0].eventId;
    if (matches[0].eventId !== candidateEventId) {
      return Result.fail(
        'B6_CALENDAR_CORRELATION_AMBIGUOUS',
        'The correlated Calendar event does not match the durable event reference',
        { correlatedEventId: matches[0].eventId, expectedEventId: candidateEventId }
      );
    }
    candidateCalendarId = matches[0].calendarId || candidateCalendarId;

    var inspection = CalendarRepository.inspectLifecycleAppointmentEvent(
      candidateEventId,
      candidateCalendarId,
      ctx.operationId
    );
    if (!inspection.ok || !inspection.data || inspection.data.status !== 'MATCH') {
      return Result.fail(
        'B6_REPLACEMENT_CALENDAR_PROOF_FAILED',
        'Replacement Calendar event is not proven',
        inspection.ok ? inspection.data : inspection.error
      );
    }

    if (replacement.calendar_event_id && replacement.calendar_event_id !== candidateEventId) {
      return Result.fail('B6_REPLACEMENT_EVENT_ID_CONFLICT',
        'Availability points to a different Calendar event than the operation correlation');
    }

    if (!replacement.calendar_event_id) {
      if (ctx.ownershipState !== this.OWNERSHIP_STATES.HELD_RECOVERY || !ctx.ownerToken) {
        return Result.fail(
          'B6_REPLACEMENT_EVENT_ID_PERSISTENCE_REQUIRED',
          'Calendar event is correlated but Availability event ID can only be repaired under recovery ownership'
        );
      }
      var persist = AppointmentRepository.atomicUpdateB6OwnedSlot(
        replacement.slot_id,
        ctx.phone,
        ctx.operationId,
        ctx.ownerToken,
        function(freshSlot) {
          if (freshSlot.status !== Config.VOCABULARY.STATUS.CONFIRMED ||
              freshSlot.phone !== ctx.phone ||
              (freshSlot.calendar_event_id && freshSlot.calendar_event_id !== candidateEventId)) {
            return Result.fail('B6_REPLACEMENT_EVENT_ID_CONFLICT',
              'Fresh Availability state does not permit the correlated Calendar event ID');
          }
          return Result.ok(Object.assign({}, freshSlot, {
            calendar_event_id: candidateEventId
          }));
        }
      );
      if (!persist.ok) return persist;
      replacement = Object.assign({}, replacement, { calendar_event_id: candidateEventId });
    }

    ctx.newSlot = replacement;
    ctx.newSlotId = replacement.slot_id;
    ctx.calendarEventId = candidateEventId;
    ctx.calendarId = candidateCalendarId;

    // If a prior execution stopped after persisting the event ID but before
    // appending its checkpoint, close that evidence gap during recovery.
    if (ctx.ownershipState === this.OWNERSHIP_STATES.HELD_RECOVERY &&
        [this.CHECKPOINTS.CALENDAR_CREATE_ATTEMPTED,
         this.CHECKPOINTS.CALENDAR_CREATE_CONFIRMED].indexOf(ctx.lastCheckpoint) !== -1) {
      var checkpoint = this.recordCheckpoint(
        ctx,
        this.LIFECYCLE_STATES.ACTIVE_POST_EFFECT,
        this.OWNERSHIP_STATES.HELD_RECOVERY,
        this.CHECKPOINTS.CALENDAR_EVENT_ID_PERSISTED,
        { calendar_event_id: candidateEventId, calendar_id: candidateCalendarId }
      );
      if (!checkpoint.ok) return checkpoint;
    }

    return Result.ok(replacement);
  },

  verifyTerminalChange: function(ctx) {
    var replacementResult = this.verifyReplacementAppointment(ctx);
    if (!replacementResult.ok) return replacementResult;

    var oldDelete = ctx.oldCalendarDeleteResult;
    if (!oldDelete ||
      oldDelete.status !== 'ABSENCE_OBSERVED' ||
      oldDelete.deleteConfirmed !== true ||
      oldDelete.absenceObserved !== true ||
      oldDelete.eventId !== ctx.oldCalendarEventId ||
      !oldDelete.calendarId) {
      return Result.fail(
        'B6_OLD_CALENDAR_ABSENCE_NOT_PROVEN',
        'Old Calendar deletion proof is incomplete',
        oldDelete || null
      );
    }

    var oldResult = this._getSlotById(ctx.oldSlotId);
    if (!oldResult.ok) return oldResult;
    if (!this._isFullFreeSlot(oldResult.data)) {
      return Result.fail('B6_OLD_SLOT_RECONCILIATION_FAILED', 'Old Slot is not fully reconciled to FREE');
    }

    var activeResult = SlotRepository.queryResult(function(slot) {
      return slot.phone === ctx.phone && slot.status === Config.VOCABULARY.STATUS.CONFIRMED;
    });
    if (!activeResult.ok) return activeResult;
    if (activeResult.data.length !== 1 || activeResult.data[0].slot_id !== ctx.newSlotId) {
      return Result.fail(
        'B6_TERMINAL_CHANGE_PROOF_FAILED',
        'Exactly one replacement confirmed Slot was not proven',
        { activeCount: activeResult.data.length }
      );
    }

    return Result.ok({ oldSlot: oldResult.data, replacementSlot: replacementResult.data });
  },

  verifyTerminalCancel: function(ctx) {
    var oldDelete = ctx.oldCalendarDeleteResult;
    if (!oldDelete ||
      oldDelete.status !== 'ABSENCE_OBSERVED' ||
      oldDelete.deleteConfirmed !== true ||
      oldDelete.absenceObserved !== true ||
      oldDelete.eventId !== ctx.oldCalendarEventId ||
      !oldDelete.calendarId) {
      return Result.fail(
        'B6_TARGET_CALENDAR_ABSENCE_NOT_PROVEN',
        'Target Calendar deletion proof is incomplete',
        oldDelete || null
      );
    }

    var targetResult = this._getSlotById(ctx.oldSlotId);
    if (!targetResult.ok) return targetResult;
    if (!this._isFullFreeSlot(targetResult.data)) {
      return Result.fail('B6_TARGET_SLOT_RECONCILIATION_FAILED', 'Target Slot is not fully reconciled to FREE');
    }

    var activeResult = SlotRepository.queryResult(function(slot) {
      return slot.phone === ctx.phone && slot.status === Config.VOCABULARY.STATUS.CONFIRMED;
    });
    if (!activeResult.ok) return activeResult;
    if (activeResult.data.length !== 0) {
      return Result.fail(
        'B6_CANCEL_TARGET_AMBIGUOUS',
        'A confirmed appointment remains after target cancellation',
        { activeCount: activeResult.data.length }
      );
    }

    return Result.ok({ targetSlot: targetResult.data });
  },

  /**
   * Read-only inventory of unresolved B6 cases for a trusted doctor.
   * This method never changes lifecycle ownership, Availability, or Calendar.
   */
  listRecoveryCases: function(authorizationContext) {
    if (!authorizationContext || !authorizationContext.operatorId ||
        authorizationContext.authorityType !== 'DOCTOR') {
      return Result.fail('B6_RECOVERY_AUTHORIZATION_REQUIRED',
        'Recovery inventory requires a trusted Doctor authorization context');
    }
    var rowsResult = B6LifecycleRepository.queryResult(function(row) {
      return !!row.phone;
    });
    if (!rowsResult.ok) return rowsResult;
    var rows = (rowsResult.data || []).slice().sort(function(a, b) {
      return Number(a._rowNumber || 0) - Number(b._rowNumber || 0);
    });
    var latestByOperation = {};
    rows.forEach(function(row) {
      var key = String(row.operation_id || '');
      if (key) latestByOperation[key] = row;
    });
    var blockingStates = [
      this.LIFECYCLE_STATES.ACTIVE_PRE_EFFECT,
      this.LIFECYCLE_STATES.ACTIVE_POST_EFFECT,
      this.LIFECYCLE_STATES.UNRESOLVED,
      this.LIFECYCLE_STATES.RECOVERY_REQUIRED,
      this.LIFECYCLE_STATES.RELEASE_PENDING
    ];
    var cases = Object.keys(latestByOperation).map(function(key) {
      return latestByOperation[key];
    }).filter(function(row) {
      return blockingStates.indexOf(String(row.lifecycle_state || '')) !== -1 ||
        [this.OWNERSHIP_STATES.HELD_ACTIVE, this.OWNERSHIP_STATES.HELD_UNRESOLVED,
          this.OWNERSHIP_STATES.HELD_RECOVERY, this.OWNERSHIP_STATES.RELEASE_PENDING]
          .indexOf(String(row.ownership_state || '')) !== -1;
    }, this).sort(function(a, b) {
      return Number(b._rowNumber || 0) - Number(a._rowNumber || 0);
    });
    // Journal rows cannot discover a process interruption between durable
    // Properties claim creation and the first append-only checkpoint. Merge a
    // read-only claim inventory so those fences remain visible to a doctor.
    var claimsResult = AppointmentRepository.listB6LifecycleOwnershipClaims();
    if (!claimsResult.ok) return claimsResult;
    var journalOperations = {};
    Object.keys(latestByOperation).forEach(function(operationId) {
      journalOperations[operationId] = latestByOperation[operationId];
    });
    var claimOnlyCases = (claimsResult.data || []).filter(function(claim) {
      return claim.malformed || !claim.operation_id ||
        !journalOperations[claim.operation_id] ||
        !this._isBlockingJournalRecord(journalOperations[claim.operation_id]);
    }, this).map(function(claim) {
      var matched = claim.operation_id ? journalOperations[claim.operation_id] : null;
      return {
        recovery_case_id: claim.recoveryCaseId || '',
        operation_id: claim.operation_id || '',
        command: matched ? matched.command || '' : claim.command || '',
        lifecycle_state: claim.malformed ? 'MALFORMED_CLAIM' :
          (matched ? 'CLAIM_WITH_TERMINAL_OR_NONBLOCKING_JOURNAL' : 'CLAIM_WITHOUT_JOURNAL'),
        ownership_state: claim.ownershipState || '',
        checkpoint: matched ? matched.checkpoint || '' : '',
        old_slot_id: matched ? matched.old_slot_id || '' : claim.oldSlotId || '',
        new_slot_id: matched ? matched.new_slot_id || '' : '',
        phone: claim.phone || '',
        _inventoryOnly: true
      };
    });
    var inventoryCases = cases.concat(claimOnlyCases).sort(function(a, b) {
      return Number(b._inventoryOnly ? Number.MAX_SAFE_INTEGER : b._rowNumber || 0) -
        Number(a._inventoryOnly ? Number.MAX_SAFE_INTEGER : a._rowNumber || 0);
    });

    return Result.ok({
      totalCount: inventoryCases.length,
      cases: inventoryCases.slice(0, 10).map(function(row) {
        return {
          recoveryCaseId: row.recovery_case_id || '',
          operationId: row.operation_id || '',
          command: row.command || '',
          lifecycleState: row.lifecycle_state || '',
          ownershipState: row.ownership_state || '',
          checkpoint: row.checkpoint || '',
          oldSlotId: row.old_slot_id || '',
          newSlotId: row.new_slot_id || '',
          phoneSuffix: String(row.phone || '').slice(-4),
          actionable: !!row.recovery_case_id &&
            (row.lifecycle_state === this.LIFECYCLE_STATES.UNRESOLVED ||
             row.lifecycle_state === this.LIFECYCLE_STATES.RECOVERY_REQUIRED ||
             row.lifecycle_state === this.LIFECYCLE_STATES.RELEASE_PENDING ||
             row.lifecycle_state === 'CLAIM_WITH_TERMINAL_OR_NONBLOCKING_JOURNAL'),
          inspectable: !!row.recovery_case_id,
          reconciliationRequired: !!row._inventoryOnly
        };
      }, this)
    });
  },

  /**
   * Read-only case inspection. All related state reads share the existing
   * booking recovery ScriptLock; no B6 ownership token is exposed.
   */
  inspectRecoveryCase: function(recoveryCaseId, authorizationContext) {
    if (!authorizationContext || !authorizationContext.operatorId ||
        authorizationContext.authorityType !== 'DOCTOR') {
      return Result.fail('B6_RECOVERY_AUTHORIZATION_REQUIRED',
        'Recovery inspection requires a trusted Doctor authorization context');
    }
    if (typeof recoveryCaseId !== 'string' || !/^RCV_[A-Za-z0-9_-]+$/.test(recoveryCaseId)) {
      return Result.fail('B6_RECOVERY_CASE_ID_INVALID', 'A valid recovery case ID is required');
    }

    // Locate a claim-only case before entering the recovery lock. The claim
    // is re-read and matched under the lock below, so this index is never
    // treated as ownership authority.
    var claimInventory = AppointmentRepository.listB6LifecycleOwnershipClaims();
    if (!claimInventory.ok) return claimInventory;
    var claimOnlyMatches = (claimInventory.data || []).filter(function(claim) {
      return !claim.malformed && claim.recoveryCaseId === recoveryCaseId;
    });
    if (claimOnlyMatches.length > 1) {
      return Result.fail('B6_RECOVERY_CASE_AMBIGUOUS', 'Recovery case ID matches multiple ownership claims');
    }

    // Hold ScriptLock only for the Sheets/Properties snapshot. Calendar reads
    // happen after releasing it so a slow external API cannot block bookings.
    var snapshotResult = SlotRepository.runBookingRecoveryExclusive(function() {
      var journal = B6LifecycleRepository.queryResult(function(row) {
        return row.recovery_case_id === recoveryCaseId;
      });
      if (!journal.ok) return journal;
      var rows = (journal.data || []).slice().sort(function(a, b) {
        return Number(a._rowNumber || 0) - Number(b._rowNumber || 0);
      });
      var lifecycle = rows.length ? rows[rows.length - 1] : null;
      var claimOnly = false;
      var ownership;
      var legacyClaim;
      if (!lifecycle) {
        if (claimOnlyMatches.length !== 1) {
          return Result.fail('B6_RECOVERY_CASE_NOT_FOUND', 'Recovery case does not exist');
        }
        var indexedClaim = claimOnlyMatches[0];
        ownership = AppointmentRepository.getB6LifecycleOwnershipWithinScriptLock(indexedClaim.phone);
        if (!ownership.ok) return ownership;
        if (!ownership.data ||
            ownership.data.recoveryCaseId !== recoveryCaseId ||
            ownership.data.operation_id !== indexedClaim.operation_id) {
          return Result.fail('B6_RECOVERY_SNAPSHOT_CHANGED',
            'Claim-only recovery identity changed before inspection');
        }
        lifecycle = {
          operation_id: ownership.data.operation_id || '',
          phone: indexedClaim.phone,
          command: ownership.data.command || '',
          old_slot_id: ownership.data.oldSlotId || '',
          new_slot_id: '',
          calendar_event_id: '',
          calendar_correlation_id: '',
          calendar_id: '',
          recovery_case_id: recoveryCaseId,
          lifecycle_state: 'CLAIM_WITHOUT_JOURNAL',
          ownership_state: ownership.data.ownershipState || '',
          checkpoint: ''
        };
        claimOnly = true;
      } else {
        if ([B6LifecycleService.LIFECYCLE_STATES.ACTIVE_PRE_EFFECT,
             B6LifecycleService.LIFECYCLE_STATES.ACTIVE_POST_EFFECT,
             B6LifecycleService.LIFECYCLE_STATES.UNRESOLVED,
             B6LifecycleService.LIFECYCLE_STATES.RECOVERY_REQUIRED,
             B6LifecycleService.LIFECYCLE_STATES.RELEASE_PENDING,
             B6LifecycleService.LIFECYCLE_STATES.RESOLVED_CHANGE,
             B6LifecycleService.LIFECYCLE_STATES.RESOLVED_CANCEL,
             B6LifecycleService.LIFECYCLE_STATES.RELEASED].indexOf(
               lifecycle.lifecycle_state) === -1) {
          return Result.fail('B6_RECOVERY_NOT_ELIGIBLE',
            'Only active, unresolved, release-pending, or terminal cases can be inspected',
            { lifecycleState: lifecycle.lifecycle_state });
        }
        ownership = AppointmentRepository.getB6LifecycleOwnershipWithinScriptLock(lifecycle.phone);
        if (!ownership.ok) return ownership;
      }
      legacyClaim = AppointmentRepository.getChangeClaimWithinScriptLock(lifecycle.phone);
      if (!legacyClaim.ok) return legacyClaim;
      var active = SlotRepository.queryResult(function(slot) {
        return slot.phone === lifecycle.phone &&
          (slot.status === Config.VOCABULARY.STATUS.RESERVED ||
           slot.status === Config.VOCABULARY.STATUS.CONFIRMED);
      });
      if (!active.ok) return active;
      var oldSlot = lifecycle.old_slot_id
        ? B6LifecycleService._getSlotById(lifecycle.old_slot_id) : Result.ok(null);
      if (!oldSlot.ok && lifecycle.old_slot_id) return oldSlot;
      var newSlot = lifecycle.new_slot_id
        ? B6LifecycleService._getSlotById(lifecycle.new_slot_id) : Result.ok(null);
      if (!newSlot.ok && lifecycle.new_slot_id) return newSlot;
      return Result.ok({
        lifecycle: lifecycle,
        claimOnly: claimOnly,
        currentOwnership: ownership.data ? {
          present: true,
          ownershipState: ownership.data.ownershipState || '',
          operationId: ownership.data.operation_id || ''
        } : { present: false },
        legacyB4ClaimPresent: !!legacyClaim.data,
        activeAppointments: (active.data || []).map(function(slot) {
          return {
            slotId: slot.slot_id,
            status: slot.status,
            isTargetOldSlot: slot.slot_id === lifecycle.old_slot_id,
            isTargetNewSlot: slot.slot_id === lifecycle.new_slot_id,
            hasCalendarEvent: !!slot.calendar_event_id
          };
        }),
        oldSlot: oldSlot.data ? {
          slotId: oldSlot.data.slot_id,
          status: oldSlot.data.status,
          phoneMatches: oldSlot.data.phone === lifecycle.phone,
          hasCalendarEvent: !!oldSlot.data.calendar_event_id
        } : null,
        newSlot: newSlot.data ? {
          slotId: newSlot.data.slot_id,
          status: newSlot.data.status,
          phoneMatches: newSlot.data.phone === lifecycle.phone,
          hasCalendarEvent: !!newSlot.data.calendar_event_id
        } : null
      });
    });
    if (!snapshotResult.ok) return snapshotResult;

    var lifecycle = snapshotResult.data.lifecycle;
    var evidence = snapshotResult.data.claimOnly
      ? Result.ok({ knownEvent: null, correlation: { result: 'NOT_STARTED_BEFORE_INITIAL_JOURNAL_CHECKPOINT' } })
      : this._collectRecoveryEvidence(lifecycle);
    if (!evidence.ok) return evidence;
    return Result.ok({
      recoveryCaseId: recoveryCaseId,
      operationId: lifecycle.operation_id,
      phoneSuffix: String(lifecycle.phone || '').slice(-4),
      command: lifecycle.command,
      lifecycleState: lifecycle.lifecycle_state,
      ownershipState: lifecycle.ownership_state,
      checkpoint: lifecycle.checkpoint,
      oldSlotId: lifecycle.old_slot_id || '',
      newSlotId: lifecycle.new_slot_id || '',
      currentOwnership: snapshotResult.data.currentOwnership,
      legacyB4ClaimPresent: snapshotResult.data.legacyB4ClaimPresent,
      activeAppointments: snapshotResult.data.activeAppointments,
      oldSlot: snapshotResult.data.oldSlot,
      newSlot: snapshotResult.data.newSlot,
      calendarEvidence: evidence.data,
      reconciliationRequired: snapshotResult.data.claimOnly === true,
      reconciliationStatus: snapshotResult.data.claimOnly
        ? 'NEEDS_RECONCILIATION' : 'INSPECTION_ONLY'
    });
  },

  recoverRecoveryCase: function(recoveryCaseId, authorizationContext, recoveryDecision, recoveryOwnerToken) {
    if (!authorizationContext || !authorizationContext.operatorId ||
      authorizationContext.authorityType !== 'DOCTOR') {
      return Result.fail(
        'B6_RECOVERY_AUTHORIZATION_REQUIRED',
        'Recovery requires a trusted Doctor authorization context'
      );
    }

    if (!recoveryDecision || !this._isAllowedRecoveryDecision(recoveryDecision.type)) {
      return Result.fail(
        'B6_RECOVERY_DECISION_INVALID',
        'Recovery decision must be RESOLVE_CHANGE, RESOLVE_CANCEL, CLOSE_RELEASE_PENDING, or CLEANUP_TERMINAL_CLAIM'
      );
    }

    var lifecycleResult = B6LifecycleRepository.latestByRecoveryCaseId(recoveryCaseId);
    if (!lifecycleResult.ok) return lifecycleResult;
    var lifecycle = lifecycleResult.data;
    if (!lifecycle) {
      return Result.fail('B6_RECOVERY_CASE_NOT_FOUND', 'Recovery case does not exist');
    }

    if (recoveryDecision.type === this.RECOVERY_DECISIONS.CLOSE_RELEASE_PENDING) {
      return this._closeReleasePending(lifecycle, authorizationContext, recoveryDecision, recoveryOwnerToken);
    }
    if (recoveryDecision.type === this.RECOVERY_DECISIONS.CLEANUP_TERMINAL_CLAIM) {
      return this._cleanupTerminalClaim(lifecycle, authorizationContext, recoveryDecision, recoveryOwnerToken);
    }

    // Recovery resolution may start only from an unresolved lifecycle record.
    // A recovery case ID is an identifier, not permission to resurrect an
    // ACTIVE, terminal, rejected, or already-released operation.
    if (lifecycle.lifecycle_state !== this.LIFECYCLE_STATES.UNRESOLVED &&
      lifecycle.lifecycle_state !== this.LIFECYCLE_STATES.RECOVERY_REQUIRED) {
      return Result.fail(
        'B6_RECOVERY_NOT_ELIGIBLE',
        'Recovery resolution is allowed only from UNRESOLVED or RECOVERY_REQUIRED',
        { lifecycleState: lifecycle.lifecycle_state, operationId: lifecycle.operation_id }
      );
    }

    if (recoveryDecision.type === this.RECOVERY_DECISIONS.RESOLVE_CHANGE &&
      lifecycle.command !== this.COMMANDS.CHANGE) {
      return Result.fail('B6_RECOVERY_DECISION_INVALID', 'RESOLVE_CHANGE requires a CHANGE lifecycle');
    }
    if (recoveryDecision.type === this.RECOVERY_DECISIONS.RESOLVE_CANCEL &&
      lifecycle.command !== this.COMMANDS.CANCEL) {
      return Result.fail('B6_RECOVERY_DECISION_INVALID', 'RESOLVE_CANCEL requires a CANCEL lifecycle');
    }

    var recoveryOwnership = AppointmentRepository.beginB6RecoveryOwnership(
      lifecycle.phone,
      recoveryCaseId,
      lifecycle.operation_id,
      authorizationContext.operatorId,
      recoveryOwnerToken
    );
    if (!recoveryOwnership.ok) return recoveryOwnership;

    var ctxResult = this._hydrateRecoveryContext(lifecycle, recoveryOwnership.data);
    if (!ctxResult.ok) {
      return this._recordRecoveryFailure(
        {
          operationId: lifecycle.operation_id,
          ownerToken: recoveryOwnership.data.recoveryOwnerToken || '',
          phone: lifecycle.phone,
          command: lifecycle.command,
          oldSlotId: lifecycle.old_slot_id,
          newSlotId: lifecycle.new_slot_id,
          calendarEventId: lifecycle.calendar_event_id,
          calendarId: lifecycle.calendar_id,
          calendarCorrelationId: lifecycle.calendar_correlation_id || lifecycle.operation_id,
          recoveryCaseId: lifecycle.recovery_case_id || recoveryCaseId,
          lifecycleState: lifecycle.lifecycle_state,
          ownershipState: this.OWNERSHIP_STATES.HELD_RECOVERY,
          lastCheckpoint: lifecycle.checkpoint,
          createdAt: lifecycle.created_at || Clock.now()
        },
        lifecycle,
        authorizationContext,
        recoveryDecision.type,
        'RECOVERY_CONTEXT_UNAVAILABLE',
        ctxResult.error
      );
    }
    var ctx = ctxResult.data;

    var recoveryCheckpoint = this.recordCheckpoint(
      ctx,
      this.LIFECYCLE_STATES.RECOVERY_REQUIRED,
      this.OWNERSHIP_STATES.HELD_RECOVERY,
      ctx.lastCheckpoint || this.CHECKPOINTS.OWNERSHIP_ACQUIRED,
      {
        recovery_state: this.LIFECYCLE_STATES.RECOVERY_REQUIRED,
        recovery_case_id: recoveryCaseId,
        details: this._details({
          trustedOperator: authorizationContext.operatorId,
          recoveryDecision: recoveryDecision.type
        })
      }
    );
    if (!recoveryCheckpoint.ok) {
      return this._recordRecoveryFailure(
        ctx,
        lifecycle,
        authorizationContext,
        recoveryDecision.type,
        'CHECKPOINT_PERSISTENCE_UNKNOWN',
        recoveryCheckpoint.error
      );
    }

    var initialEvidenceResult = this._collectRecoveryEvidence(lifecycle);
    var initialAudit = this._appendRecoveryAudit(
      ctx,
      authorizationContext,
      recoveryDecision.type,
      initialEvidenceResult.ok ? 'RECOVERY_DECISION_ACCEPTED' : 'RECOVERY_EVIDENCE_INCOMPLETE',
      'OWNERSHIP_RETAINED',
      this._details({
        preMutation: true,
        evidence: initialEvidenceResult.ok ? initialEvidenceResult.data : initialEvidenceResult.error
      })
    );
    if (!initialAudit.ok) {
      return this._recordRecoveryFailure(
        ctx,
        lifecycle,
        authorizationContext,
        recoveryDecision.type,
        'RECOVERY_AUDIT_PERSISTENCE_UNKNOWN',
        initialAudit.error
      );
    }

    if (recoveryDecision.type === this.RECOVERY_DECISIONS.RESOLVE_CHANGE) {
      return this._resolveRecoveryChange(ctx, lifecycle, authorizationContext, recoveryDecision);
    }

    return this._resolveRecoveryCancel(ctx, lifecycle, authorizationContext, recoveryDecision);
  },

  _resolveRecoveryChange: function(ctx, lifecycle, authorizationContext, recoveryDecision) {
    var replacementProof = this.verifyReplacementAppointment(ctx);
    if (!replacementProof.ok) {
      return this._recordRecoveryFailure(
        ctx,
        lifecycle,
        authorizationContext,
        recoveryDecision.type,
        'REPLACEMENT_APPOINTMENT_NOT_PROVEN',
        replacementProof.error
      );
    }

    var calendarResult = this._recoverOldCalendarAbsence(
      ctx,
      this.CHECKPOINTS.OLD_CALENDAR_DELETE_ATTEMPTED,
      this.CHECKPOINTS.OLD_CALENDAR_DELETE_CONFIRMED
    );
    if (!calendarResult.ok) {
      return this._recordRecoveryFailure(
        ctx,
        lifecycle,
        authorizationContext,
        recoveryDecision.type,
        'OLD_CALENDAR_ABSENCE_NOT_PROVEN',
        calendarResult.error
      );
    }

    var freeResult = this._recoverFreeOwnedSlot(
      ctx,
      this.CHECKPOINTS.OLD_SLOT_FREED
    );
    if (!freeResult.ok) {
      return this._recordRecoveryFailure(
        ctx,
        lifecycle,
        authorizationContext,
        recoveryDecision.type,
        'OLD_SLOT_RECONCILIATION_FAILED',
        freeResult.error
      );
    }

    var terminalProof = this.verifyTerminalChange(ctx);
    if (!terminalProof.ok) {
      return this._recordRecoveryFailure(
        ctx,
        lifecycle,
        authorizationContext,
        recoveryDecision.type,
        'TERMINAL_CHANGE_PROOF_FAILED',
        terminalProof.error
      );
    }

    var preReleaseAudit = this._appendRecoveryAudit(
      ctx,
      authorizationContext,
      recoveryDecision.type,
      'TERMINAL_CHANGE_PROVEN',
      'RELEASE_PENDING',
      this._details({ automaticReconciliation: false, terminalProof: true, preRelease: true })
    );
    if (!preReleaseAudit.ok) {
      return this._recordRecoveryFailure(
        ctx,
        lifecycle,
        authorizationContext,
        recoveryDecision.type,
        'RECOVERY_AUDIT_PERSISTENCE_UNKNOWN',
        preReleaseAudit.error
      );
    }

    var completion = this.completeTerminalChange(ctx);
    if (!completion.ok) {
      return this._recordRecoveryFailure(
        ctx,
        lifecycle,
        authorizationContext,
        recoveryDecision.type,
        'TERMINAL_CHANGE_COMPLETION_FAILED',
        completion.error
      );
    }

    var auditResult = this._appendRecoveryAudit(
      ctx,
      authorizationContext,
      recoveryDecision.type,
      'TERMINAL_CHANGE_PROVEN',
      completion.data.releasePending ? 'RELEASE_PENDING' : 'RELEASED',
      this._details({ automaticReconciliation: false, terminalProof: true, preRelease: false })
    );
    if (!auditResult.ok) {
      return Result.fail(
        'B6_RECOVERY_AUDIT_PERSISTENCE_UNKNOWN',
        'Terminal Change is proven but recovery audit write is ambiguous',
        auditResult.error
      );
    }

    return Result.ok({
      recoveryCaseId: ctx.recoveryCaseId,
      operationId: ctx.operationId,
      lifecycleState: this.LIFECYCLE_STATES.RESOLVED_CHANGE,
      released: completion.data.released === true,
      releasePending: completion.data.releasePending === true
    });
  },

  _resolveRecoveryCancel: function(ctx, lifecycle, authorizationContext, recoveryDecision) {
    var calendarResult = this._recoverOldCalendarAbsence(
      ctx,
      this.CHECKPOINTS.CALENDAR_DELETE_ATTEMPTED,
      this.CHECKPOINTS.CALENDAR_DELETE_CONFIRMED
    );
    if (!calendarResult.ok) {
      return this._recordRecoveryFailure(
        ctx,
        lifecycle,
        authorizationContext,
        recoveryDecision.type,
        'TARGET_CALENDAR_ABSENCE_NOT_PROVEN',
        calendarResult.error
      );
    }

    var freeResult = this._recoverFreeOwnedSlot(
      ctx,
      this.CHECKPOINTS.SLOT_FREED
    );
    if (!freeResult.ok) {
      return this._recordRecoveryFailure(
        ctx,
        lifecycle,
        authorizationContext,
        recoveryDecision.type,
        'TARGET_SLOT_RECONCILIATION_FAILED',
        freeResult.error
      );
    }

    var terminalProof = this.verifyTerminalCancel(ctx);
    if (!terminalProof.ok) {
      return this._recordRecoveryFailure(
        ctx,
        lifecycle,
        authorizationContext,
        recoveryDecision.type,
        'TERMINAL_CANCEL_PROOF_FAILED',
        terminalProof.error
      );
    }

    var preReleaseAudit = this._appendRecoveryAudit(
      ctx,
      authorizationContext,
      recoveryDecision.type,
      'TERMINAL_CANCEL_PROVEN',
      'RELEASE_PENDING',
      this._details({ automaticReconciliation: false, terminalProof: true, preRelease: true })
    );
    if (!preReleaseAudit.ok) {
      return this._recordRecoveryFailure(
        ctx,
        lifecycle,
        authorizationContext,
        recoveryDecision.type,
        'RECOVERY_AUDIT_PERSISTENCE_UNKNOWN',
        preReleaseAudit.error
      );
    }

    var completion = this.completeTerminalCancel(ctx);
    if (!completion.ok) {
      return this._recordRecoveryFailure(
        ctx,
        lifecycle,
        authorizationContext,
        recoveryDecision.type,
        'TERMINAL_CANCEL_COMPLETION_FAILED',
        completion.error
      );
    }

    var auditResult = this._appendRecoveryAudit(
      ctx,
      authorizationContext,
      recoveryDecision.type,
      'TERMINAL_CANCEL_PROVEN',
      completion.data.releasePending ? 'RELEASE_PENDING' : 'RELEASED',
      this._details({ automaticReconciliation: false, terminalProof: true, preRelease: false })
    );
    if (!auditResult.ok) {
      return Result.fail(
        'B6_RECOVERY_AUDIT_PERSISTENCE_UNKNOWN',
        'Terminal Cancel is proven but recovery audit write is ambiguous',
        auditResult.error
      );
    }

    return Result.ok({
      recoveryCaseId: ctx.recoveryCaseId,
      operationId: ctx.operationId,
      lifecycleState: this.LIFECYCLE_STATES.RESOLVED_CANCEL,
      released: completion.data.released === true,
      releasePending: completion.data.releasePending === true
    });
  },

  /**
   * Clean up a residual ownership claim only after a previously terminal
   * CHANGE/CANCEL is re-proven against live Availability and Calendar state.
   * This is not a takeover of an active operation.
   */
  _cleanupTerminalClaim: function(lifecycle, authorizationContext, recoveryDecision, recoveryOwnerToken) {
    var isChange = lifecycle.command === this.COMMANDS.CHANGE;
    var isCancel = lifecycle.command === this.COMMANDS.CANCEL;
    var validTerminalState = lifecycle.lifecycle_state === this.LIFECYCLE_STATES.RELEASED ||
      (isChange && lifecycle.lifecycle_state === this.LIFECYCLE_STATES.RESOLVED_CHANGE) ||
      (isCancel && lifecycle.lifecycle_state === this.LIFECYCLE_STATES.RESOLVED_CANCEL);
    if (!validTerminalState || (!isChange && !isCancel)) {
      return Result.fail(
        'B6_TERMINAL_CLAIM_CLEANUP_NOT_ELIGIBLE',
        'Residual claim cleanup requires a matching terminal CHANGE/CANCEL lifecycle',
        { lifecycleState: lifecycle.lifecycle_state, command: lifecycle.command }
      );
    }

    var existing = AppointmentRepository.getB6LifecycleOwnership(lifecycle.phone);
    if (!existing.ok) return existing;
    if (!existing.data ||
        existing.data.operation_id !== lifecycle.operation_id ||
        (existing.data.recoveryCaseId && existing.data.recoveryCaseId !== lifecycle.recovery_case_id)) {
      return Result.fail(
        'B6_TERMINAL_CLAIM_IDENTITY_MISMATCH',
        'Residual ownership claim does not match the terminal lifecycle operation'
      );
    }

    var recoveryOwnership = AppointmentRepository.beginB6RecoveryOwnership(
      lifecycle.phone,
      lifecycle.recovery_case_id || '',
      lifecycle.operation_id,
      authorizationContext.operatorId,
      recoveryOwnerToken
    );
    if (!recoveryOwnership.ok) return recoveryOwnership;

    var ctxResult = this._hydrateRecoveryContext(lifecycle, recoveryOwnership.data);
    if (!ctxResult.ok) {
      return Result.fail(
        'B6_TERMINAL_CLAIM_CONTEXT_UNAVAILABLE',
        'Terminal lifecycle evidence cannot be hydrated for claim cleanup',
        { error: ctxResult.error, recoveryOwnerToken: recoveryOwnership.data.recoveryOwnerToken || '' }
      );
    }
    var ctx = ctxResult.data;
    var proof = isChange ? this.verifyTerminalChange(ctx) : this.verifyTerminalCancel(ctx);
    if (!proof.ok) {
      return this._recordRecoveryFailure(
        ctx,
        lifecycle,
        authorizationContext,
        recoveryDecision.type,
        'TERMINAL_CLAIM_PROOF_FAILED',
        proof.error
      );
    }

    // The independent recovery decision record is a mandatory gate before
    // any terminal claim-state transition or claim deletion. If the audit
    // append is unavailable/ambiguous, retain the recovery fence.
    var preReleaseAudit = this._appendRecoveryAudit(
      ctx,
      authorizationContext,
      recoveryDecision.type,
      'TERMINAL_PROVEN',
      'RELEASE_PENDING_APPROVED',
      this._details({
        terminalClaimCleanup: true,
        terminalProof: true,
        priorTerminalState: lifecycle.lifecycle_state,
        preReleaseApproval: true
      })
    );
    if (!preReleaseAudit.ok) {
      return Result.fail(
        'B6_RECOVERY_AUDIT_PERSISTENCE_UNKNOWN',
        'Terminal claim cleanup audit is ambiguous; ownership claim remains fenced',
        { error: preReleaseAudit.error, recoveryOwnerToken: ctx.ownerToken }
      );
    }

    var pending = this.recordCheckpoint(
      ctx,
      this.LIFECYCLE_STATES.RELEASE_PENDING,
      this.OWNERSHIP_STATES.RELEASE_PENDING,
      this.CHECKPOINTS.RELEASE_PENDING,
      {
        recovery_case_id: lifecycle.recovery_case_id || '',
        details: this._details({
          recoveryDecision: recoveryDecision.type,
          trustedOperator: authorizationContext.operatorId,
          terminalClaimCleanup: true,
          terminalProof: true,
          priorTerminalState: lifecycle.lifecycle_state
        })
      }
    );
    if (!pending.ok) {
      return Result.fail(
        'B6_TERMINAL_CLAIM_CHECKPOINT_UNKNOWN',
        'Terminal proof exists but RELEASE_PENDING checkpoint is ambiguous',
        { error: pending.error, recoveryOwnerToken: ctx.ownerToken }
      );
    }

    var state = AppointmentRepository.setB6LifecycleOwnershipState(
      ctx.phone,
      ctx.ownerToken,
      this.OWNERSHIP_STATES.RELEASE_PENDING,
      { terminalState: lifecycle.lifecycle_state, recoveryCaseId: ctx.recoveryCaseId }
    );
    if (!state.ok) {
      return Result.fail(
        'B6_TERMINAL_CLAIM_STATE_UNKNOWN',
        'Terminal proof exists but the residual claim could not enter RELEASE_PENDING',
        { error: state.error, recoveryOwnerToken: ctx.ownerToken }
      );
    }

    var releasedClaim = AppointmentRepository.releaseB6LifecycleOwnership(ctx.phone, ctx.ownerToken);
    if (!releasedClaim.ok) {
      return Result.fail(
        'B6_TERMINAL_CLAIM_RELEASE_FAILED',
        'Terminal proof exists but the residual claim could not be released',
        { error: releasedClaim.error, recoveryOwnerToken: ctx.ownerToken }
      );
    }

    var released = this.recordCheckpoint(
      ctx,
      this.LIFECYCLE_STATES.RELEASED,
      this.OWNERSHIP_STATES.RELEASED,
      this.CHECKPOINTS.RELEASED,
      { recovery_case_id: ctx.recoveryCaseId }
    );
    if (!released.ok) {
      return Result.fail(
        'B6_TERMINAL_CLAIM_FINAL_CHECKPOINT_UNKNOWN',
        'The residual claim was released but final RELEASED evidence is ambiguous',
        { error: released.error }
      );
    }

    var audit = this._appendRecoveryAudit(
      ctx,
      authorizationContext,
      recoveryDecision.type,
      'TERMINAL_PROVEN',
      'RELEASED',
      this._details({ terminalClaimCleanup: true, terminalProof: true })
    );
    if (!audit.ok) {
      this._diagnostic('B6_TERMINAL_CLAIM_AUDIT_FAILED', ctx.phone, ctx.oldSlotId, audit.error);
    }

    return Result.ok({
      recoveryCaseId: ctx.recoveryCaseId,
      operationId: ctx.operationId,
      lifecycleState: this.LIFECYCLE_STATES.RELEASED,
      released: true,
      terminalClaimCleanup: true
    });
  },

  _closeReleasePending: function(lifecycle, authorizationContext, recoveryDecision, recoveryOwnerToken) {
    if (lifecycle.lifecycle_state !== this.LIFECYCLE_STATES.RELEASE_PENDING) {
      return Result.fail(
        'B6_RECOVERY_DECISION_INVALID',
        'CLOSE_RELEASE_PENDING requires latest lifecycle state RELEASE_PENDING'
      );
    }

    var existingOwnership = AppointmentRepository.getB6LifecycleOwnership(lifecycle.phone);
    if (!existingOwnership.ok) return existingOwnership;
    if (existingOwnership.data !== null &&
        (existingOwnership.data.operation_id !== lifecycle.operation_id ||
         (existingOwnership.data.recoveryCaseId &&
          existingOwnership.data.recoveryCaseId !== (lifecycle.recovery_case_id || recoveryDecision.recoveryCaseId || '')))) {
      return Result.fail(
        'B6_RELEASE_PENDING_CLAIM_MISMATCH',
        'RELEASE_PENDING closure cannot take over a claim from another operation or recovery case'
      );
    }

    // A matching residual claim is expected when release/delete or the
    // RELEASED journal append failed. beginB6RecoveryOwnership rotates the
    // owner token under the claim lock; the terminal proof below is repeated
    // before the claim can be released. No unrelated claim is superseded.
    var recoveryOwnership = AppointmentRepository.beginB6RecoveryOwnership(
      lifecycle.phone,
      lifecycle.recovery_case_id || recoveryDecision.recoveryCaseId || '',
      lifecycle.operation_id,
      authorizationContext.operatorId,
      recoveryOwnerToken
    );
    if (!recoveryOwnership.ok) return recoveryOwnership;
    var executionToken = recoveryOwnership.data.recoveryOwnerToken || '';

    var ctxResult = this._hydrateRecoveryContext(lifecycle, recoveryOwnership.data);
    if (!ctxResult.ok) {
      return Result.fail(
        'B6_RELEASE_PENDING_PROOF_FAILED',
        'Lifecycle recovery context is unavailable',
        { error: ctxResult.error, recoveryOwnerToken: executionToken }
      );
    }
    var ctx = ctxResult.data;

    var terminalProof;
    if (lifecycle.command === this.COMMANDS.CHANGE) {
      terminalProof = this.verifyTerminalChange(ctx);
    } else if (lifecycle.command === this.COMMANDS.CANCEL) {
      terminalProof = this.verifyTerminalCancel(ctx);
    } else {
      return Result.fail('B6_RELEASE_PENDING_PROOF_FAILED', 'Unknown lifecycle command cannot close RELEASE_PENDING');
    }
    if (!terminalProof.ok) {
      return Result.fail(
        'B6_RELEASE_PENDING_PROOF_FAILED',
        'Terminal proof is not valid; RELEASE_PENDING remains journal-fenced',
        { error: terminalProof.error, recoveryOwnerToken: ctx.ownerToken }
      );
    }

    // Closure approval/audit is durable before RELEASED becomes the latest
    // lifecycle state. If this write is ambiguous, RELEASE_PENDING remains the
    // latest journal fence and normal admission stays blocked.
    var closureAudit = B6RecoveryAuditRepository.append({
      recovery_case_id: lifecycle.recovery_case_id || '',
      operation_id: lifecycle.operation_id,
      operator_id: authorizationContext.operatorId,
      phone: lifecycle.phone,
      old_slot_id: lifecycle.old_slot_id,
      new_slot_id: lifecycle.new_slot_id,
      initial_state: this.LIFECYCLE_STATES.RELEASE_PENDING,
      evidence_summary: this._details({
        recoveryDecision: recoveryDecision.type,
        priorClaimPresent: existingOwnership.data !== null,
        claimMatchedToOperation: true,
        terminalProof: true,
        closureApproved: true
      }),
      decision: recoveryDecision.type,
      verification_result: 'TERMINAL_PROVEN',
      release_result: 'RELEASE_PENDING_CLOSURE_APPROVED'
    });
    if (!closureAudit.ok) {
      return Result.fail(
        'B6_RECOVERY_AUDIT_PERSISTENCE_UNKNOWN',
        'Recovery closure audit is ambiguous; RELEASE_PENDING remains journal-fenced',
        { error: closureAudit.error, recoveryOwnerToken: ctx.ownerToken }
      );
    }

    var releaseState = AppointmentRepository.setB6LifecycleOwnershipState(
      ctx.phone,
      ctx.ownerToken,
      this.OWNERSHIP_STATES.RELEASE_PENDING,
      { recoveryCaseId: ctx.recoveryCaseId }
    );
    if (!releaseState.ok) {
      return Result.fail(
        'B6_RELEASE_PENDING_CLAIM_STATE_UNKNOWN',
        'Recovery execution claim could not enter RELEASE_PENDING',
        { error: releaseState.error, recoveryOwnerToken: ctx.ownerToken }
      );
    }

    var releaseExecution = AppointmentRepository.releaseB6LifecycleOwnership(ctx.phone, ctx.ownerToken);
    if (!releaseExecution.ok) {
      return Result.fail(
        'B6_OWNERSHIP_RELEASE_FAILED',
        'Recovery execution claim release failed; RELEASE_PENDING remains fenced',
        { error: releaseExecution.error, recoveryOwnerToken: ctx.ownerToken }
      );
    }

    var released = this.recordCheckpoint(
      ctx,
      this.LIFECYCLE_STATES.RELEASED,
      this.OWNERSHIP_STATES.RELEASED,
      this.CHECKPOINTS.RELEASED,
      { recovery_case_id: lifecycle.recovery_case_id || '' }
    );
    if (!released.ok) {
      return Result.fail(
        'B6_CHECKPOINT_PERSISTENCE_UNKNOWN',
        'RELEASED checkpoint is ambiguous; RELEASE_PENDING remains journal-fenced',
        { error: released.error, recoveryOwnerToken: ctx.ownerToken }
      );
    }

    // This post-release audit is additive. The pre-release closure approval
    // above is the durable admission gate; a failure here must not rewrite an
    // already-proven RELEASED lifecycle state.
    var finalAudit = B6RecoveryAuditRepository.append({
      recovery_case_id: lifecycle.recovery_case_id || '',
      operation_id: lifecycle.operation_id,
      operator_id: authorizationContext.operatorId,
      phone: lifecycle.phone,
      old_slot_id: lifecycle.old_slot_id,
      new_slot_id: lifecycle.new_slot_id,
      initial_state: this.LIFECYCLE_STATES.RELEASE_PENDING,
      evidence_summary: this._details({
        recoveryDecision: recoveryDecision.type,
        claimAbsent: true,
        terminalProof: true,
        postRelease: true
      }),
      decision: recoveryDecision.type,
      verification_result: 'TERMINAL_PROVEN',
      release_result: 'RELEASED'
    });
    if (!finalAudit.ok) {
      this._diagnostic('B6_RELEASE_PENDING_FINAL_AUDIT_FAILED', lifecycle.phone, lifecycle.old_slot_id, finalAudit.error);
    }

    this._diagnostic('B6_RELEASE_PENDING_CLOSED', lifecycle.phone, lifecycle.old_slot_id, {
      recoveryCaseId: lifecycle.recovery_case_id || '',
      operationId: lifecycle.operation_id,
      operatorId: authorizationContext.operatorId
    });

    return Result.ok({
      recoveryCaseId: lifecycle.recovery_case_id || '',
      operationId: lifecycle.operation_id,
      lifecycleState: this.LIFECYCLE_STATES.RELEASED,
      released: true,
      recoveryOwnerToken: recoveryOwnership.data.recoveryOwnerToken || ''
    });
  },

  _recoverOldCalendarAbsence: function(ctx, attemptedCheckpoint, confirmedCheckpoint) {
    if (!ctx.oldCalendarEventId || !ctx.oldCalendarId) {
      return Result.fail('B6_OLD_CALENDAR_IDENTITY_UNAVAILABLE', 'Old Calendar identity is unavailable');
    }

    var inspection = CalendarRepository.inspectLifecycleAppointmentEvent(
      ctx.oldCalendarEventId,
      ctx.oldCalendarId,
      null
    );
    if (!inspection.ok) return inspection;

    if (inspection.data.status === 'MATCH') {
      var attempted = this.recordCheckpoint(
        ctx,
        this.LIFECYCLE_STATES.RECOVERY_REQUIRED,
        this.OWNERSHIP_STATES.HELD_RECOVERY,
        attemptedCheckpoint,
        {
          details: this._details({
            oldCalendarId: ctx.oldCalendarId,
            oldCalendarEventId: ctx.oldCalendarEventId
          })
        }
      );
      if (!attempted.ok) return attempted;

      var deleted = CalendarRepository.deleteLifecycleAppointmentEvent(
        ctx.oldCalendarEventId,
        ctx.oldCalendarId,
        null
      );
      if (!deleted.ok) return deleted;
      ctx.oldCalendarDeleteResult = deleted.data;

      var confirmed = this.recordCheckpoint(
        ctx,
        this.LIFECYCLE_STATES.RECOVERY_REQUIRED,
        this.OWNERSHIP_STATES.HELD_RECOVERY,
        confirmedCheckpoint,
        {
          details: this._details({
            oldCalendarId: ctx.oldCalendarId,
            oldCalendarEventId: ctx.oldCalendarEventId,
            deleteConfirmed: deleted.data.deleteConfirmed,
            absenceObserved: deleted.data.absenceObserved
          })
        }
      );
      if (!confirmed.ok) return confirmed;
      return Result.ok(deleted.data);
    }

    if (inspection.data.status === 'NOT_FOUND' && ctx.oldCalendarDeleteResult &&
      ctx.oldCalendarDeleteResult.deleteConfirmed && ctx.oldCalendarDeleteResult.absenceObserved &&
      inspection.data.contextResolved) {
      return Result.ok(ctx.oldCalendarDeleteResult);
    }

    return Result.fail(
      'B6_OLD_CALENDAR_ABSENCE_NOT_PROVEN',
      'Old Calendar event is not uniquely proven absent',
      inspection.data
    );
  },

  _recoverFreeOwnedSlot: function(ctx, checkpoint) {
    var currentResult = this._getSlotById(ctx.oldSlotId);
    if (!currentResult.ok) return currentResult;
    var current = currentResult.data;

    if (this._isFullFreeSlot(current)) return Result.ok(current);

    if (current.status !== Config.VOCABULARY.STATUS.CONFIRMED || current.phone !== ctx.phone) {
      return Result.fail(
        'B6_RECOVERY_SLOT_IDENTITY_NOT_PROVEN',
        'Recovery may free only the authoritative confirmed Slot owned by the phone',
        { status: current.status, phone: current.phone }
      );
    }

    var freeResult = AppointmentRepository.atomicUpdateB6OwnedSlot(
      ctx.oldSlotId, ctx.phone, ctx.operationId, ctx.ownerToken, function(freshSlot) {
      if (freshSlot.status !== Config.VOCABULARY.STATUS.CONFIRMED || freshSlot.phone !== ctx.phone) {
        return Result.fail('B6_RECOVERY_SLOT_IDENTITY_NOT_PROVEN', 'Fresh Slot no longer matches recovery target');
      }
      const transition = Validators.validateTransition(
        freshSlot.status,
        Config.VOCABULARY.COMMANDS.CANCEL_APPOINTMENT
      );
      if (!transition.ok) return transition;
      return Result.ok({
        status: Config.VOCABULARY.STATUS.FREE,
        patient_name: '',
        phone: '',
        calendar_event_id: '',
        reserved_until: '',
        reserved_until_unix: ''
      });
    });
    if (!freeResult.ok) return freeResult;

    var checkpointResult = this.recordCheckpoint(
      ctx,
      this.LIFECYCLE_STATES.RECOVERY_REQUIRED,
      this.OWNERSHIP_STATES.HELD_RECOVERY,
      checkpoint,
      {}
    );
    if (!checkpointResult.ok) return checkpointResult;

    return this._getSlotById(ctx.oldSlotId);
  },

  _hydrateRecoveryContext: function(lifecycle, ownership) {
    var historyResult = B6LifecycleRepository.findByOperationId(lifecycle.operation_id);
    if (!historyResult.ok) return historyResult;

    var history = historyResult.data || [];
    var oldCalendarId = '';
    var oldCalendarEventId = '';
    var oldCalendarDeleteResult = null;
    var lastCheckpoint = lifecycle.checkpoint || '';

    for (var i = 0; i < history.length; i++) {
      var item = history[i];
      var details = this._parseDetails(item.details);
      if (details.oldCalendarId) oldCalendarId = details.oldCalendarId;
      if (details.oldCalendarEventId) oldCalendarEventId = details.oldCalendarEventId;
      if (details.deleteConfirmed && details.absenceObserved) {
        oldCalendarDeleteResult = {
          status: 'ABSENCE_OBSERVED',
          deleteConfirmed: true,
          absenceObserved: true,
          calendarId: details.oldCalendarId || oldCalendarId,
          eventId: details.oldCalendarEventId || oldCalendarEventId
        };
      }
      if (item.checkpoint) lastCheckpoint = item.checkpoint;
    }

    var oldSlotResult = this._getSlotById(lifecycle.old_slot_id);
    var oldSlot = oldSlotResult.ok ? oldSlotResult.data : null;
    if (!oldCalendarEventId && oldSlot && oldSlot.calendar_event_id) {
      oldCalendarEventId = oldSlot.calendar_event_id;
    }

    return Result.ok({
      operationId: lifecycle.operation_id,
      ownerToken: ownership ? (ownership.recoveryOwnerToken || ownership.ownerToken) : '',
      phone: lifecycle.phone,
      command: lifecycle.command,
      oldSlot: oldSlot,
      oldSlotId: lifecycle.old_slot_id,
      newSlot: null,
      newSlotId: lifecycle.new_slot_id,
      calendarEventId: lifecycle.calendar_event_id,
      calendarId: lifecycle.calendar_id,
      calendarCorrelationId: lifecycle.calendar_correlation_id || lifecycle.operation_id,
      recoveryCaseId: lifecycle.recovery_case_id || '',
      lifecycleState: lifecycle.lifecycle_state,
      ownershipState: ownership ? ownership.ownershipState : lifecycle.ownership_state,
      lastCheckpoint: lastCheckpoint,
      createdAt: lifecycle.created_at || Clock.now(),
      oldCalendarId: oldCalendarId,
      oldCalendarEventId: oldCalendarEventId,
      oldCalendarDeleteResult: oldCalendarDeleteResult
    });
  },

  _recordRecoveryFailure: function(ctx, lifecycle, authorizationContext, decision, reason, details) {
    var activeCtx = ctx || {
      operationId: lifecycle.operation_id,
      ownerToken: '',
      phone: lifecycle.phone,
      command: lifecycle.command,
      oldSlotId: lifecycle.old_slot_id,
      newSlotId: lifecycle.new_slot_id,
      calendarEventId: lifecycle.calendar_event_id,
      calendarId: lifecycle.calendar_id,
      calendarCorrelationId: lifecycle.calendar_correlation_id || lifecycle.operation_id,
      recoveryCaseId: lifecycle.recovery_case_id || '',
      lifecycleState: lifecycle.lifecycle_state,
      ownershipState: this.OWNERSHIP_STATES.HELD_RECOVERY,
      lastCheckpoint: lifecycle.checkpoint,
      createdAt: lifecycle.created_at || Clock.now()
    };

    if (ctx) {
      this.recordCheckpoint(
        activeCtx,
        this.LIFECYCLE_STATES.RECOVERY_REQUIRED,
        this.OWNERSHIP_STATES.HELD_RECOVERY,
        activeCtx.lastCheckpoint || this.CHECKPOINTS.OWNERSHIP_ACQUIRED,
        {
          recovery_state: this.LIFECYCLE_STATES.RECOVERY_REQUIRED,
          recovery_case_id: activeCtx.recoveryCaseId,
          details: this._details({ reason: reason, details: details || null, recoveryDecision: decision })
        }
      );
    }

    var auditResult = this._appendRecoveryAudit(
      activeCtx,
      authorizationContext,
      decision,
      reason,
      'OWNERSHIP_RETAINED',
      this._details({ details: details || null, automaticReconciliation: false })
    );

    this._diagnostic('B6_RECOVERY_PROOF_FAILED', activeCtx.phone, activeCtx.oldSlotId, {
      reason: reason,
      operationId: activeCtx.operationId,
      recoveryCaseId: activeCtx.recoveryCaseId,
      operatorId: authorizationContext.operatorId,
      auditRecorded: auditResult.ok
    });

    return Result.fail(
      'B6_RECOVERY_PROOF_FAILED',
      'Recovery decision did not satisfy terminal proof; ownership remains retained',
      {
        reason: reason,
        details: details || null,
        auditRecorded: auditResult.ok,
        recoveryOwnerToken: activeCtx.ownerToken || ''
      }
    );
  },

  _appendRecoveryAudit: function(ctx, authorizationContext, decision, verificationResult, releaseResult, evidenceSummary) {
    return B6RecoveryAuditRepository.append({
      recovery_case_id: ctx.recoveryCaseId || '',
      operation_id: ctx.operationId,
      operator_id: authorizationContext.operatorId,
      phone: ctx.phone,
      old_slot_id: ctx.oldSlotId,
      new_slot_id: ctx.newSlotId,
      initial_state: ctx.lifecycleState,
      evidence_summary: evidenceSummary || '',
      decision: decision,
      verification_result: verificationResult,
      release_result: releaseResult
    });
  },

  _isAllowedRecoveryDecision: function(type) {
    return type === this.RECOVERY_DECISIONS.RESOLVE_CHANGE ||
      type === this.RECOVERY_DECISIONS.RESOLVE_CANCEL ||
      type === this.RECOVERY_DECISIONS.CLOSE_RELEASE_PENDING ||
      type === this.RECOVERY_DECISIONS.CLEANUP_TERMINAL_CLAIM;
  },

  _parseDetails: function(value) {
    if (!value || typeof value !== 'string') return {};
    try {
      var parsed = JSON.parse(value);
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch (e) {
      return {};
    }
  },

  _collectRecoveryEvidence: function(lifecycle) {
    var evidence = {
      knownEvent: null,
      correlation: null
    };

    if (lifecycle.calendar_event_id) {
      var known = CalendarRepository.inspectLifecycleAppointmentEvent(
        lifecycle.calendar_event_id,
        lifecycle.calendar_id || '',
        lifecycle.calendar_correlation_id || null
      );
      evidence.knownEvent = known.ok ? known.data : { lookupError: known.error };
    }

    if (lifecycle.calendar_correlation_id) {
      var candidateSlotId = lifecycle.new_slot_id || lifecycle.old_slot_id;
      var slotResult = this._getSlotById(candidateSlotId);
      if (!slotResult.ok) {
        evidence.correlation = { slotEvidenceError: slotResult.error };
      } else {
        var windowResult = this._calendarWindowForSlot(slotResult.data);
        if (!windowResult.ok) {
          evidence.correlation = { windowEvidenceError: windowResult.error };
        } else {
          var matches = CalendarRepository.findLifecycleEventsByOperationId(
            lifecycle.calendar_correlation_id,
            windowResult.data.start,
            windowResult.data.end,
            lifecycle.calendar_id || ''
          );
          if (!matches.ok) {
            evidence.correlation = { lookupError: matches.error };
          } else {
            var count = (matches.data.matches || []).length;
            evidence.correlation = {
              matchCount: count,
              result: count === 0 ? 'ZERO_MATCH_UNRESOLVED' :
                (count === 1 ? 'ONE_CANDIDATE_EVIDENCE' : 'MANY_MATCHES_UNRESOLVED'),
              matches: matches.data.matches || []
            };
          }
        }
      }
    }

    return Result.ok(evidence);
  },

  _ensureStores: function() {
    // The lifecycle journal is required for the operation evidence contract.
    // Recovery audit is historical/diagnostic and is written best-effort only
    // when a recovery case is actually recorded; it must not gate admission.
    return B6LifecycleRepository.ensureStore();
  },

  _isBlockingJournalRecord: function(record) {
    if (!record) return false;
    var lifecycleState = record.lifecycle_state;
    var ownershipState = record.ownership_state;
    return lifecycleState === this.LIFECYCLE_STATES.ACTIVE_PRE_EFFECT ||
      lifecycleState === this.LIFECYCLE_STATES.ACTIVE_POST_EFFECT ||
      lifecycleState === this.LIFECYCLE_STATES.UNRESOLVED ||
      lifecycleState === this.LIFECYCLE_STATES.RECOVERY_REQUIRED ||
      lifecycleState === this.LIFECYCLE_STATES.RELEASE_PENDING ||
      ownershipState === this.OWNERSHIP_STATES.HELD_ACTIVE ||
      ownershipState === this.OWNERSHIP_STATES.HELD_UNRESOLVED ||
      ownershipState === this.OWNERSHIP_STATES.HELD_RECOVERY ||
      ownershipState === this.OWNERSHIP_STATES.RELEASE_PENDING;
  },

  _buildRecord: function(ctx, lifecycleState, ownershipState, checkpoint, patch) {
    var patchData = patch || {};
    return {
      operation_id: ctx.operationId,
      phone: ctx.phone,
      command: ctx.command,
      old_slot_id: ctx.oldSlotId || '',
      new_slot_id: ctx.newSlotId || '',
      lifecycle_state: lifecycleState,
      ownership_state: ownershipState,
      checkpoint: checkpoint,
      calendar_event_id: patchData.calendar_event_id || ctx.calendarEventId || '',
      calendar_correlation_id: patchData.calendar_correlation_id || ctx.calendarCorrelationId || '',
      calendar_id: patchData.calendar_id || ctx.calendarId || '',
      recovery_state: patchData.recovery_state || '',
      recovery_case_id: patchData.recovery_case_id || ctx.recoveryCaseId || '',
      created_at: ctx.createdAt || Clock.now(),
      details: patchData.details || ''
    };
  },

  _applyPatch: function(ctx, patch) {
    if (!patch) return;
    if (patch.calendar_event_id) ctx.calendarEventId = patch.calendar_event_id;
    if (patch.calendar_id) ctx.calendarId = patch.calendar_id;
    if (patch.recovery_case_id) ctx.recoveryCaseId = patch.recovery_case_id;
  },

  _getSlotById: function(slotId) {
    var queryResult = SlotRepository.queryResult(function(slot) {
      return slot.slot_id === slotId;
    });
    if (!queryResult.ok) return queryResult;
    if (queryResult.data.length !== 1) {
      return Result.fail('B6_SLOT_IDENTITY_NOT_PROVEN', 'Expected exactly one Slot for ' + slotId);
    }
    return Result.ok(queryResult.data[0]);
  },

  _isFullFreeSlot: function(slot) {
    if (!slot || slot.status !== Config.VOCABULARY.STATUS.FREE) return false;
    return this._isBlank(slot.phone) &&
      this._isBlank(slot.patient_name) &&
      this._isBlank(slot.calendar_event_id) &&
      this._isBlank(slot.reserved_until) &&
      this._isBlank(slot.reserved_until_unix);
  },

  _isBlank: function(value) {
    return value === '' || value === null || value === undefined;
  },

  _calendarWindowForSlot: function(slot) {
    var startMs = LegacySlotTimeParser.toComparableTime(slot && slot.sort_key);
    if (startMs === null) {
      return Result.fail('B6_CALENDAR_WINDOW_UNAVAILABLE', 'Slot sort_key cannot establish Calendar lookup window');
    }

    var start = DateUtils.fromTimestamp(startMs);
    start.setHours(0, 0, 0, 0);
    var end = DateUtils.addMinutes(start, 24 * 60);
    return Result.ok({ start: start, end: end });
  },

  _details: function(value) {
    try {
      return JSON.stringify(value || {});
    } catch (e) {
      return '{"serialization":"failed"}';
    }
  },

  _diagnostic: function(command, phone, slotId, details) {
    LogRepository.write({
      action: command,
      phone: phone,
      slotId: slotId || '',
      details: details || null
    });
  }
};