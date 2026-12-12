/**
 * AttendanceService — M0 (PHASE 1.1 — MANAGEMENT INTELLIGENCE)
 *
 * The trusted application boundary for human attendance capture.
 *
 *   Google Calendar Event (via Calendar Add-on)
 *     → trusted operator context + calendar event identity
 *       → AttendanceService.markCompleted(context) / markNoShow(context)
 *         → StateMachine transition (CAS-004 — the only source of slot transitions)
 *           → SlotRepository.atomicUpdate (ScriptLock + fresh re-read)
 *             → Availability status COMPLETED | NO_SHOW
 *
 * M0 contract:
 *   - Exactly two explicit decisions: MARK_COMPLETED, MARK_NO_SHOW.
 *     Free-form status strings are rejected before any side effect.
 *   - The only permitted slot transitions are the ones already defined in
 *     StateMachine: CONFIRMED → COMPLETED (CompleteAppointment) and
 *     CONFIRMED → NO_SHOW (MarkNoShow). This service never assigns a slot
 *     status directly; every decision goes through Validators.validateTransition
 *     (→ StateMachine) inside SlotRepository.atomicUpdate.
 *   - Operator trust boundary (M0 remediation): the context envelope
 *     carries TWO separate inputs —
 *       operator:   { operatorId }  — the Google user identity
 *                     (resolved server-side by the add-on from Session)
 *       deployment: { trustedOperatorEmail } — the deployment trust
 *                     policy (Script Property ATTENDANCE_OPERATOR_EMAIL,
 *                     set by the owner at deploy time)
 *     The identity alone is NOT authorization. This service derives the
 *     authority: the operator is authorized (and derives
 *     authorityType 'DOCTOR') if and only if the deployment policy is
 *     configured and the identity matches it exactly. This is the
 *     "trusted single-doctor deployment" boundary (documented M0
 *     decision). No authentication system is built; multi-operator
 *     support is a future Doctor Dashboard milestone. Calendar access
 *     alone is NOT business authorization; anonymous operations and
 *     untrusted identities are rejected before any storage read.
 *   - Event correlation accepts the Calendar Add-on's API event.id only as
 *     an external identity. The existing Availability.calendar_event_id
 *     remains the canonical iCalUID identity used by HAMZAWE's Calendar
 *     creation path. The Calendar boundary resolves (calendarId, eventId)
 *     through the Advanced Calendar API to obtain iCalUID before any slot
 *     correlation. Patient name, event title, and time are never identity
 *     fallbacks.
 *   - Idempotency: if the slot is already in the decision's target state,
 *     the operation is a deterministic no-op — Result.ok with
 *     { applied: false, alreadyApplied: true }, no cell write, no second
 *     attendance record. The audit trail marks it ALREADY_APPLIED.
 *   - Concurrency: the state decision executes inside
 *     SlotRepository.atomicUpdate (Lock.runExclusive → fresh re-read →
 *     transition check → single write). Two conflicting decisions for the
 *     same appointment can never both succeed; the loser re-reads the fresh
 *     terminal state and fails with INVALID_TRANSITION, or is rejected with
 *     LOCK_TIMEOUT while the winner holds the lock. Last-writer-wins is
 *     impossible on this path.
 *   - Audit: every decision that reaches the locked slot is recorded in the
 *     append-only ATTENDANCE_AUDIT store (operatorId, eventId, calendarId,
 *     slotId, decision, from/to status, outcome, timestamp).
 *     AttendanceAuditRepository is evidence, NOT the Availability source of
 *     truth, and it is append-only (no reads or deletes here).
 *   - Failure semantics: every failure is an explicit Result.fail with a
 *     stable code. A persistence or lock failure can never produce a false
 *     COMPLETED / NO_SHOW, and exceptions are never swallowed into success.
 *
 * Activation boundary (for M1 reporting): the timestamp of the first
 * APPLIED audit row is the official ATTENDANCE_ACTIVATION_AT. Before it,
 * there are no official attendance metrics; after it, APPLIED rows are the
 * official attendance data. No permanent setting is introduced by M0.
 *
 * QM-1 / P4 (additive — Queue Management interface):
 *   Queue operator (signed session token, never a client-supplied identity)
 *     → AttendanceService.markCompletedBySlot(context) / markNoShowBySlot(context)
 *       → trust policy (enabled queue:<id> operators) + slot context (slotId, bk)
 *         → fresh-row booking identity + B6 ownership checks under the SAME
 *           ScriptLock as the attendance decision
 *           → the SAME shared pipeline as above (_commitAndAudit):
 *             atomicUpdate → StateMachine → single write → audit
 *             (+ a post-write verification read before the success audit row)
 *   The Calendar path above is unchanged and the Queue path never talks to
 *   Calendar. bk (QueueBookingToken) proves the operator is still looking at
 *   the booking they saw: slot_id is reused after a cancellation.
 *   See _applyAttendanceBySlot for the ordered, fail-closed steps.
 */
