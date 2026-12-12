/**
 * ═══════════════════════════════════════
 * CONTRACT — QueueBoardService (QM-1 / الحزمة P3)
 * ═══════════════════════════════════════
 * HAMZAWE-QM1-QUEUE-MANAGEMENT-v1 — §6.2 عقد قراءة اللوحة، §7.2 التواقيع.
 *
 * يضمن:
 * - getBoard({dayKey, sinceVersion}): مراجعو يوم العيادة (RESERVED وCONFIRMED
 *   وCOMPLETED وNO_SHOW) مرتبين بترتيب الباص (sort_key تصاعديًا)، مع
 *   الإحصائيات وبصمة النسخة boardVersion وقائمة التدهور degraded.
 * - قراءة واحدة لورقة Availability عبر SlotRepository.queryResult؛ وقراءة
 *   واحدة لورقة Settings (لقطة تُمرَّر لحساب الباص الجماعي، F-13)؛ وقراءة
 *   واحدة لسجل الحضور، وفقط عندما يوجد حاضرون في اللوحة.
 * - revealPhone(slotId, bk): هاتف صف واحد بعد مطابقة رمز الحجز bk.
 * - toEntry(row): تحويل صف Availability خام إلى QueueEntry (تستهلكه P5).
 * - DTO فقط: لا يخرج من هذه الخدمة صف خام، ولا هاتف كامل إلا من revealPhone.
 *
 * لا يضمن / لا يفعل:
 * - لا كتابة من أي نوع، ولا قفل، ولا سجل (حتى SYSTEM_LOG): التدهور يُبلَّغ
 *   عبر degraded[] في الرد، وتشخيص الأخطاء يكتبه طبقة الدخول (P5) لا هذه الخدمة.
 * - لا أي وصول إلى التقويم الخارجي أو الشبكة أو الخصائص (QM-10 / QM-60).
 * - لا مصدر وقت غير Clock.now() (CAS-009) ولا عشوائية.
 * - لا حالة جديدة ولا انتقال ولا عمود جديد: الحالات المعروضة هي حالات
 *   Availability القائمة، والمشتقات (bookingState/attendanceState) عرض فقط.
 *
 * قواعد الفشل (§6.2):
 * - فشل قراءة Availability ⇒ fail(QUEUE_BOARD_READ_FAILED)، ولا تُعاد لوحة
 *   فارغة أبدًا (نمط BOOKED-STALE).
 * - فشل Settings ⇒ اللوحة تُعاد وكل busNumber=null مع degraded
 *   BUS_SETTINGS_UNAVAILABLE.
 * - خطأ حساب باص لصف واحد ⇒ busNumber=null وflags.busUnavailable=true لذلك
 *   الصف وحده.
 * - فشل قراءة التدقيق ⇒ stats.lastPresent=null مع degraded AUDIT_READ_FAILED.
 *
 * أسماء الأعمدة: تُستخدم أسماء أعمدة الورقة الفعلية (slot_id وsort_key
 * وcalendar_event_id وreserved_until_unix). نص العقد (PDF) يعرض بعض الرموز
 * ذات الشرطة السفلية بترتيب كلمات معكوس بسبب الاتجاه RTL، وقد حُسمت هنا
 * مقابل الكود والأوراق الفعلية.
 *
 * ترتيب التحميل (clasp أبجدي): هذا الملف يُقيَّم قبل Config وResult وغيرهما،
 * لذلك لا يُشار إلى أي ملف آخر عند التحميل، وكل الاعتماديات تُحَل وقت
 * الاستدعاء فقط.
 *
 * DEPENDENCIES (وقت الاستدعاء)
 *   Result, Config, Clock, DateUtils, LegacySlotTimeParser,
 *   SlotRepository (queryResult, findByIdResult), SettingsRepository
 *   (getSettingsResult, getSlotDurationInfo), AttendanceAuditReadRepository,
 *   BusNumberCalculator.fromSettingsSnapshot (P3), QueueBookingToken.compute
 *   (P1), QueueCrypto (P1: sha256Hex, constantTimeEqual).
 */
