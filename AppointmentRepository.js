/**
 * AppointmentRepository
 *
 * Compatibility boundary for confirmed appointments. B4 legacy change claims
 * remain readable/releasable for production-gated migration only. B6 lifecycle
 * ownership is a separate PropertiesService fence owned by this repository.
 */
const AppointmentRepository = {

  findBySlotId(slotId) {
    return SlotRepository.findById(slotId);
  },

  findActiveByPhone(phone) {
    return SlotRepository.findByPhoneAndStatus(phone, Config.VOCABULARY.STATUS.CONFIRMED);
  },

  /**
   * Authoritative definition of an active confirmed appointment.
   * Clinic-local today and future dates are active. Historical rows remain
   * stored in Availability but do not participate in patient lifecycle counts.
   * Missing/unparseable dates remain active evidence (fail-safe).
   */
  getActiveAppointmentsByPhone(phone) {
    if (!phone || typeof phone !== 'string') {
      return Result.fail('ACTIVE_APPOINTMENT_PHONE_INVALID',
        'A normalized patient phone is required');
    }

    let today;
    try {
      today = DateUtils.formatClinicDate(Clock.now());
      if (!today) throw new Error('Clinic-local date is unavailable');
    } catch (e) {
      return Result.fail('ACTIVE_APPOINTMENT_CLOCK_FAILED',
        'Unable to resolve clinic-local date', e.message || e.stack);
    }

    const query = SlotRepository.queryResult(function(slot) {
      return slot.phone === phone &&
        (slot.status === Config.VOCABULARY.STATUS.RESERVED ||
         slot.status === Config.VOCABULARY.STATUS.CONFIRMED);
    });
    if (!query || !query.ok) return query || Result.fail(
      'ACTIVE_APPOINTMENT_READ_FAILED', 'Unable to read patient appointments');

    // RESERVED rows retain their existing semantics. Only CONFIRMED rows are
    // date-scoped; missing/unparseable dates remain active evidence (fail-safe).
    const active = (query.data || []).filter(function(slot) {
      if (slot.status === Config.VOCABULARY.STATUS.RESERVED) return true;
      const date = DateUtils.normalizeDate(slot && slot.date);
      return !date || date >= today;
    });
    return Result.ok(active);
  },

  getActiveConfirmedAppointments(phone) {
    const active = this.getActiveAppointmentsByPhone(phone);
    if (!active.ok) return active;
    return Result.ok((active.data || []).filter(function(slot) {
      return slot.status === Config.VOCABULARY.STATUS.CONFIRMED;
    }));
  },

  attachCalendarEvent(slotId, calendarEventId) {
    return SlotRepository.atomicUpdate(slotId, function() {
      return Result.ok({ calendar_event_id: calendarEventId });
    });
  },

  /**
   * B4 legacy claim. Retained for safe production inventory/migration only.
   * B6 normal lifecycle execution must not depend on this claim.
   */
  acquireChangeClaim(phone, oldSlotId) {
    const key = this._changeClaimKey(phone);

    return Lock.runExclusive('change-claim:' + phone, function() {
      let properties;
      let existing;

      try {
        properties = PropertiesService.getScriptProperties();
        existing = properties.getProperty(key);
      } catch (e) {
        return Result.fail(
          'CLAIM_ACQUIRE_FAILED',
          'Failed to read change ownership claim',
          e.message
        );
      }

      if (existing !== null && existing !== undefined) {
        return Result.fail(
          'CHANGE_ALREADY_IN_PROGRESS',
          'A change operation is already in progress for this appointment',
          { phone: phone, oldSlotId: oldSlotId }
        );
      }

      const activeResult = AppointmentRepository.getActiveConfirmedAppointments(phone);
      if (!activeResult.ok) {
        return Result.fail(
          'CLAIM_ACQUIRE_FAILED',
          'Failed to verify active appointment identity',
          activeResult.error
        );
      }

      const activeAppointments = activeResult.data;
      if (activeAppointments.length !== 1) {
        return Result.fail(
          'ACTIVE_APPOINTMENT_AMBIGUOUS',
          'Change requires exactly one active confirmed appointment',
          { phone: phone, activeCount: activeAppointments.length }
        );
      }
      if (activeAppointments[0].slot_id !== oldSlotId) {
        return Result.fail(
          'ACTIVE_APPOINTMENT_CHANGED',
          'Active confirmed appointment changed before claim acquisition',
          {
            phone: phone,
            expectedSlotId: oldSlotId,
            actualSlotId: activeAppointments[0].slot_id
          }
        );
      }

      const ownerToken = 'CHG_' + ULID.generate();
      const claim = {
        ownerToken: ownerToken,
        phone: phone,
        oldSlotId: oldSlotId,
        acquiredAtMs: Clock.now().getTime()
      };

      try {
        properties.setProperty(key, JSON.stringify(claim));
      } catch (e) {
        return Result.fail(
          'CLAIM_ACQUIRE_FAILED',
          'Failed to persist change ownership claim',
          e.message
        );
      }

      return Result.ok({
        status: 'CLAIM_ACQUIRED',
        ownerToken: ownerToken,
        phone: phone,
        oldSlotId: oldSlotId
      });
    });
  },

  releaseChangeClaim(phone, ownerToken) {
    const key = this._changeClaimKey(phone);

    return Lock.runExclusive('change-claim:' + phone, function() {
      let properties;
      let raw;

      try {
        properties = PropertiesService.getScriptProperties();
        raw = properties.getProperty(key);
      } catch (e) {
        return Result.fail(
          'CLAIM_RELEASE_FAILED',
          'Failed to read change ownership claim during release',
          e.message
        );
      }

      if (raw === null || raw === undefined) {
        return Result.fail(
          'CLAIM_RELEASE_FAILED',
          'Change ownership claim does not exist',
          { phone: phone }
        );
      }

      let claim;
      try {
        claim = JSON.parse(raw);
      } catch (e) {
        return Result.fail(
          'CLAIM_RELEASE_FAILED',
          'Change ownership claim is malformed',
          e.message
        );
      }

      if (!claim || claim.ownerToken !== ownerToken) {
        return Result.fail(
          'CLAIM_OWNER_MISMATCH',
          'Change ownership claim belongs to another operation',
          { phone: phone }
        );
      }

      try {
        properties.deleteProperty(key);
      } catch (e) {
        return Result.fail(
          'CLAIM_RELEASE_FAILED',
          'Failed to delete change ownership claim',
          e.message
        );
      }

      return Result.ok({
        status: 'CLAIM_RELEASED',
        phone: phone,
        oldSlotId: claim.oldSlotId
      });
    });
  },

  /**
   * B6 acquisition. A single durable ownership record fences both CHANGE and
   * CANCEL for one normalized phone. The ScriptLock is held only for claim
   * admission/persistence; no Calendar or Slot lifecycle work occurs here.
   */
  acquireB6LifecycleOwnership(phone, command) {
    const key = this._b6LifecycleClaimKey(phone);
    const legacyKey = this._changeClaimKey(phone);

    return Lock.runExclusive('b6-lifecycle-claim:' + phone, function() {
      let properties;
      let existing;
      let legacy;

      try {
        properties = PropertiesService.getScriptProperties();
        existing = properties.getProperty(key);
        legacy = properties.getProperty(legacyKey);
      } catch (e) {
        return Result.fail('B6_OWNERSHIP_ACQUIRE_FAILED', e.message, e.stack);
      }

      if (existing !== null && existing !== undefined) {
        return Result.fail(
          'B6_LIFECYCLE_ALREADY_OWNED',
          'Confirmed appointment lifecycle ownership already exists',
          { phone: phone }
        );
      }

      const activeResult = SlotRepository.queryResult(function(slot) {
        return slot.phone === phone &&
          slot.status === Config.VOCABULARY.STATUS.CONFIRMED;
      });
      if (!activeResult.ok) {
        return Result.fail(
          'B6_OWNERSHIP_ACQUIRE_FAILED',
          'Failed to read authoritative active appointment state',
          activeResult.error
        );
      }

      const activeAppointments = activeResult.data;

      // B6 distinguishes zero from ambiguity. A patient with no confirmed
      // appointment creates neither ownership nor recovery state.
      if (activeAppointments.length === 0) {
        return Result.ok({
          status: 'REJECTED_NO_EFFECT',
          phone: phone,
          command: command,
          activeCount: 0,
          appointment: null
        });
      }

      if (legacy !== null && legacy !== undefined) {
        return Result.fail(
          'B6_LEGACY_CLAIM_BLOCKED',
          'Legacy B4 change claim blocks B6 lifecycle admission',
          { phone: phone }
        );
      }

      const operationId = 'B6_' + ULID.generate();
      const ownerToken = 'B6OWN_' + ULID.generate();
      // Allocate a stable inspection identity in the same durable claim write.
      // If execution stops before the first journal append, the claim-only
      // orphan remains discoverable and inspectable without permitting takeover.
      const recoveryCaseId = 'RCV_' + ULID.generate();
      const ownershipState = activeAppointments.length === 1
        ? 'HELD_ACTIVE'
        : 'HELD_UNRESOLVED';
      const claim = {
        operation_id: operationId,
        phone: phone,
        ownerToken: ownerToken,
        recoveryCaseId: recoveryCaseId,
        ownershipState: ownershipState,
        acquiredAt: Clock.now().getTime(),
        command: command,
        oldSlotId: activeAppointments.length === 1
          ? activeAppointments[0].slot_id
          : ''
      };

      try {
        properties.setProperty(key, JSON.stringify(claim));
      } catch (e) {
        return Result.fail('B6_OWNERSHIP_ACQUIRE_FAILED', e.message, e.stack);
      }

      if (activeAppointments.length > 1) {
        return Result.ok({
          status: 'RECOVERY_REQUIRED',
          operationId: operationId,
          ownerToken: ownerToken,
          recoveryCaseId: recoveryCaseId,
          phone: phone,
          command: command,
          ownershipState: ownershipState,
          activeCount: activeAppointments.length,
          appointment: null
        });
      }

      return Result.ok({
        status: 'OWNERSHIP_ACQUIRED',
        operationId: operationId,
        ownerToken: ownerToken,
        recoveryCaseId: recoveryCaseId,
        phone: phone,
        command: command,
        ownershipState: ownershipState,
        appointment: activeAppointments[0]
      });
    });
  },

  /**
   * Execute one B6-owned Availability mutation under the same ScriptLock used
   * for claim changes. Current claim validation and SlotRepository's fresh-read
   * / checked-write sequence therefore form one atomic fencing boundary.
   *
   * Keep this callback to one short Sheets mutation. Do not call Calendar,
   * messaging, or another lock-taking repository from inside it.
   */
  atomicUpdateB6OwnedSlot(slotId, phone, operationId, ownerToken, decisionFn) {
    if (!phone || !operationId || !ownerToken || typeof decisionFn !== 'function') {
      return Result.fail('B6_OWNERSHIP_FENCE_ARGUMENTS_INVALID',
        'Phone, operation ID, owner token, and slot decision callback are required');
    }

    return Lock.runExclusive('b6-lifecycle-mutation:' + phone, function() {
      const ownershipResult = AppointmentRepository.getB6LifecycleOwnershipWithinScriptLock(phone);
      if (!ownershipResult.ok) return ownershipResult;

      const claim = ownershipResult.data;
      if (!claim ||
          claim.phone !== phone ||
          claim.operation_id !== operationId ||
          !AppointmentRepository._matchesB6OwnershipToken(claim, ownerToken)) {
        return Result.fail('B6_OWNERSHIP_FENCE_REJECTED',
          'B6 lifecycle mutation was rejected because the current owner does not match',
          { phone: phone, operationId: operationId });
      }

      if (claim.ownershipState !== 'HELD_ACTIVE' &&
          claim.ownershipState !== 'HELD_RECOVERY') {
        return Result.fail('B6_OWNERSHIP_FENCE_STATE_REJECTED',
          'B6 lifecycle mutation requires active or recovery ownership',
          { ownershipState: claim.ownershipState || '' });
      }

      return SlotRepository.atomicUpdateWithinScriptLock(slotId, decisionFn);
    });
  },

  /**
   * Read-only inventory of B6 ownership claims for reconciliation.
   * The caller receives only operational identifiers/state; owner tokens and
   * raw PropertiesService values are never exposed.
   */
  listB6LifecycleOwnershipClaims() {
    return Lock.runExclusive('b6-lifecycle-claims-inventory', function() {
      try {
        const all = PropertiesService.getScriptProperties().getProperties();
        const prefix = 'b6_lifecycle_claim:';
        const claims = [];
        Object.keys(all || {}).forEach(function(key) {
          if (key.indexOf(prefix) !== 0) return;
          const phone = key.slice(prefix.length);
          try {
            const claim = JSON.parse(all[key]);
            if (!claim || typeof claim !== 'object') throw new Error('CLAIM_NOT_OBJECT');
            claims.push({
              phone: phone,
              operation_id: claim.operation_id || '',
              command: claim.command || '',
              oldSlotId: claim.oldSlotId || '',
              ownershipState: claim.ownershipState || '',
              recoveryCaseId: claim.recoveryCaseId || '',
              malformed: false
            });
          } catch (parseError) {
            claims.push({
              phone: phone,
              operation_id: '',
              ownershipState: 'MALFORMED',
              recoveryCaseId: '',
              malformed: true
            });
          }
        });
        return Result.ok(claims);
      } catch (e) {
        return Result.fail('B6_OWNERSHIP_INVENTORY_READ_FAILED', e.message, e.stack);
      }
    });
  },

  getB6LifecycleOwnership(phone) {
    const key = this._b6LifecycleClaimKey(phone);

    return Lock.runExclusive('b6-lifecycle-claim:' + phone, function() {
      try {
        const raw = PropertiesService.getScriptProperties().getProperty(key);
        if (raw === null || raw === undefined) return Result.ok(null);
        try {
          return Result.ok(JSON.parse(raw));
        } catch (parseError) {
          return Result.fail('B6_OWNERSHIP_MALFORMED', parseError.message, parseError.stack);
        }
      } catch (e) {
        return Result.fail('B6_OWNERSHIP_READ_FAILED', e.message, e.stack);
      }
    });
  },

  /** ADR-017: read B6 ownership when the caller already holds ScriptLock. */
  getB6LifecycleOwnershipWithinScriptLock(phone) {
    const key = this._b6LifecycleClaimKey(phone);
    try {
      const raw = PropertiesService.getScriptProperties().getProperty(key);
      if (raw === null || raw === undefined) return Result.ok(null);
      try {
        return Result.ok(JSON.parse(raw));
      } catch (parseError) {
        return Result.fail('B6_OWNERSHIP_MALFORMED', parseError.message, parseError.stack);
      }
    } catch (e) {
      return Result.fail('B6_OWNERSHIP_READ_FAILED', e.message, e.stack);
    }
  },

  /** ADR-017: protect a legacy B4 change claim without re-entering ScriptLock. */
  getChangeClaimWithinScriptLock(phone) {
    const key = this._changeClaimKey(phone);
    try {
      const raw = PropertiesService.getScriptProperties().getProperty(key);
      if (raw === null || raw === undefined) return Result.ok(null);
      try {
        return Result.ok(JSON.parse(raw));
      } catch (parseError) {
        return Result.fail('CHANGE_CLAIM_MALFORMED', parseError.message, parseError.stack);
      }
    } catch (e) {
      return Result.fail('CHANGE_CLAIM_READ_FAILED', e.message, e.stack);
    }
  },

  setB6LifecycleOwnershipState(phone, ownerToken, ownershipState, metadata) {
    const key = this._b6LifecycleClaimKey(phone);

    return Lock.runExclusive('b6-lifecycle-claim:' + phone, function() {
      let properties;
      let raw;
      let claim;

      try {
        properties = PropertiesService.getScriptProperties();
        raw = properties.getProperty(key);
      } catch (e) {
        return Result.fail('B6_OWNERSHIP_STATE_PERSISTENCE_UNKNOWN', e.message, e.stack);
      }

      if (raw === null || raw === undefined) {
        return Result.fail('B6_OWNERSHIP_NOT_FOUND', 'B6 lifecycle ownership does not exist');
      }

      try {
        claim = JSON.parse(raw);
      } catch (e) {
        return Result.fail('B6_OWNERSHIP_MALFORMED', e.message, e.stack);
      }

      if (!claim || !AppointmentRepository._matchesB6OwnershipToken(claim, ownerToken)) {
        return Result.fail('B6_OWNERSHIP_TOKEN_MISMATCH', 'B6 lifecycle ownership belongs to another operation');
      }

      claim.ownershipState = ownershipState;
      claim.updatedAt = Clock.now().getTime();
      if (metadata) {
        Object.keys(metadata).forEach(function(keyName) {
          claim[keyName] = metadata[keyName];
        });
      }

      try {
        properties.setProperty(key, JSON.stringify(claim));
      } catch (e) {
        return Result.fail('B6_OWNERSHIP_STATE_PERSISTENCE_UNKNOWN', e.message, e.stack);
      }

      return Result.ok(claim);
    });
  },

  beginB6RecoveryOwnership(phone, recoveryCaseId, operationId, operatorId, recoveryOwnerToken) {
    const key = this._b6LifecycleClaimKey(phone);

    return Lock.runExclusive('b6-lifecycle-claim:' + phone, function() {
      let properties;
      let raw;
      let claim;

      try {
        properties = PropertiesService.getScriptProperties();
        raw = properties.getProperty(key);
      } catch (e) {
        return Result.fail('B6_RECOVERY_OWNERSHIP_READ_FAILED', e.message, e.stack);
      }

      if (raw === null || raw === undefined) {
        const newRecoveryOwnerToken = 'B6REC_' + ULID.generate();
        claim = {
          operation_id: operationId || '',
          phone: phone,
          ownerToken: newRecoveryOwnerToken,
          ownershipState: 'HELD_RECOVERY',
          acquiredAt: Clock.now().getTime(),
          recoveryCaseId: recoveryCaseId,
          recoveryOperatorId: operatorId,
          recoveryOwnerToken: newRecoveryOwnerToken
        };
        try {
          properties.setProperty(key, JSON.stringify(claim));
        } catch (e) {
          return Result.fail('B6_RECOVERY_OWNERSHIP_PERSISTENCE_UNKNOWN', e.message, e.stack);
        }
        return Result.ok(claim);
      }

      try {
        claim = JSON.parse(raw);
      } catch (e) {
        return Result.fail('B6_OWNERSHIP_MALFORMED', e.message, e.stack);
      }

      if (!claim || claim.operation_id !== operationId) {
        return Result.fail(
          'B6_RECOVERY_OPERATION_MISMATCH',
          'Recovery cannot acquire a claim owned by a different lifecycle operation',
          { expectedOperationId: operationId, actualOperationId: claim && claim.operation_id || '' }
        );
      }

      if (claim.recoveryCaseId && claim.recoveryCaseId !== recoveryCaseId) {
        return Result.fail(
          'B6_RECOVERY_CASE_MISMATCH',
          'Recovery cannot acquire a claim associated with another recovery case',
          { expectedRecoveryCaseId: recoveryCaseId, actualRecoveryCaseId: claim.recoveryCaseId || '' }
        );
      }

      if (claim.ownershipState === 'HELD_RECOVERY') {
        if (claim.recoveryCaseId !== recoveryCaseId ||
          claim.recoveryOperatorId !== operatorId ||
          !claim.recoveryOwnerToken ||
          !recoveryOwnerToken ||
          claim.recoveryOwnerToken !== recoveryOwnerToken) {
          return Result.fail(
            'B6_RECOVERY_ALREADY_OWNED',
            'Recovery lifecycle is already owned by an active recovery execution',
            { phone: phone, recoveryCaseId: claim.recoveryCaseId || '' }
          );
        }

        // Same recovery case, trusted operator, and execution token continue
        // with the existing execution fence; no new ownership is created.
        return Result.ok(claim);
      }

      if ((claim.recoveryCaseId && claim.recoveryCaseId !== recoveryCaseId) ||
        (claim.recoveryOperatorId && claim.recoveryOperatorId !== operatorId)) {
        return Result.fail(
          'B6_RECOVERY_ALREADY_OWNED',
          'Recovery lifecycle belongs to another recovery case or operator',
          { phone: phone, recoveryCaseId: claim.recoveryCaseId || '' }
        );
      }

      const newRecoveryOwnerToken = 'B6REC_' + ULID.generate();
      claim.ownershipState = 'HELD_RECOVERY';
      claim.recoveryCaseId = recoveryCaseId;
      claim.recoveryOperatorId = operatorId;
      claim.recoveryOwnerToken = newRecoveryOwnerToken;
      claim.updatedAt = Clock.now().getTime();

      try {
        properties.setProperty(key, JSON.stringify(claim));
      } catch (e) {
        return Result.fail('B6_RECOVERY_OWNERSHIP_PERSISTENCE_UNKNOWN', e.message, e.stack);
      }

      return Result.ok(claim);
    });
  },

  releaseB6LifecycleOwnership(phone, ownerToken) {
    const key = this._b6LifecycleClaimKey(phone);

    return Lock.runExclusive('b6-lifecycle-claim:' + phone, function() {
      let properties;
      let raw;
      let claim;

      try {
        properties = PropertiesService.getScriptProperties();
        raw = properties.getProperty(key);
      } catch (e) {
        return Result.fail('B6_OWNERSHIP_RELEASE_FAILED', e.message, e.stack);
      }

      if (raw === null || raw === undefined) {
        return Result.fail('B6_OWNERSHIP_RELEASE_FAILED', 'B6 lifecycle ownership does not exist');
      }

      try {
        claim = JSON.parse(raw);
      } catch (e) {
        return Result.fail('B6_OWNERSHIP_MALFORMED', e.message, e.stack);
      }

      if (!claim || !AppointmentRepository._matchesB6OwnershipToken(claim, ownerToken)) {
        return Result.fail('B6_OWNERSHIP_TOKEN_MISMATCH', 'B6 lifecycle ownership belongs to another operation');
      }

      if (claim.ownershipState !== 'RELEASE_PENDING') {
        return Result.fail(
          'B6_RELEASE_NOT_AUTHORIZED',
          'B6 ownership may be released only from RELEASE_PENDING',
          { ownershipState: claim.ownershipState }
        );
      }

      try {
        properties.deleteProperty(key);
      } catch (e) {
        return Result.fail('B6_OWNERSHIP_RELEASE_FAILED', e.message, e.stack);
      }

      return Result.ok({
        status: 'RELEASED',
        operationId: claim.operation_id,
        phone: phone
      });
    });
  },

  _matchesB6OwnershipToken(claim, token) {
    if (!claim || !token) return false;
    if (claim.recoveryOwnerToken) return claim.recoveryOwnerToken === token;
    return claim.ownerToken === token;
  },

  _changeClaimKey(phone) {
    return 'change_claim:' + phone;
  },

  _b6LifecycleClaimKey(phone) {
    return 'b6_lifecycle_claim:' + phone;
  }
};