const AttendanceService = {

  DECISIONS: {
    MARK_COMPLETED: 'MARK_COMPLETED',
    MARK_NO_SHOW: 'MARK_NO_SHOW'
  },

  OPERATOR_AUTHORITY: 'DOCTOR',

  // QM-1 / P4: operators of the Queue Management interface. Their identity
  // comes ONLY from a signed session token (never from the client); the shape
  // mirrors QueueOperatorRepository.OPERATOR_ID_PATTERN with the 'queue:' prefix.
  QUEUE_OPERATOR_AUTHORITY: 'QUEUE_OPERATOR',
  QUEUE_OPERATOR_ID_PATTERN: /^queue:[a-z0-9_-]{2,20}$/,

  _decisionCommand: function(decision) {
    if (decision === AttendanceService.DECISIONS.MARK_COMPLETED) {
      return Config.VOCABULARY.COMMANDS.COMPLETE_APPOINTMENT;
    }
    if (decision === AttendanceService.DECISIONS.MARK_NO_SHOW) {
      return Config.VOCABULARY.COMMANDS.MARK_NO_SHOW;
    }
    return null;
  },

  _decisionTarget: function(decision) {
    if (decision === AttendanceService.DECISIONS.MARK_COMPLETED) {
      return Config.VOCABULARY.STATUS.COMPLETED;
    }
    if (decision === AttendanceService.DECISIONS.MARK_NO_SHOW) {
      return Config.VOCABULARY.STATUS.NO_SHOW;
    }
    return null;
  },

  _AUDIT_OUTCOMES: {
    APPLIED: 'APPLIED',
    ALREADY_APPLIED: 'ALREADY_APPLIED',
    REJECTED_INVALID_TRANSITION: 'REJECTED_INVALID_TRANSITION',
    REJECTED_CORRELATION_LOST: 'REJECTED_CORRELATION_LOST'
  },

  markCompleted: function(context) {
    return this._applyAttendance(this.DECISIONS.MARK_COMPLETED, context);
  },

  markNoShow: function(context) {
    return this._applyAttendance(this.DECISIONS.MARK_NO_SHOW, context);
  },

  /**
   * QM-1 / P4 — slot-based attendance for the Queue Management interface
   * (contract 6.3). The context is built SERVER-SIDE from a verified session;
   * no field in it is accepted from the client as an identity claim:
   *   {
   *     operator:   { operatorId: 'queue:<id>' },                // from the signed token
   *     deployment: { trustedQueueOperators: ['queue:<id>'] },   // enabled operators
   *     slot:       { slotId, bk },                              // the row the operator saw
   *     request:    { clientRequestId }                          // diagnostics only
   *   }
   * Same guarantees as the Calendar path: the decision runs through
   * SlotRepository.atomicUpdate -> Validators.validateTransition (StateMachine),
   * never writes a status directly, and is audited append-only. Nothing in this
   * path talks to Calendar. See _applyAttendanceBySlot for the ordered steps.
   *
   * @returns {Result} ok({ status, applied, alreadyApplied, auditRecorded, entry })
   */
  markCompletedBySlot: function(context) {
    return AttendanceService._applyAttendanceBySlot(AttendanceService.DECISIONS.MARK_COMPLETED, context);
  },

  markNoShowBySlot: function(context) {
    return AttendanceService._applyAttendanceBySlot(AttendanceService.DECISIONS.MARK_NO_SHOW, context);
  },

  /**
   * Single decision pipeline (shared by both public entry points):
   *   validate operator → validate event identity → resolve Calendar identity
   *   → correlate canonical iCalUID → atomic decision under ScriptLock → audit
   */
  _applyAttendance: function(decision, context) {
    var logCommand = 'ATTENDANCE_' + decision;

    var command = this._decisionCommand(decision);
    var target = this._decisionTarget(decision);
    if (!command || !target) {
      return Result.fail(
        'ATTENDANCE_DECISION_INVALID',
        'Only MARK_COMPLETED and MARK_NO_SHOW are accepted attendance decisions',
        { decision: decision }
      );
    }

    var operatorCheck = this._validateOperator(context);
    if (!operatorCheck.ok) {
      this._diagnostic(logCommand, '', operatorCheck, null, null);
      return operatorCheck;
    }
    var operator = operatorCheck.data;

    var eventCheck = this._validateEventContext(context);
    if (!eventCheck.ok) {
      this._diagnostic(logCommand, '', eventCheck, operator, null);
      return eventCheck;
    }
    var event = eventCheck.data;

    // Translate the external Calendar API event.id into the canonical
    // iCalUID used by existing Availability.calendar_event_id values.
    var identityResult = CalendarRepository.resolveAppointmentEventIdentity(
      event.eventId,
      event.calendarId
    );
    if (!identityResult.ok) {
      this._diagnostic(logCommand, '', identityResult, operator, event, {
        identityResolutionError: identityResult.error
      });
      return Result.fail(
        'ATTENDANCE_EVENT_IDENTITY_RESOLUTION_FAILED',
        'Unable to resolve Calendar event identity for attendance correlation',
        {
          decision: decision,
          operatorId: operator.operatorId,
          calendarEventId: event.eventId,
          calendarId: event.calendarId,
          error: identityResult.error
        }
      );
    }
    var canonicalIdentity = identityResult.data;

    var correlation = SlotRepository.queryResult(function(row) {
      return row.calendar_event_id === canonicalIdentity.iCalUID;
    });
    if (!correlation.ok) {
      this._diagnostic(logCommand, '', correlation, operator, event, {
        canonicalCalendarEventId: canonicalIdentity.iCalUID
      });
      return Result.fail(
        'ATTENDANCE_CORRELATION_READ_FAILED',
        'Failed to read authoritative availability for event correlation',
        {
          decision: decision,
          operatorId: operator.operatorId,
          calendarEventId: canonicalIdentity.iCalUID,
          sourceEventId: event.eventId,
          calendarId: canonicalIdentity.calendarId,
          error: correlation.error
        }
      );
    }
    if (correlation.data.length === 0) {
      this._diagnostic(logCommand, '', correlation, operator, event, {
        canonicalCalendarEventId: canonicalIdentity.iCalUID
      });
      return Result.fail(
        'ATTENDANCE_EVENT_NOT_CORRELATED',
        'Calendar event is not correlated with any HAMZAWE appointment',
        {
          decision: decision,
          operatorId: operator.operatorId,
          calendarEventId: canonicalIdentity.iCalUID,
          sourceEventId: event.eventId,
          calendarId: canonicalIdentity.calendarId,
          matchCount: 0
        }
      );
    }
    if (correlation.data.length > 1) {
      this._diagnostic(logCommand, '', correlation, operator, event, {
        canonicalCalendarEventId: canonicalIdentity.iCalUID
      });
      return Result.fail(
        'ATTENDANCE_EVENT_AMBIGUOUS',
        'Calendar event is correlated with more than one slot row',
        {
          decision: decision,
          operatorId: operator.operatorId,
          calendarEventId: canonicalIdentity.iCalUID,
          sourceEventId: event.eventId,
          calendarId: canonicalIdentity.calendarId,
          matchCount: correlation.data.length
        }
      );
    }

    var slotId = correlation.data[0].slot_id;

    // Shared commit + audit pipeline (extracted for QM-1 / P4, behaviour unchanged).
    var commit = AttendanceService._commitAndAudit({
      slotId: slotId,
      decision: decision,
      command: command,
      target: target,
      operator: operator,
      // TOCTOU guard: the fresh row must still carry the canonical iCalUID.
      guard: function(freshSlot) {
        if (freshSlot.calendar_event_id !== canonicalIdentity.iCalUID) {
          return Result.fail(
            'ATTENDANCE_EVENT_CORRELATION_LOST',
            'Slot no longer carries the resolved canonical calendar event identity',
            {
              slotId: slotId,
              calendarEventId: canonicalIdentity.iCalUID,
              sourceEventId: event.eventId,
              freshStatus: freshSlot.status
            }
          );
        }
        return null;
      },
      guardRejectionCode: 'ATTENDANCE_EVENT_CORRELATION_LOST',
      auditIdentity: function() {
        return {
          calendarEventId: canonicalIdentity.iCalUID,
          calendarId: canonicalIdentity.calendarId
        };
      }
    });

    if (!commit.ok) {
      // A slot absent at the locked fresh read is stale booking evidence.
      // Normalize it to the Queue contract; do not expose repository internals.
      var publicCode = commit.code === 'SLOT_NOT_FOUND'
        ? 'ATTENDANCE_BOOKING_CHANGED' : commit.code;
      var publicMessage = commit.code === 'SLOT_NOT_FOUND'
        ? 'The booking behind this row no longer exists' : commit.message;
      var publicDetails = commit.code === 'SLOT_NOT_FOUND'
        ? { reason: 'SLOT_NOT_FOUND' } : {};
      var failure = Result.fail(
        publicCode,
        publicMessage,
        Object.assign({
          decision: decision,
          operatorId: operator.operatorId,
          calendarEventId: canonicalIdentity.iCalUID,
          sourceEventId: event.eventId,
          calendarId: canonicalIdentity.calendarId,
          slotId: slotId,
          fromStatus: commit.freshStatus || null,
          auditRecorded: commit.auditRecorded
        }, publicDetails)
      );
      AttendanceService._diagnostic(logCommand, slotId, failure, operator, event, {
        canonicalCalendarEventId: canonicalIdentity.iCalUID,
        auditFailure: commit.auditFailure
      });
      return failure;
    }

    var success = Result.ok({
      applied: commit.outcome === AttendanceService._AUDIT_OUTCOMES.APPLIED,
      alreadyApplied: commit.outcome === AttendanceService._AUDIT_OUTCOMES.ALREADY_APPLIED,
      decision: decision,
      slotId: slotId,
      fromStatus: commit.freshStatus || null,
      status: target,
      operatorId: operator.operatorId,
      authorizedAs: operator.authorityType,
      calendarEventId: canonicalIdentity.iCalUID,
      calendarSourceEventId: event.eventId,
      calendarId: canonicalIdentity.calendarId,
      auditRecorded: commit.auditRecorded
    });

    AttendanceService._diagnostic(logCommand, slotId, success, operator, event, {
      canonicalCalendarEventId: canonicalIdentity.iCalUID,
      auditFailure: commit.auditFailure
    });
    return success;
  },

  /**
   * Shared commit + audit pipeline (QM-1 / P4, gate A: extracted from
   * _applyAttendance WITHOUT any behaviour change).
   *
   * Everything after "the slot to decide on is known" is identical for every
   * attendance entry path:
   *   atomicUpdate (ScriptLock + fresh re-read)
   *     -> path-specific guard (identity TOCTOU check)
   *     -> idempotency (already in the target state => no write)
   *     -> StateMachine transition check (Validators.validateTransition)
   *     -> single checked write of { status: target }
   *   then the append-only audit row (rejections that reached the locked slot,
   *   and the success / already-applied record).
   *
   * The callers own everything path-specific: how the slot was found, the
   * guard, the audit identity columns, and the shape of the Result they return.
   *
   * @param {object} spec
   *   slotId, decision, command, target, operator ({ operatorId })
   *   guard(freshSlot)            -> Result.fail(...) to abort, or null to continue
   *   guardRejectionCode          -> the guard failure code that is audited as
   *                                  REJECTED_CORRELATION_LOST
   *   auditIdentity(freshSlot)    -> { calendarEventId, calendarId } audit columns
   *   verify()                    -> OPTIONAL (QM-1 / P4 gate B). Called only after a
   *                                  real write (outcome APPLIED), outside the lock and
   *                                  BEFORE the success audit row: Result.ok(verifiedRow)
   *                                  or Result.fail(code, message, details). A failure
   *                                  appends NO success audit row. The Calendar path
   *                                  passes no verify and is therefore unchanged.
   * @returns {object}
   *   { ok: true,  outcome, freshStatus, freshSlot, verifiedSlot, auditRecorded, auditFailure }
   *   { ok: false, code, message, details, freshStatus, auditRecorded, auditFailure }
   */
  _commitAndAudit: function(spec) {
    var outcome = null;
    var freshStatus = null;
    var freshSlot = null;
    var updateResult = SlotRepository.atomicUpdate(spec.slotId, function(fresh) {
      freshStatus = fresh.status;
      freshSlot = fresh;

      var guardFailure = spec.guard(fresh);
      if (guardFailure) return guardFailure;

      if (fresh.status === spec.target) {
        outcome = AttendanceService._AUDIT_OUTCOMES.ALREADY_APPLIED;
        return Result.ok({});
      }

      var transition = Validators.validateTransition(fresh.status, spec.command);
      if (!transition.ok) return transition;

      outcome = AttendanceService._AUDIT_OUTCOMES.APPLIED;
      return Result.ok({ status: spec.target });
    });

    if (!updateResult.ok) {
      var code = updateResult.error ? updateResult.error.code : 'UNEXPECTED_ERROR';
      var auditRecorded = false;
      var auditFailure = null;
      if (code === 'INVALID_TRANSITION' || code === spec.guardRejectionCode) {
        var rejectionIdentity = spec.auditIdentity(freshSlot);
        var auditResult = AttendanceAuditRepository.append({
          operator_id: spec.operator.operatorId,
          calendar_event_id: rejectionIdentity.calendarEventId,
          calendar_id: rejectionIdentity.calendarId,
          slot_id: spec.slotId,
          decision: spec.decision,
          from_status: freshStatus || '',
          to_status: '',
          outcome: code === 'INVALID_TRANSITION'
            ? AttendanceService._AUDIT_OUTCOMES.REJECTED_INVALID_TRANSITION
            : AttendanceService._AUDIT_OUTCOMES.REJECTED_CORRELATION_LOST,
          error_code: code
        });
        auditRecorded = auditResult.ok;
        if (!auditResult.ok) auditFailure = auditResult.error;
      }

      return {
        ok: false,
        code: code,
        message: updateResult.error ? updateResult.error.message : 'Attendance decision failed',
        details: updateResult.error ? updateResult.error.details : null,
        freshStatus: freshStatus,
        auditRecorded: auditRecorded,
        auditFailure: auditFailure
      };
    }

    var verifiedSlot = null;
    if (outcome === AttendanceService._AUDIT_OUTCOMES.APPLIED && typeof spec.verify === 'function') {
      var verification = spec.verify();
      if (!verification.ok) {
        return {
          ok: false,
          code: verification.error.code,
          message: verification.error.message,
          details: verification.error.details || null,
          freshStatus: freshStatus,
          auditRecorded: false,
          auditFailure: null
        };
      }
      verifiedSlot = verification.data;
    }

    var successIdentity = spec.auditIdentity(freshSlot);
    var successAudit = AttendanceAuditRepository.append({
      operator_id: spec.operator.operatorId,
      calendar_event_id: successIdentity.calendarEventId,
      calendar_id: successIdentity.calendarId,
      slot_id: spec.slotId,
      decision: spec.decision,
      from_status: outcome === AttendanceService._AUDIT_OUTCOMES.ALREADY_APPLIED ? spec.target : (freshStatus || ''),
      to_status: spec.target,
      outcome: outcome,
      error_code: ''
    });

    return {
      ok: true,
      outcome: outcome,
      freshStatus: freshStatus,
      freshSlot: freshSlot,
      verifiedSlot: verifiedSlot,
      auditRecorded: successAudit.ok,
      auditFailure: successAudit.ok ? null : successAudit.error
    };
  },

  /**
   * QM-1 / P4 — the Queue attendance pipeline (contract 6.3). Every step fails
   * closed and returns a Result with a stable code; the order is part of the
   * contract:
   *   1. decision                     (before any read)
   *   2. operator + trust policy      (before any storage read)
   *   3. slot context (slotId + bk)
   *   4. atomicUpdate acquires the shared ScriptLock and reads the fresh slot
   *   5. bk guard -> B6 ownership read (no nested lock) -> idempotency -> StateMachine
   *   6. post-write verification read (a write that cannot be confirmed is not success)
   *   7. append-only audit row, existing vocabulary
   *   8. audit failure after a good write  => success with auditRecorded=false
   *   9. ok({ status, applied, alreadyApplied, auditRecorded, entry })
   * Binding rules: no Calendar call; inside the shared lock only the fresh
   * slot read, B6 ownership Properties read, and single status write are allowed;
   * no direct status write (CAS-004); COMPLETED
   * and NO_SHOW are final (no rollback path); bk excludes status so a repeated
   * request after success is ALREADY_APPLIED and not ATTENDANCE_BOOKING_CHANGED.
   */
  _applyAttendanceBySlot: function(decision, context) {
    var logCommand = 'ATTENDANCE_QUEUE_' + decision;

    // 1. decision
    var command = AttendanceService._decisionCommand(decision);
    var target = AttendanceService._decisionTarget(decision);
    if (!command || !target) {
      return Result.fail(
        'ATTENDANCE_DECISION_INVALID',
        'Only MARK_COMPLETED and MARK_NO_SHOW are accepted attendance decisions',
        { decision: decision }
      );
    }

    // Deployment guard: the booking token module (QM-1 / P1) must be present.
    if (typeof QueueBookingToken === 'undefined' || typeof QueueCrypto === 'undefined') {
      return Result.fail(
        'ATTENDANCE_QUEUE_DEPENDENCY_MISSING',
        'QueueBookingToken / QueueCrypto are not deployed — Queue attendance is disabled',
        null
      );
    }

    // 2. operator + trust policy
    var operatorCheck = AttendanceService._validateQueueOperator(context);
    if (!operatorCheck.ok) {
      AttendanceService._diagnostic(logCommand, '', operatorCheck, null, null, { source: 'QUEUE' });
      return operatorCheck;
    }
    var operator = operatorCheck.data;

    // 3. slot context
    var slotCheck = AttendanceService._validateQueueSlotContext(context);
    if (!slotCheck.ok) {
      AttendanceService._diagnostic(logCommand, '', slotCheck, operator, null, { source: 'QUEUE' });
      return slotCheck;
    }
    var slotId = slotCheck.data.slotId;
    var expectedBk = slotCheck.data.bk;
    var clientRequestId = slotCheck.data.clientRequestId;

    // 4-7. Arbitrate lifecycle ownership and attendance in the SAME ScriptLock
    // critical section; a separate pre-check leaves a claim-acquisition race.
    var commit = AttendanceService._commitAndAudit({
      slotId: slotId,
      decision: decision,
      command: command,
      target: target,
      operator: operator,
      // The operator must still be looking at the SAME booking: slot_id is reused
      // after a cancellation, so identity is slot_id + phone + calendar_event_id.
      guard: function(freshSlot) {
        var observed = null;
        try {
          observed = String(QueueBookingToken.compute(freshSlot));
        } catch (e) {
          observed = null;
        }
        if (observed === null || observed === '' || QueueCrypto.constantTimeEqual(observed, expectedBk) !== true) {
          return Result.fail(
            'ATTENDANCE_BOOKING_CHANGED',
            'The booking behind this row changed after the operator saw it',
            { slotId: slotId, freshStatus: freshSlot.status }
          );
        }
        // The current-day restriction is rechecked against the FRESH row
        // inside the existing atomic ScriptLock callback (not only at the web
        // entry point), so a stale client cannot mark a historical/future slot.
        var clockNow = Clock.now();
        var clockMs = clockNow && typeof clockNow.getTime === 'function' ? clockNow.getTime() : NaN;
        var dayStamp = isFinite(clockMs) ? DateUtils.formatSortKey(DateUtils.fromTimestamp(clockMs)) : '';
        var currentClinicDay = typeof dayStamp === 'string' ? dayStamp.substring(0, 8) : '';
        if (!/^\\d{8}$/.test(currentClinicDay) || String(freshSlot.sort_key || '').substring(0, 8) !== currentClinicDay) {
          return Result.fail(
            'ATTENDANCE_BOOKING_CHANGED',
            'Queue attendance is restricted to the current clinic day',
            { slotId: slotId, reason: 'NON_CURRENT_CLINIC_DAY' }
          );
        }
        // Runs inside SlotRepository.atomicUpdate's decision callback.
        var lifecycle = AttendanceService._checkLifecycleOwnershipWithinScriptLock(freshSlot);
        if (!lifecycle.ok) return lifecycle;
        return null;
      },
      guardRejectionCode: 'ATTENDANCE_BOOKING_CHANGED',
      // calendar_event_id = the value STORED on the row; calendar_id stays empty
      // (the Queue path never resolves a Calendar identity).
      auditIdentity: function(freshSlot) {
        var stored = freshSlot ? freshSlot.calendar_event_id : '';
        return {
          calendarEventId: (stored === undefined || stored === null) ? '' : String(stored),
          calendarId: ''
        };
      },
      verify: function() {
        var readBack = SlotRepository.findByIdResult(slotId);
        if (!readBack.ok) {
          return Result.fail(
            'ATTENDANCE_WRITE_NOT_CONFIRMED',
            'Attendance write could not be verified: the read-back failed',
            { reason: 'VERIFY_READ_FAILED', readErrorCode: readBack.error ? readBack.error.code : '' }
          );
        }
        var row = readBack.data;
        if (!row) {
          return Result.fail(
            'ATTENDANCE_WRITE_NOT_CONFIRMED',
            'Attendance write could not be verified: the row is missing',
            { reason: 'ROW_MISSING' }
          );
        }
        if (row.status !== target) {
          return Result.fail(
            'ATTENDANCE_WRITE_NOT_CONFIRMED',
            'Attendance write was not persisted: the row does not show the target status',
            { reason: 'STATUS_MISMATCH', expectedStatus: target, observedStatus: row.status }
          );
        }
        var sameBooking = false;
        try {
          sameBooking = QueueCrypto.constantTimeEqual(String(QueueBookingToken.compute(row)), expectedBk) === true;
        } catch (e) {
          sameBooking = false;
        }
        if (!sameBooking) {
          return Result.fail(
            'ATTENDANCE_WRITE_NOT_CONFIRMED',
            'Attendance write could not be verified: the booking behind the row differs',
            { reason: 'BOOKING_MISMATCH', observedStatus: row.status }
          );
        }
        return Result.ok(row);
      }
    });

    if (!commit.ok) {
      var failCode = commit.code;
      var failMessage = commit.message;
      var failDetails = commit.details || null;
      if (failCode === 'SLOT_NOT_FOUND') {
        // The row vanished between the pre-check and the lock: for the operator
        // this is the same situation as a changed booking (refresh the board).
        failCode = 'ATTENDANCE_BOOKING_CHANGED';
        failMessage = 'The booking behind this row no longer exists';
        failDetails = { reason: 'SLOT_NOT_FOUND' };
      }
      var failure = Result.fail(
        failCode,
        failMessage,
        Object.assign({
          decision: decision,
          operatorId: operator.operatorId,
          slotId: slotId,
          fromStatus: commit.freshStatus || null,
          auditRecorded: commit.auditRecorded
        }, failDetails || {})
      );
      AttendanceService._diagnostic(logCommand, slotId, failure, operator, null, {
        source: 'QUEUE',
        clientRequestId: clientRequestId,
        auditFailure: commit.auditFailure,
        failureDetails: failDetails
      });
      return failure;
    }

    // 9. the response carries the FRESH raw row; the entry layer turns it into a
    //    masked QueueEntry (the phone never leaves the server unmasked).
    var entry = Object.assign({}, commit.outcome === AttendanceService._AUDIT_OUTCOMES.APPLIED
      ? commit.verifiedSlot
      : commit.freshSlot);
    var success = Result.ok({
      status: target,
      applied: commit.outcome === AttendanceService._AUDIT_OUTCOMES.APPLIED,
      alreadyApplied: commit.outcome === AttendanceService._AUDIT_OUTCOMES.ALREADY_APPLIED,
      auditRecorded: commit.auditRecorded,
      entry: entry
    });
    AttendanceService._diagnostic(logCommand, slotId, success, operator, null, {
      source: 'QUEUE',
      clientRequestId: clientRequestId,
      auditFailure: commit.auditFailure
    });
    return success;
  },

  /**
   * Queue operator trust boundary (contract 6.3 step 2). The trust policy is the
   * list of ENABLED operators supplied by the server; an operator is authorized
   * only if its id has the 'queue:<id>' shape and is in that list (exact match).
   * Absence of a usable policy disables Queue attendance. No storage is read.
   */
  _validateQueueOperator: function(context) {
    if (!context || typeof context !== 'object') {
      return Result.fail('ATTENDANCE_CONTEXT_INVALID', 'Attendance context is required', null);
    }

    var rawList = context.deployment && Array.isArray(context.deployment.trustedQueueOperators)
      ? context.deployment.trustedQueueOperators
      : [];
    var trusted = [];
    for (var i = 0; i < rawList.length; i++) {
      if (typeof rawList[i] === 'string' && AttendanceService.QUEUE_OPERATOR_ID_PATTERN.test(rawList[i])) {
        trusted.push(rawList[i]);
      }
    }
    if (trusted.length === 0) {
      return Result.fail(
        'ATTENDANCE_TRUST_POLICY_UNCONFIGURED',
        'No enabled Queue operator is configured — Queue attendance capture is disabled until the owner enables one',
        null
      );
    }

    var operator = context.operator;
    var operatorId = operator && typeof operator === 'object' && typeof operator.operatorId === 'string'
      ? operator.operatorId
      : '';
    if (operatorId === '') {
      return Result.fail(
        'ATTENDANCE_OPERATOR_UNAUTHORIZED',
        'Operator identity is required — anonymous attendance operations are not permitted',
        { reason: 'OPERATOR_ID_MISSING' }
      );
    }
    if (!AttendanceService.QUEUE_OPERATOR_ID_PATTERN.test(operatorId)) {
      return Result.fail(
        'ATTENDANCE_OPERATOR_UNAUTHORIZED',
        'Operator identity is not a Queue operator identity',
        { reason: 'OPERATOR_ID_SHAPE' }
      );
    }
    if (trusted.indexOf(operatorId) === -1) {
      return Result.fail(
        'ATTENDANCE_OPERATOR_UNAUTHORIZED',
        'Operator is not an enabled Queue operator for this deployment',
        { operatorId: operatorId, reason: 'OPERATOR_NOT_ENABLED' }
      );
    }
    return Result.ok({
      operatorId: operatorId,
      authorityType: AttendanceService.QUEUE_OPERATOR_AUTHORITY
    });
  },

  /**
   * Slot context (contract 6.3 step 3): slotId and bk must be non-empty strings.
   * clientRequestId is diagnostics only and never an identity.
   */
  _validateQueueSlotContext: function(context) {
    var slot = context.slot;
    if (!slot || typeof slot !== 'object' ||
        typeof slot.slotId !== 'string' || slot.slotId.trim() === '' ||
        typeof slot.bk !== 'string' || slot.bk.trim() === '') {
      return Result.fail(
        'ATTENDANCE_SLOT_CONTEXT_INVALID',
        'slot.slotId and slot.bk are required non-empty strings',
        null
      );
    }
    var requestId = context.request && typeof context.request.clientRequestId === 'string'
      ? context.request.clientRequestId.replace(/[^\x20-\x7E]/g, '').substring(0, 64)
      : '';
    return Result.ok({
      slotId: slot.slotId,
      bk: slot.bk,
      clientRequestId: requestId === '' ? null : requestId
    });
  },

  /**
   * Read B6 ownership while the caller already holds the shared ScriptLock.
   * The fresh slot snapshot is authoritative; do not reacquire the lock here.
   * Unknown/malformed ownership and read failures fail closed.
   */
  _checkLifecycleOwnershipWithinScriptLock: function(freshSlot) {
    if (!freshSlot || typeof freshSlot !== 'object') {
      return Result.fail(
        'ATTENDANCE_LIFECYCLE_CHECK_FAILED',
        'Could not verify the appointment lifecycle state before recording attendance',
        { reason: 'FRESH_SLOT_MISSING' }
      );
    }
    var phone = (freshSlot.phone === undefined || freshSlot.phone === null)
      ? '' : String(freshSlot.phone);
    if (phone.trim() === '') {
      return Result.fail(
        'ATTENDANCE_LIFECYCLE_CHECK_FAILED',
        'Could not verify the appointment lifecycle state without a patient identity',
        { reason: 'OWNERSHIP_IDENTITY_MISSING' }
      );
    }

    var ownership = AppointmentRepository.getB6LifecycleOwnershipWithinScriptLock(phone);
    if (!ownership.ok) {
      return Result.fail(
        'ATTENDANCE_LIFECYCLE_CHECK_FAILED',
        'Could not verify the appointment lifecycle state before recording attendance',
        { reason: 'OWNERSHIP_READ_FAILED', ownershipErrorCode: ownership.error ? ownership.error.code : '' }
      );
    }
    var claim = ownership.data;
    if (claim !== null && claim !== undefined) {
      var state = claim && typeof claim === 'object' ? claim.ownershipState : undefined;
      if (state !== 'NONE' && state !== 'RELEASED') {
        return Result.fail(
          'ATTENDANCE_BLOCKED_BY_LIFECYCLE',
          'A cancel or change operation is in progress for this appointment',
          { ownershipState: typeof state === 'string' ? state : 'UNKNOWN' }
        );
      }
    }
    return Result.ok({ checked: true });
  },

  _validateOperator: function(context) {
    if (!context || typeof context !== 'object') {
      return Result.fail(
        'ATTENDANCE_CONTEXT_INVALID',
        'Attendance context is required',
        null
      );
    }

    var operator = context.operator;
    if (!operator || typeof operator !== 'object') {
      return Result.fail(
        'ATTENDANCE_OPERATOR_INVALID',
        'Operator identity context is required',
        null
      );
    }
    if (typeof operator.operatorId !== 'string' || operator.operatorId.trim() === '') {
      return Result.fail(
        'ATTENDANCE_OPERATOR_INVALID',
        'operatorId is required — anonymous attendance operations are not permitted',
        null
      );
    }
    var operatorId = operator.operatorId.trim();

    var deployment = context.deployment;
    var trustedEmail = deployment && typeof deployment.trustedOperatorEmail === 'string'
      ? deployment.trustedOperatorEmail.trim()
      : '';
    if (!trustedEmail) {
      return Result.fail(
        'ATTENDANCE_TRUST_POLICY_UNCONFIGURED',
        'The ATTENDANCE_OPERATOR_EMAIL deployment property is not configured — attendance capture is disabled until the owner configures it',
        null
      );
    }

    if (operatorId !== trustedEmail) {
      return Result.fail(
        'ATTENDANCE_OPERATOR_UNAUTHORIZED',
        'Operator identity is not the configured trusted operator for this deployment',
        { operatorId: operatorId }
      );
    }

    return Result.ok({
      operatorId: operatorId,
      authorityType: AttendanceService.OPERATOR_AUTHORITY
    });
  },

  /**
   * Validates the external event context before Calendar resolution. The
   * Add-on contract supplies both eventId and calendarId; neither may be
   * guessed or substituted from another source.
   */
  _validateEventContext: function(context) {
    var event = context.calendarEvent;
    if (!event || typeof event !== 'object') {
      return Result.fail(
        'ATTENDANCE_EVENT_CONTEXT_INVALID',
        'calendarEvent context is required',
        null
      );
    }
    if (typeof event.eventId !== 'string' || event.eventId.trim() === '') {
      return Result.fail(
        'ATTENDANCE_EVENT_CONTEXT_INVALID',
        'calendarEvent.eventId (stable identifier) is required',
        null
      );
    }
    if (typeof event.calendarId !== 'string' || event.calendarId.trim() === '') {
      return Result.fail(
        'ATTENDANCE_CALENDAR_CONTEXT_INVALID',
        'calendarEvent.calendarId is required for Calendar identity resolution',
        null
      );
    }
    return Result.ok({
      eventId: event.eventId.trim(),
      calendarId: event.calendarId.trim()
    });
  },

  _diagnostic: function(logCommand, slotId, result, operator, event, extra) {
    try {
      var details = {
        decision: logCommand,
        operatorId: operator ? operator.operatorId : '',
        calendarEventId: event ? event.eventId : '',
        outcome: result && result.ok
          ? (result.data ? (result.data.applied ? 'APPLIED' : 'ALREADY_APPLIED') : 'OK')
          : (result && result.error ? result.error.code : 'UNKNOWN'),
        auditRecorded: result && result.ok && result.data
          ? (result.data.auditRecorded === true)
          : null
      };
      if (extra) {
        Object.keys(extra).forEach(function(key) {
          if (extra[key] !== null && extra[key] !== undefined) details[key] = extra[key];
        });
      }
      LogRepository.write({
        timestamp: Clock.now(),
        command: logCommand,
        phone: '',
        slotId: slotId || '',
        stage: 'END',
        success: !!(result && result.ok),
        durationMs: null,
        error: JSON.stringify(details)
      });
    } catch (e) {
      // Diagnostics must never alter the attendance outcome.
    }
  }
};