const QueueBoardService = {

  // رموز الأخطاء التي تُصدرها هذه الخدمة. نصوص المستخدم في جدول §6.4 (P5).
  ERRORS: {
    BOARD_READ_FAILED: 'QUEUE_BOARD_READ_FAILED',
    DAY_INVALID: 'QUEUE_DAY_INVALID',
    BOOKING_CHANGED: 'ATTENDANCE_BOOKING_CHANGED',
    REQUEST_INVALID: 'ATTENDANCE_SLOT_CONTEXT_INVALID',
    ENTRY_ROW_INVALID: 'QUEUE_ENTRY_ROW_INVALID',
    SETTINGS_UNAVAILABLE: 'QUEUE_SETTINGS_UNAVAILABLE',
    UNEXPECTED: 'QUEUE_BOARD_UNEXPECTED_ERROR',
    DAY_OUT_OF_RANGE: 'QUEUE_DAY_OUT_OF_RANGE'
  },

  // علامات التدهور في degraded[]: تُعاد اللوحة كاملة مع تنبيه ولا تسقط.
  DEGRADED: {
    BUS_SETTINGS_UNAVAILABLE: 'BUS_SETTINGS_UNAVAILABLE',
    AUDIT_READ_FAILED: 'AUDIT_READ_FAILED',
    BUS_SETTINGS_NOT_APPLICABLE: 'BUS_SETTINGS_NOT_APPLICABLE'
  },

  BOOKING_STATE: { PENDING: 'PENDING', BOOKED: 'BOOKED' },

  ATTENDANCE_STATE: {
    NONE: 'NONE',
    AWAITING: 'AWAITING',
    PRESENT: 'PRESENT',
    NO_SHOW: 'NO_SHOW'
  },

  // مفردة outcome المجمّدة في سجل الحضور (M0/M1): صفوف APPLIED وحدها حضور جديد.
  AUDIT_OUTCOME_APPLIED: 'APPLIED',

  // عدد خانات boardVersion (أول خانات SHA-256 السداسي).
  VERSION_LENGTH: 16,

  // نافذة تشغيل محدودة: 30 يومًا قبل اليوم الحالي و30 يومًا بعده.
  MAX_DAY_OFFSET_DAYS: 30,

  // عدد أرقام الهاتف الظاهرة في phoneMasked (يغذي البحث بآخر 4 أرقام).
  PHONE_VISIBLE_DIGITS: 4,

  // ══════════════════════════════════════════════════════════
  // الواجهة العامة (§7.2)
  // ══════════════════════════════════════════════════════════

  /**
   * لوحة الطابور ليوم عيادة واحد. قراءة فقط.
   *
   * @param {Object} [request]
   * @param {string} [request.dayKey]      YYYYMMDD؛ الافتراضي يوم العيادة الحالي
   * @param {string} [request.sinceVersion] boardVersion الذي يحمله العميل
   * @returns {Result}
   *   ok ⇒ { dayKey, generatedAtMs, boardVersion, entries[], stats, degraded[] }
   *        أو، عند تطابق sinceVersion، { dayKey, generatedAtMs, boardVersion,
   *        unchanged: true } دون entries ولا stats.
   *   fail ⇒ QUEUE_DAY_INVALID | QUEUE_BOARD_READ_FAILED |
   *          QUEUE_BOARD_UNEXPECTED_ERROR
   */
  getBoard: function(request) {
    try {
      return QueueBoardService._buildBoard(request);
    } catch (e) {
      return QueueBoardService._unexpected(e);
    }
  },

  /** يثبت أن slotId يعود إلى يوم العيادة الحالي قبل أي إجراء يغيّر الحضور. */
  assertCurrentDay: function(slotId) {
    if (typeof slotId !== 'string' || slotId.trim() === '') {
      return Result.fail(QueueBoardService.ERRORS.REQUEST_INVALID, 'slotId is required');
    }
    var found = SlotRepository.findByIdResult(slotId);
    if (!found || found.ok !== true || !found.data) {
      return Result.fail(QueueBoardService.ERRORS.BOARD_READ_FAILED, 'Could not verify the appointment clinic day');
    }
    var today = QueueBoardService._currentDayKey(QueueBoardService._nowMs());
    if (QueueBoardService._dayOfSortKey(found.data.sort_key) !== today) {
      return Result.fail(QueueBoardService.ERRORS.BOOKING_CHANGED, 'Queue actions are restricted to the current clinic day');
    }
    return Result.ok({ currentDay: true });
  },

  /**
   * هاتف صف واحد بعد التحقق من رمز الحجز bk. الصف يُقرأ بقراءة نقطية
   * (لا قراءة للورقة كاملة). لا يُكتب الهاتف في أي سجل.
   *
   * @param {string} slotId
   * @param {string} bk
   * @returns {Result}
   *   ok ⇒ { phone }
   *   fail ⇒ ATTENDANCE_SLOT_CONTEXT_INVALID (مدخل غير صالح) |
   *          ATTENDANCE_BOOKING_CHANGED (الصف تغيّر أو لم يعد في اللوحة) |
   *          QUEUE_BOARD_READ_FAILED
   */
  revealPhone: function(slotId, bk) {
    try {
      var errors = QueueBoardService.ERRORS;
      if (typeof slotId !== 'string' || slotId.trim() === '' ||
          typeof bk !== 'string' || bk.trim() === '') {
        return Result.fail(errors.REQUEST_INVALID, 'revealPhone requires a slotId and a booking token');
      }

      var readResult = SlotRepository.findByIdResult(slotId);
      if (!readResult || !readResult.ok) {
        return Result.fail(
          errors.BOARD_READ_FAILED,
          'Slot read failed; the phone was not revealed',
          { slotId: slotId, cause: QueueBoardService._causeOf(readResult) }
        );
      }

      var row = readResult.data;
      if (QueueBoardService._dayOfSortKey(row && row.sort_key) !== QueueBoardService._currentDayKey(QueueBoardService._nowMs())) {
        return Result.fail(errors.BOOKING_CHANGED, 'Phone disclosure is restricted to the current clinic day', { slotId: slotId });
      }
      // Full phone disclosure is operationally useful only before attendance
      // is finalized. Enforce the same boundary as QueueUI on the server;
      // client visibility is not an authorization control.
      var statuses = Config.VOCABULARY.STATUS;
      if (!row || (row.status !== statuses.RESERVED && row.status !== statuses.CONFIRMED)) {
        return Result.fail(
          errors.BOOKING_CHANGED,
          'The booking is no longer eligible for phone disclosure',
          { slotId: slotId }
        );
      }

      var expected = QueueBookingToken.compute(row);
      if (!QueueCrypto.constantTimeEqual(String(expected), bk)) {
        return Result.fail(
          errors.BOOKING_CHANGED,
          'The booking token does not match the current row',
          { slotId: slotId }
        );
      }

      return Result.ok({ phone: QueueBoardService._text(row.phone) });
    } catch (e) {
      return QueueBoardService._unexpected(e);
    }
  },

  /**
   * تحويل صف Availability خام (كما تعيده قراءة طازجة) إلى QueueEntry.
   * يقرأ Settings مرة واحدة لحساب الباص؛ فشلها يعطي busNumber=null دون
   * إسقاط الصف. duplicatePhone غير قابل للحساب من صف واحد فيبقى false
   * (وهو false أصلًا لكل صف منتهٍ COMPLETED/NO_SHOW، وهو ما يعيده مسار الحضور).
   *
   * @param {Object} row
   * @returns {Result} ok(QueueEntry) | fail(QUEUE_ENTRY_ROW_INVALID)
   */
  toEntry: function(row) {
    try {
      if (row === null || typeof row !== 'object' ||
          !QueueBoardService._isValidBoardRow(row)) {
        return Result.fail(
          QueueBoardService.ERRORS.ENTRY_ROW_INVALID,
          'toEntry requires an Availability row with a slot_id and a queue-board status'
        );
      }

      var nowMs = QueueBoardService._nowMs();
      var snapshotResult = QueueBoardService._readBusSnapshot();
      var context = {
        nowMs: nowMs,
        snapshot: snapshotResult.ok ? snapshotResult.data : null,
        duplicates: {}
      };
      return Result.ok(QueueBoardService._entryFromRow(row, context));
    } catch (e) {
      return QueueBoardService._unexpected(e);
    }
  },

  // ══════════════════════════════════════════════════════════
  // بناء اللوحة
  // ══════════════════════════════════════════════════════════

  _buildBoard: function(request) {
    var errors = QueueBoardService.ERRORS;
    var req = (request !== null && typeof request === 'object') ? request : {};

    // لحظة التقييم تُلتقط مرة واحدة لكل عملية (CAS-009).
    var nowMs = QueueBoardService._nowMs();

    var dayResult = QueueBoardService._resolveDayKey(req.dayKey, nowMs);
    if (!dayResult.ok) return dayResult;
    var dayKey = dayResult.data;
    var todayDayKey = QueueBoardService._currentDayKey(nowMs);
    var readOnly = dayKey !== todayDayKey;

    // قراءة واحدة لـ Availability؛ الفلتر يقتصر على حالات اللوحة ويوم العيادة
    // (أول 8 خانات من sort_key)، فتبقى الصفوف المعادة بحجم يوم واحد.
    var sourceResult = SlotRepository.queryResult(function(row) {
      // Include every board-state row (even one with a malformed/missing day key)
      // plus every row assigned to this day, so an unknown status on today's
      // schedule cannot silently disappear from the operator's board.
      var known = Object.keys(Config.VOCABULARY.STATUS).some(function(key) {
        return Config.VOCABULARY.STATUS[key] === row.status;
      });
      return QueueBoardService._isBoardStatus(row.status) ||
        QueueBoardService._dayOfSortKey(row.sort_key) === dayKey || !known;
    });
    if (!sourceResult || !sourceResult.ok ||
        Object.prototype.toString.call(sourceResult.data) !== '[object Array]') {
      // لا تُعاد لوحة فارغة أبدًا عند فشل المصدر.
      return Result.fail(
        errors.BOARD_READ_FAILED,
        'Availability read failed; the queue board is never replaced by an empty board',
        { cause: QueueBoardService._causeOf(sourceResult) }
      );
    }

    var validatedRows = QueueBoardService._validateBoardRows(sourceResult.data, dayKey);
    if (!validatedRows.ok) return validatedRows;
    var ordered = QueueBoardService._orderRows(validatedRows.data);
    var boardVersion = QueueBoardService._computeVersion(ordered, dayKey);

    // sinceVersion مطابق ⇒ لا حمولة، ولا قراءة لـ Settings أو التدقيق.
    var sinceVersion = (typeof req.sinceVersion === 'string') ? req.sinceVersion : '';
    if (sinceVersion !== '' && sinceVersion === boardVersion) {
      return Result.ok({
        dayKey: dayKey,
        todayDayKey: todayDayKey,
        readOnly: readOnly,
        generatedAtMs: nowMs,
        boardVersion: boardVersion,
        unchanged: true
      });
    }

    var degraded = [];

    // Settings تُقرأ مرة واحدة، ويُحسب الباص بدالة نقية على اللقطة (F-13).
    var snapshotResult = readOnly
      ? Result.fail(errors.SETTINGS_UNAVAILABLE, 'Current-day Settings are not reused for another day')
      : QueueBoardService._readBusSnapshot();
    if (readOnly) degraded.push(QueueBoardService.DEGRADED.BUS_SETTINGS_NOT_APPLICABLE);
    else if (!snapshotResult.ok) {
      degraded.push(QueueBoardService.DEGRADED.BUS_SETTINGS_UNAVAILABLE);
    }

    var context = {
      nowMs: nowMs,
      readOnly: readOnly,
      snapshot: snapshotResult.ok ? snapshotResult.data : null,
      duplicates: QueueBoardService._duplicatePhoneMap(ordered)
    };

    var entries = [];
    for (var i = 0; i < ordered.length; i++) {
      entries.push(QueueBoardService._entryFromRow(ordered[i], context));
    }

    var stats = QueueBoardService._computeStats(entries);

    // سجل التدقيق لا يُقرأ إلا عند وجود حاضرين: بلا حاضر يكون lastPresent=null
    // بالضرورة، ولا يُحسب غياب ورقة التدقيق في عيادة جديدة تدهورًا.
    if (stats.present > 0) {
      var lastResult = QueueBoardService._resolveLastPresent(entries);
      stats.lastPresent = lastResult.lastPresent;
      if (lastResult.degraded) {
        degraded.push(QueueBoardService.DEGRADED.AUDIT_READ_FAILED);
      }
    }

    return Result.ok({
      dayKey: dayKey,
      todayDayKey: todayDayKey,
      readOnly: readOnly,
      generatedAtMs: nowMs,
      boardVersion: boardVersion,
      entries: entries,
      stats: stats,
      degraded: degraded
    });
  },

  /** يوم العيادة: dayKey صالح بصيغة YYYYMMDD، أو اليوم الحالي بتوقيت العيادة. */
  _resolveDayKey: function(rawDayKey, nowMs) {
    var errors = QueueBoardService.ERRORS;

    if (rawDayKey === undefined || rawDayKey === null || rawDayKey === '') {
      var stamp = DateUtils.formatSortKey(DateUtils.fromTimestamp(nowMs));
      var current = (typeof stamp === 'string' && stamp.length >= 8) ? stamp.substring(0, 8) : '';
      if (!/^\d{8}$/.test(current)) {
        return Result.fail(errors.UNEXPECTED, 'Could not derive the clinic day from Clock.now()');
      }
      return Result.ok(current);
    }

    if (typeof rawDayKey !== 'string' || !/^\d{8}$/.test(rawDayKey)) {
      return Result.fail(errors.DAY_INVALID, 'dayKey must be a YYYYMMDD string');
    }
    var canonical = DateUtils.normalizeDate(
      rawDayKey.substring(0, 4) + '-' + rawDayKey.substring(4, 6) + '-' + rawDayKey.substring(6, 8)
    );
    if (!canonical) {
      return Result.fail(errors.DAY_INVALID, 'dayKey is not a valid date');
    }
    var today = QueueBoardService._currentDayKey(nowMs);
    var distance = QueueBoardService._dayDistance(today, rawDayKey);
    if (distance === null || Math.abs(distance) > QueueBoardService.MAX_DAY_OFFSET_DAYS) {
      return Result.fail(errors.DAY_OUT_OF_RANGE, 'Requested day is outside the permitted queue history window');
    }
    return Result.ok(rawDayKey);
  },

  /**
   * ترتيب الباص: وقت sort_key تصاعديًا (LegacySlotTimeParser)، ثم slot_id
   * تصاعديًا لكسر التعادل. صف sort_key غير قابل للتحليل لا يُسقَط بل يُوضع
   * أخيرًا. لا يعتمد الترتيب على ترتيب الصفوف في الورقة.
   */
  _orderRows: function(rows) {
    var decorated = [];
    for (var i = 0; i < rows.length; i++) {
      var ms = LegacySlotTimeParser.toComparableTime(rows[i].sort_key);
      decorated.push({
        row: rows[i],
        ms: (typeof ms === 'number' && isFinite(ms)) ? ms : null,
        id: QueueBoardService._text(rows[i].slot_id),
        index: i
      });
    }

    decorated.sort(function(a, b) {
      if (a.ms !== b.ms) {
        if (a.ms === null) return 1;
        if (b.ms === null) return -1;
        return a.ms - b.ms;
      }
      if (a.id < b.id) return -1;
      if (a.id > b.id) return 1;
      return a.index - b.index;
    });

    var ordered = [];
    for (var j = 0; j < decorated.length; j++) ordered.push(decorated[j].row);
    return ordered;
  },

  /**
   * boardVersion: أول 16 خانة من SHA-256 لمجموعة (slot_id, status, phone,
   * reserved_until_unix, calendar_event_id) مرتبة بترتيب اللوحة. كل صف يُرمَّز
   * مصفوفة JSON فلا يلتبس حدّ حقل بحقل. لا يدخل فيها اسم المريض ولا غيره.
   */
  _computeVersion: function(orderedRows, dayKey) {
    var lines = ['DAY:' + String(dayKey || '')];
    for (var i = 0; i < orderedRows.length; i++) {
      var row = orderedRows[i];
      lines.push(JSON.stringify([
        QueueBoardService._text(row.slot_id),
        QueueBoardService._text(row.status),
        QueueBoardService._text(row.phone),
        QueueBoardService._text(row.reserved_until_unix),
        QueueBoardService._text(row.calendar_event_id)
      ]));
    }
    var digest = QueueCrypto.sha256Hex(lines.join('\n'));
    if (typeof digest !== 'string' || digest.length < QueueBoardService.VERSION_LENGTH) {
      throw new Error('QueueCrypto.sha256Hex returned an unusable digest');
    }
    return digest.substring(0, QueueBoardService.VERSION_LENGTH);
  },

  // ══════════════════════════════════════════════════════════
  // الباص (لقطة Settings)
  // ══════════════════════════════════════════════════════════

  /**
   * لقطة {workStart, slotDurationMinutes} بقراءة واحدة لورقة Settings.
   * getSlotDurationInfo(row) لا تقرأ شيئًا عند تمرير الصف.
   * @returns {Result}
   */
  _readBusSnapshot: function() {
    var errors = QueueBoardService.ERRORS;
    var settingsResult = SettingsRepository.getSettingsResult();
    if (!settingsResult || !settingsResult.ok || !settingsResult.data) {
      return Result.fail(
        errors.SETTINGS_UNAVAILABLE,
        'Settings could not be read for bus numbering',
        { cause: QueueBoardService._causeOf(settingsResult) }
      );
    }

    var settingsRow = settingsResult.data;
    var workStart = settingsRow.work_start;
    var minutes = SettingsRepository.getSlotDurationInfo(settingsRow).minutes;

    // إعدادات بلا work_start صالح تعني ألا باص لأي صف: تدهور عام لا خطأ صفوف.
    if (DateUtils.normalizeTime(workStart) === null || !(minutes > 0)) {
      return Result.fail(
        errors.SETTINGS_UNAVAILABLE,
        'Settings carry no usable work_start or slot duration'
      );
    }
    return Result.ok({ workStart: workStart, slotDurationMinutes: minutes });
  },

  /** رقم الباص لصف واحد من اللقطة، أو null (لا يُسقط اللوحة أبدًا). */
  _busNumberFor: function(row, snapshot) {
    if (!snapshot) return null;
    var ms = LegacySlotTimeParser.toComparableTime(row.sort_key);
    if (typeof ms !== 'number' || !isFinite(ms)) return null;

    var result = BusNumberCalculator.fromSettingsSnapshot(DateUtils.fromTimestamp(ms), snapshot);
    if (!result || !result.ok || !result.data) return null;
    var bus = result.data.busNumber;
    return (typeof bus === 'number' && isFinite(bus)) ? bus : null;
  },

  // ══════════════════════════════════════════════════════════
  // QueueEntry
  // ══════════════════════════════════════════════════════════

  _entryFromRow: function(row, context) {
    var statuses = Config.VOCABULARY.STATUS;
    var status = row.status;
    var busNumber = QueueBoardService._busNumberFor(row, context.snapshot);
    var phoneKey = QueueBoardService._phoneKey(row.phone);

    return {
      slotId: QueueBoardService._text(row.slot_id),
      busNumber: busNumber,
      patientName: QueueBoardService._text(row.patient_name).trim(),
      phoneMasked: QueueBoardService._maskPhone(row.phone),
      status: status,
      bookingState: QueueBoardService._bookingStateOf(status),
      attendanceState: QueueBoardService._attendanceStateOf(status),
      bk: QueueBookingToken.compute(row),
      flags: {
        hasCalendarEvent: QueueBoardService._text(row.calendar_event_id).trim() !== '',
        reservedStale: QueueBoardService._isReservedStale(row, context.nowMs),
        busUnavailable: busNumber === null && context.readOnly !== true,
        // يُحسب للصفوف CONFIRMED وحدها: أكثر من صف CONFIRMED لهاتف واحد في اليوم.
        duplicatePhone: status === statuses.CONFIRMED && phoneKey !== '' &&
          context.duplicates[phoneKey] === true
      }
    };
  },

  _bookingStateOf: function(status) {
    return status === Config.VOCABULARY.STATUS.RESERVED
      ? QueueBoardService.BOOKING_STATE.PENDING
      : QueueBoardService.BOOKING_STATE.BOOKED;
  },

  _attendanceStateOf: function(status) {
    var statuses = Config.VOCABULARY.STATUS;
    var states = QueueBoardService.ATTENDANCE_STATE;
    if (status === statuses.CONFIRMED) return states.AWAITING;
    if (status === statuses.COMPLETED) return states.PRESENT;
    if (status === statuses.NO_SHOW) return states.NO_SHOW;
    return states.NONE;
  },

  /**
   * RESERVED وreserved_until_unix أقدم من الآن (F-11). غياب مهلة صالحة يُعدّ
   * منتهيًا (فشل ظاهر): تنظيف المهلات يتخطى صفًا بمهلة غير صالحة فلا ينظّفه أبدًا.
   */
  _isReservedStale: function(row, nowMs) {
    if (row.status !== Config.VOCABULARY.STATUS.RESERVED) return false;
    var until = Number(row.reserved_until_unix);
    if (!isFinite(until) || until <= 0) return true;
    return until < nowMs;
  },

  /** هواتف CONFIRMED المتكررة في اليوم: { <أرقام الهاتف>: true }. */
  _duplicatePhoneMap: function(rows) {
    var confirmed = Config.VOCABULARY.STATUS.CONFIRMED;
    var counts = {};
    var duplicates = {};
    for (var i = 0; i < rows.length; i++) {
      if (rows[i].status !== confirmed) continue;
      var key = QueueBoardService._phoneKey(rows[i].phone);
      if (key === '') continue;
      counts[key] = (counts[key] || 0) + 1;
      if (counts[key] > 1) duplicates[key] = true;
    }
    return duplicates;
  },

  _phoneKey: function(phone) {
    return QueueBoardService._text(phone).replace(/\D+/g, '');
  },

  /** آخر أرقام فقط (يغذي البحث المحلي)؛ ما قصر عن ذلك يُقنَّع كله. */
  _maskPhone: function(phone) {
    var digits = QueueBoardService._phoneKey(phone);
    var visible = QueueBoardService.PHONE_VISIBLE_DIGITS;
    if (digits === '') return '';
    if (digits.length <= visible) return new Array(digits.length + 1).join('*');
    return new Array(digits.length - visible + 1).join('*') + digits.substring(digits.length - visible);
  },

  // ══════════════════════════════════════════════════════════
  // الإحصائيات وآخر حاضر
  // ══════════════════════════════════════════════════════════

  /** total = CONFIRMED + COMPLETED + NO_SHOW؛ incomplete = RESERVED. */
  _computeStats: function(entries) {
    var statuses = Config.VOCABULARY.STATUS;
    var stats = { total: 0, awaiting: 0, present: 0, noShow: 0, incomplete: 0, lastPresent: null };
    for (var i = 0; i < entries.length; i++) {
      var status = entries[i].status;
      if (status === statuses.RESERVED) {
        stats.incomplete += 1;
      } else if (status === statuses.CONFIRMED) {
        stats.awaiting += 1;
        stats.total += 1;
      } else if (status === statuses.COMPLETED) {
        stats.present += 1;
        stats.total += 1;
      } else if (status === statuses.NO_SHOW) {
        stats.noShow += 1;
        stats.total += 1;
      }
    }
    return stats;
  },

  /**
   * أحدث صف APPLIED بـ to_status=COMPLETED في ATTENDANCE_AUDIT لموعد COMPLETED
   * من هذا اليوم، بالطابع الزمني (والتعادل بترتيب الإلحاق). أي مرشح بطابع
   * زمني غير صالح يمنع الجزم بالأحدث فيُعاد null مع تدهور (فشل مغلق).
   *
   * @returns {{lastPresent: (Object|null), degraded: boolean}}
   */
  _resolveLastPresent: function(entries) {
    var completed = Config.VOCABULARY.STATUS.COMPLETED;
    var applied = QueueBoardService.AUDIT_OUTCOME_APPLIED;

    var auditResult = AttendanceAuditReadRepository.readAll();
    if (!auditResult || !auditResult.ok ||
        Object.prototype.toString.call(auditResult.data) !== '[object Array]') {
      return { lastPresent: null, degraded: true };
    }

    var present = {};
    for (var e = 0; e < entries.length; e++) {
      if (entries[e].status === completed) present[entries[e].slotId] = entries[e];
    }

    var rows = auditResult.data;
    var best = null;
    var bestMs = null;
    var bestOrder = -1;
    var unusable = false;

    for (var i = 0; i < rows.length; i++) {
      var audit = rows[i];
      if (audit.outcome !== applied || audit.to_status !== completed) continue;

      var slotId = QueueBoardService._text(audit.slot_id);
      if (!Object.prototype.hasOwnProperty.call(present, slotId)) continue;

      var ms = DateUtils.toEpochMs(audit.timestamp);
      if (ms === null) {
        unusable = true;
        continue;
      }

      var order = Number(audit._rowNumber);
      if (!isFinite(order)) order = i;
      if (best === null || ms > bestMs || (ms === bestMs && order > bestOrder)) {
        best = present[slotId];
        bestMs = ms;
        bestOrder = order;
      }
    }

    if (unusable) return { lastPresent: null, degraded: true };
    if (best === null) return { lastPresent: null, degraded: false };
    return {
      lastPresent: { slotId: best.slotId, busNumber: best.busNumber, atMs: bestMs },
      degraded: false
    };
  },

  // ══════════════════════════════════════════════════════════
  // مساعدات داخلية
  // ══════════════════════════════════════════════════════════

  _isBoardStatus: function(status) {
    var statuses = Config.VOCABULARY.STATUS;
    return status === statuses.RESERVED ||
      status === statuses.CONFIRMED ||
      status === statuses.COMPLETED ||
      status === statuses.NO_SHOW;
  },

  /**
   * Required identity/validity fields for a board appointment.
   * patient_name and calendar_event_id remain optional: neither is used as
   * the booking's unique identity, and missing Calendar correlation is an
   * explicitly surfaced operational condition.
   */
  _isValidBoardRow: function(row) {
    if (!row || typeof row !== 'object' ||
        QueueBoardService._text(row.slot_id).trim() === '' ||
        !QueueBoardService._isBoardStatus(row.status) ||
        QueueBoardService._text(row.phone).trim() === '') return false;

    var key = QueueBoardService._text(row.sort_key);
    if (!/^\d{12}$/.test(key)) return false;
    var date = key.substring(0, 8);
    var time = key.substring(8, 10) + ':' + key.substring(10, 12);
    var normalizedDate = DateUtils.normalizeDate(
      date.substring(0, 4) + '-' + date.substring(4, 6) + '-' + date.substring(6, 8)
    );
    return !!normalizedDate && DateUtils.normalizeTime(time) !== null;
  },

  /**
   * Fail closed for malformed appointment candidates. Known non-board states
   * (FREE/CANCELLED/EXPIRED) are intentionally ignored; unknown states assigned
   * to the requested day are not silently filtered out.
   */
  _validateBoardRows: function(rows, dayKey) {
    var knownStatuses = Config.VOCABULARY.STATUS;
    var knownValues = Object.keys(knownStatuses).map(function(key) { return knownStatuses[key]; });
    var selected = [];
    var seen = Object.create(null);

    for (var i = 0; i < rows.length; i++) {
      var row = rows[i];
      if (!row || typeof row !== 'object') {
        return Result.fail(QueueBoardService.ERRORS.ENTRY_ROW_INVALID,
          'An Availability row required by the queue board is malformed',
          { reason: 'ROW_SHAPE_INVALID' });
      }

      var rowDay = QueueBoardService._dayOfSortKey(row.sort_key);
      var boardStatus = QueueBoardService._isBoardStatus(row.status);
      var knownStatus = knownValues.indexOf(row.status) !== -1;

      if (!knownStatus) {
        if (rowDay === dayKey || rowDay === '') {
          return Result.fail(QueueBoardService.ERRORS.ENTRY_ROW_INVALID,
            'An Availability row for the requested clinic day has an unknown status',
            { reason: 'STATUS_INVALID' });
        }
        continue;
      }
      if (!boardStatus) continue;

      // Validate the date component before excluding another day. An active
      // appointment with no trustworthy day cannot safely be treated as old.
      var dateText = rowDay;
      var normalizedDate = /^\d{8}$/.test(dateText)
        ? DateUtils.normalizeDate(dateText.substring(0, 4) + '-' + dateText.substring(4, 6) + '-' + dateText.substring(6, 8))
        : null;
      if (!normalizedDate) {
        return Result.fail(QueueBoardService.ERRORS.ENTRY_ROW_INVALID,
          'An Availability appointment row has no trustworthy clinic date',
          { reason: 'DAY_INVALID' });
      }
      if (rowDay !== dayKey) continue;

      if (!QueueBoardService._isValidBoardRow(row)) {
        return Result.fail(QueueBoardService.ERRORS.ENTRY_ROW_INVALID,
          'An Availability appointment row is missing required identity or time data',
          { reason: 'BOARD_ROW_INVALID' });
      }

      var slotId = QueueBoardService._text(row.slot_id).trim();
      if (Object.prototype.hasOwnProperty.call(seen, slotId)) {
        return Result.fail(QueueBoardService.ERRORS.ENTRY_ROW_INVALID,
          'Availability contains duplicate slot identity for the requested clinic day',
          { reason: 'DUPLICATE_SLOT_ID' });
      }
      seen[slotId] = true;
      selected.push(row);
    }
    return Result.ok(selected);
  },

  /** أول 8 خانات من sort_key (YYYYMMDD)، سواء قُرئ نصًا أو رقمًا. */
  _currentDayKey: function(nowMs) {
    var stamp = DateUtils.formatSortKey(DateUtils.fromTimestamp(nowMs));
    return (typeof stamp === 'string' && /^\d{8}/.test(stamp)) ? stamp.substring(0, 8) : '';
  },

  _dayDistance: function(fromDayKey, toDayKey) {
    if (!/^\d{8}$/.test(fromDayKey) || !/^\d{8}$/.test(toDayKey)) return null;
    var from = Date.UTC(+fromDayKey.slice(0,4), +fromDayKey.slice(4,6)-1, +fromDayKey.slice(6,8));
    var to = Date.UTC(+toDayKey.slice(0,4), +toDayKey.slice(4,6)-1, +toDayKey.slice(6,8));
    return Math.round((to - from) / 86400000);
  },

  _dayOfSortKey: function(sortKey) {
    if (sortKey === null || sortKey === undefined) return '';
    return String(sortKey).substring(0, 8);
  },

  _nowMs: function() {
    var now = Clock.now();
    var ms = (now && typeof now.getTime === 'function') ? now.getTime() : NaN;
    if (typeof ms !== 'number' || !isFinite(ms)) {
      throw new Error('Clock.now() returned an invalid instant');
    }
    return ms;
  },

  _text: function(value) {
    return (value === null || value === undefined) ? '' : String(value);
  },

  /** سبب فشل مصدر بلا تتبّع مكدّس (يكفي للتشخيص في طبقة الدخول). */
  _causeOf: function(result) {
    if (!result || !result.error) return null;
    return { code: result.error.code, message: result.error.message };
  },

  _unexpected: function(error) {
    var message = (error && error.message) ? String(error.message) : String(error);
    return Result.fail(
      QueueBoardService.ERRORS.UNEXPECTED,
      'Queue board operation failed unexpectedly',
      { message: message.substring(0, 200) }
    );
  }
};
