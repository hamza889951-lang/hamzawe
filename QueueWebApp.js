/**
 * ═══════════════════════════════════════
 * CONTRACT — QueueWebApp (QM-1 / الحزمة P5)
 * ═══════════════════════════════════════
 * HAMZAWE-QM1-QUEUE-MANAGEMENT-v1 — §6.4 (واجهة الخادم API1-QM v1)،
 * §6.5 (نموذج الأمان)، §7.2 (التواقيع)، §7.4 (بطاقة P5).
 *
 * طبقة Entry: نقطة الدخول الوحيدة لواجهة الطابور. لا منطق أعمال هنا: كل قرار
 * في خدمة أدنى (QueueAccessService للوصول، QueueBoardService للوحة،
 * AttendanceService للتسجيل). وظيفة هذا الملف أربعة أشياء فقط:
 *   1) البوابة: doGet يعيد صفحة QueueUI أو نصًا محايدًا.
 *   2) التحقق من الرمز قبل أي خدمة، وبناء سياق الحضور في الخادم.
 *   3) تحويل كل Result إلى مغلّف JSON بسيط وفق جدول §6.4.
 *   4) حجب كل ما لا يجوز خروجه: التتبّع المكدّس والأسرار وdetails الخام.
 *
 * يضمن:
 * - doGet(e): يعيد صفحة QueueUI فقط إذا نجحت QueueAccessService.verifyEntry
 *   (علم QUEUE_UI_ENABLED ومفتاح k بمقارنة ثابتة الزمن). أي رفض ⇒ نص محايد
 *   واحد بعينه لا يكشف أي بوابة فشلت، ولا يُنشأ HtmlOutput، ولا يُكتب شيء في
 *   أي سجل (حتى لا يُغرق متطفّلٌ بلا مفتاح ورقةَ السجل). الصفحة بعنوان
 *   وmeta viewport وبلا أي تضمين خارجي (لا ALLOWALL ولا قوالب).
 * - الدوال العامة QUEUE_login وQUEUE_getBoard وQUEUE_mark وQUEUE_revealPhone
 *   ودوال المالك QUEUE_owner*: تعيد دائمًا مغلّفًا بسيطًا قابلًا للتسلسل
 *     نجاح: { ok: true, data, serverNowMs }
 *     فشل:  { ok: false, code, message, retryable[, retryAfterSec] }
 *   ولا تعيد كائن Result ولا details ولا تتبّعًا مكدّسًا، ولا ترمي أبدًا.
 * - الرمز يُتحقق منه قبل أي خدمة (QueueAccessService.verifyToken: علم التفعيل
 *   ثم التوقيع ثم الانتهاء ثم EPOCH ثم المشغّل). ما قبله لا يُستدعى شيء.
 * - الهوية من الرمز وحده: سياق الحضور يُبنى هنا من (1) operatorId الذي أعادته
 *   verifyToken، (2) المشغّلات المفعّلة من QueueOperatorRepository، (3) slotId
 *   وbk وclientRequestId من الطلب بعد التحقق من الشكل. أي هوية أو صلاحية
 *   أخرى يرسلها العميل تُتجاهل حرفيًا (لا تُنسخ ولا تُفحص).
 * - دوال المالك تفشل بـ ONLY_OWNER قبل أي خدمة إن لم يكن
 *   QueueOwnerContext.isOwnerContext() صحيحًا (تتكرر الحراسة في
 *   QueueAccessService عمدًا: فشل مغلق عند الحدّ العام).
 * - رمز غير معروف أو استثناء أو شكل رد غير متوقع ⇒ QUEUE_INTERNAL_ERROR،
 *   وتُكتب في SYSTEM_LOG سطر تشخيص واحد منقّح (رمز + نص أولي مقصوص) بلا
 *   مكدّس ولا أسرار. فشل التسجيل نفسه لا يغيّر الرد.
 *
 * لا يضمن / لا يفعل:
 * - لا منطق أعمال، ولا Sheets ولا تقويم ولا شبكة ولا قفل ولا خصائص هنا.
 * - لا مساس بنقطة الدخول POST ولا ببوابة واتساب القائمة (QM-38).
 * - لا تسجيل للنجاح ولا لرفض البوابة أو الرمز (أرقام قابلة للإغراق).
 * - مصدر الوقت الوحيد Clock.now() (CAS-009).
 *
 * ملاحظات الأسماء: رموز الجدول تُكتب بالتهجئة الفعلية في الكود (نص عقد PDF
 * يعكس ترتيب كلمات الرموز ذات الشرطة السفلية داخل الفقرات العربية):
 * QUEUE_INTERNAL_ERROR لا ERROR_INTERNAL_QUEUE، وINVALID_TRANSITION.
 *
 * السطح العام لـ google.script.run: الدوال أسفل الملف فقط (doGet و10 دوال
 * QUEUE_*). كل مساعد داخل الكائن QueueWebApp فلا يُستدعى من العميل.
 *
 * ترتيب التحميل (clasp أبجدي): الملف يحوي ثوابت وكائنًا ودوال فقط؛ لا يُقرأ
 * أي ملف آخر عند التحميل، وكل الاعتماديات تُحَل وقت الاستدعاء.
 *
 * DEPENDENCIES (وقت الاستدعاء)
 *   Result, Clock, LogRepository, HtmlService, ContentService,
 *   QueueAccessService, QueueBoardService, QueueOperatorRepository,
 *   QueueOwnerContext, AttendanceService (markCompletedBySlot/markNoShowBySlot — P4).
 */
const QueueWebApp = {

  PAGE_FILE: 'QueueUI',
  PAGE_TITLE: 'طابور المراجعين',
  VIEWPORT: 'width=device-width, initial-scale=1',
  NEUTRAL_TEXT: 'Not found',

  DECISIONS: { MARK_COMPLETED: 'MARK_COMPLETED', MARK_NO_SHOW: 'MARK_NO_SHOW' },

  OPERATOR_ID_PATTERN: /^queue:[a-z0-9_-]{2,20}$/,
  OPERATOR_PREFIX: 'queue:',
  MAX_ID_LENGTH: 128,
  REQUEST_ID_PATTERN: /^[A-Za-z0-9._:-]{1,64}$/,
  MAX_RETRY_AFTER_SEC: 86400,
  MAX_DIAGNOSTIC_LENGTH: 160,

  CODES: {
    INTERNAL: 'QUEUE_INTERNAL_ERROR',
    ONLY_OWNER: 'ONLY_OWNER',
    DECISION_INVALID: 'ATTENDANCE_DECISION_INVALID',
    SLOT_CONTEXT_INVALID: 'ATTENDANCE_SLOT_CONTEXT_INVALID',
    LOGIN_LOCKED: 'QUEUE_LOGIN_LOCKED'
  },

  // جدول §6.4 — المصدر الوحيد لنصوص الأخطاء التي يراها المستخدم.
  MESSAGES: {
    QUEUE_DISABLED: { message: 'الخدمة متوقفة حاليًا. راجع المشرف.', retryable: false },
    QUEUE_LOGIN_FAILED: { message: 'بيانات الدخول غير صحيحة.', retryable: false },
    QUEUE_LOGIN_LOCKED: { message: 'تم إيقاف الدخول مؤقتًا. حاول بعد قليل.', retryable: false },
    QUEUE_TOKEN_INVALID: { message: 'انتهت الجلسة. سجّل الدخول من جديد.', retryable: false },
    QUEUE_TOKEN_EXPIRED: { message: 'انتهت الجلسة. سجّل الدخول من جديد.', retryable: false },
    QUEUE_BOARD_READ_FAILED: { message: 'تعذّر تحميل القائمة. أعد المحاولة.', retryable: true },
    QUEUE_DAY_INVALID: { message: 'تاريخ غير صالح.', retryable: false },
    QUEUE_DAY_OUT_OF_RANGE: { message: 'اليوم المطلوب خارج نطاق العرض المسموح.', retryable: false },
    QUEUE_ENTRY_ROW_INVALID: { message: 'تعذّر التحقق من بيانات أحد المواعيد. راجع المشرف.', retryable: false },
    ATTENDANCE_BOOKING_CHANGED: { message: 'تغيّر هذا الحجز. تم تحديث القائمة.', retryable: false },
    INVALID_TRANSITION: { message: 'سُجّل قرار نهائي مختلف لهذا المراجع مسبقًا.', retryable: false },
    ATTENDANCE_BLOCKED_BY_LIFECYCLE: {
      message: 'هناك طلب إلغاء أو تغيير قيد التنفيذ لهذا المراجع. انتظر ثم أعد المحاولة.',
      retryable: true
    },
    ATTENDANCE_LIFECYCLE_CHECK_FAILED: { message: 'تعذّر التحقق من حالة الطلب. أعد المحاولة.', retryable: true },
    ATTENDANCE_WRITE_NOT_CONFIRMED: {
      message: 'لم يتأكد الحفظ. تحقّق من الحالة قبل المحاولة مجددًا.',
      retryable: false
    },
    LOCK_TIMEOUT: { message: 'النظام مشغول لحظيًا. أعد المحاولة.', retryable: true },
    ATTENDANCE_OPERATOR_UNAUTHORIZED: { message: 'غير مصرّح لك بهذا الإجراء.', retryable: false },
    ATTENDANCE_TRUST_POLICY_UNCONFIGURED: { message: 'لم تُضبط صلاحيات التسجيل. راجع المشرف.', retryable: false },
    ATTENDANCE_SLOT_CONTEXT_INVALID: { message: 'طلب غير صالح.', retryable: false },
    ATTENDANCE_DECISION_INVALID: { message: 'طلب غير صالح.', retryable: false },
    ONLY_OWNER: { message: 'هذه الوظيفة للمالك فقط.', retryable: false },
    QUEUE_INTERNAL_ERROR: { message: 'حدث خطأ غير متوقع. أعد المحاولة.', retryable: true }
  },

  // رموز خاصة بدوال المالك (تعدّدها QueueAccessService). لا تظهر لغير المالك:
  // تُمرَّر فقط من دوال QUEUE_owner*، وفي غيرها تتحول إلى QUEUE_INTERNAL_ERROR.
  OWNER_MESSAGES: {
    QUEUE_NOT_CONFIGURED: { message: 'لم تُهيّأ الواجهة بعد. شغّل QUEUE_ownerInit أولًا.', retryable: false },
    QUEUE_OPERATOR_ID_INVALID: { message: 'معرّف المشغّل غير صالح.', retryable: false },
    QUEUE_OPERATOR_LABEL_INVALID: { message: 'اسم المشغّل غير صالح.', retryable: false },
    QUEUE_PIN_INVALID: { message: 'رمز PIN غير صالح.', retryable: false },
    QUEUE_ARGUMENT_INVALID: { message: 'مدخل غير صالح.', retryable: false },
    QUEUE_OPERATOR_NOT_FOUND: { message: 'المشغّل غير موجود.', retryable: false },
    QUEUE_OPERATORS_STORAGE_FULL: { message: 'مساحة تخزين المشغّلين ممتلئة.', retryable: false }
  },

  // ══════════════════════════════════════════════════════════
  // البوابة (doGet)
  // ══════════════════════════════════════════════════════════

  /**
   * @param {Object} e - حدث doGet؛ المعامل k وحده يُقرأ منه
   * @returns {HtmlOutput|TextOutput}
   */
  serve: function(e) {
    var gateOpen = false;
    try {
      var k = (e && e.parameter && typeof e.parameter.k === 'string') ? e.parameter.k : '';
      var gate = QueueAccessService.verifyEntry(k);
      gateOpen = !!(gate && gate.ok === true);
    } catch (error) {
      gateOpen = false;
    }
    // رفض البوابة: نص واحد بعينه، بلا HtmlOutput وبلا سجل.
    if (!gateOpen) return QueueWebApp._neutralPage();

    try {
      var output = HtmlService.createHtmlOutputFromFile(QueueWebApp.PAGE_FILE);
      output.setTitle(QueueWebApp.PAGE_TITLE);
      output.addMetaTag('viewport', QueueWebApp.VIEWPORT);
      return output;
    } catch (error2) {
      // الزائر هنا يحمل المفتاح الصحيح: التشخيص مأمون الحجم.
      QueueWebApp._diagnose('QUEUE_doGet', 'PAGE_UNAVAILABLE', '');
      return QueueWebApp._neutralPage();
    }
  },

  // ══════════════════════════════════════════════════════════
  // الدوال العامة (غير المالك)
  // ══════════════════════════════════════════════════════════

  login: function(operatorId, pin) {
    return QueueWebApp._run('QUEUE_login', false, function() {
      return QueueAccessService.login(operatorId, pin);
    }, [pin]);
  },

  getBoard: function(token, dayKey, sinceVersion) {
    return QueueWebApp._run('QUEUE_getBoard', false, function() {
      var session = QueueAccessService.verifyToken(token);
      if (!session || session.ok !== true) return session;
      return QueueBoardService.getBoard({ dayKey: dayKey, sinceVersion: sinceVersion });
    }, [token]);
  },

  revealPhone: function(token, slotId, bk) {
    return QueueWebApp._run('QUEUE_revealPhone', false, function() {
      var session = QueueAccessService.verifyToken(token);
      if (!session || session.ok !== true) return session;
      return QueueBoardService.revealPhone(slotId, bk);
    }, [token]);
  },

  /**
   * تسجيل حضور/عدم حضور. الترتيب: الرمز ← القرار ← شكل slotId وbk ← المشغّلات
   * المفعّلة ← الخدمة ← تحويل الصف الطازج إلى QueueEntry.
   */
  mark: function(token, req) {
    return QueueWebApp._run('QUEUE_mark', false, function() {
      var S = QueueWebApp;

      var session = QueueAccessService.verifyToken(token);
      if (!session || session.ok !== true) return session;

      var operatorId = session.data ? session.data.operatorId : null;
      if (typeof operatorId !== 'string' || !S.OPERATOR_ID_PATTERN.test(operatorId)) {
        return Result.fail(S.CODES.INTERNAL, 'Verified session carries no usable operator id', 'OPERATOR_ID_SHAPE');
      }

      // يُقرأ من الطلب أربعة حقول فقط؛ كل ما عداها يُتجاهل.
      var request = (req !== null && typeof req === 'object' && !Array.isArray(req)) ? req : {};

      var decision = request.decision;
      if (decision !== S.DECISIONS.MARK_COMPLETED && decision !== S.DECISIONS.MARK_NO_SHOW) {
        return Result.fail(S.CODES.DECISION_INVALID, 'decision must be MARK_COMPLETED or MARK_NO_SHOW');
      }
      if (!S._isIdText(request.slotId) || !S._isIdText(request.bk)) {
        return Result.fail(S.CODES.SLOT_CONTEXT_INVALID, 'slotId and bk are required');
      }

      var dayGuard = QueueBoardService.assertCurrentDay(request.slotId);
      if (!dayGuard || dayGuard.ok !== true) return dayGuard;

      var operators = QueueOperatorRepository.listOperators();
      if (!operators || operators.ok !== true || Object.prototype.toString.call(operators.data) !== '[object Array]') {
        return operators && operators.ok === false
          ? operators
          : Result.fail(S.CODES.INTERNAL, 'Operators list is unavailable', 'OPERATORS_SHAPE');
      }
      var trusted = [];
      for (var i = 0; i < operators.data.length; i++) {
        var op = operators.data[i];
        if (op && op.enabled === true && typeof op.id === 'string') trusted.push(S.OPERATOR_PREFIX + op.id);
      }

      var context = {
        operator: { operatorId: operatorId },
        deployment: { trustedQueueOperators: trusted },
        slot: { slotId: request.slotId, bk: request.bk },
        request: { clientRequestId: S._requestId(request.clientRequestId) }
      };

      var marked = decision === S.DECISIONS.MARK_COMPLETED
        ? AttendanceService.markCompletedBySlot(context)
        : AttendanceService.markNoShowBySlot(context);
      if (!marked || marked.ok !== true) return marked;

      var outcome = marked.data || {};
      var entryResult = QueueBoardService.toEntry(outcome.entry);
      if (!entryResult || entryResult.ok !== true) {
        // الكتابة نجحت لكن بطاقتها تعذّر بناؤها: تتحقق الواجهة من اللوحة (QM-46).
        return Result.fail(S.CODES.INTERNAL, 'Entry conversion failed after a successful mark', 'ENTRY_CONVERSION_FAILED');
      }

      return Result.ok({
        status: (typeof outcome.status === 'string') ? outcome.status : entryResult.data.status,
        applied: outcome.applied === true,
        alreadyApplied: outcome.alreadyApplied === true,
        // غياب العلم يُعامَل false: التحذير «السجل يحتاج مراجعة» أسلم من إخفائه.
        auditRecorded: outcome.auditRecorded === true,
        entry: entryResult.data
      });
    }, [token]);
  },

  // ══════════════════════════════════════════════════════════
  // دوال المالك
  // ══════════════════════════════════════════════════════════

  ownerInit: function() {
    return QueueWebApp._owner('QUEUE_ownerInit', function() {
      return QueueAccessService.ownerInit();
    });
  },

  ownerSetOperator: function(id, label, pin) {
    return QueueWebApp._owner('QUEUE_ownerSetOperator', function() {
      return QueueAccessService.ownerSetOperator(id, label, pin);
    }, [pin]);
  },

  ownerDisableOperator: function(id) {
    return QueueWebApp._owner('QUEUE_ownerDisableOperator', function() {
      return QueueAccessService.ownerDisableOperator(id);
    });
  },

  ownerSetEnabled: function(flag) {
    return QueueWebApp._owner('QUEUE_ownerSetEnabled', function() {
      return QueueAccessService.ownerSetEnabled(flag);
    });
  },

  ownerRevokeSessions: function() {
    return QueueWebApp._owner('QUEUE_ownerRevokeSessions', function() {
      return QueueAccessService.ownerRevokeSessions();
    });
  },

  ownerStatus: function() {
    return QueueWebApp._owner('QUEUE_ownerStatus', function() {
      return QueueAccessService.ownerStatus();
    });
  },

  // ══════════════════════════════════════════════════════════
  // المغلّف (Result → JSON بسيط)
  // ══════════════════════════════════════════════════════════

  /** تنفّذ fn وتحوّل نتيجتها (أو استثناءها) إلى مغلّف؛ لا ترمي أبدًا. */
  _run: function(command, isOwnerFunction, fn, secrets) {
    var result;
    try {
      result = fn();
    } catch (error) {
      result = Result.fail(QueueWebApp.CODES.INTERNAL, 'Unexpected exception', error);
    }
    return QueueWebApp._respond(command, result, isOwnerFunction, secrets);
  },

  /** حراسة المالك عند الحدّ العام قبل أي خدمة. */
  _owner: function(command, call, secrets) {
    return QueueWebApp._run(command, true, function() {
      var isOwner = false;
      try {
        isOwner = QueueOwnerContext.isOwnerContext() === true;
      } catch (error) {
        isOwner = false;
      }
      if (!isOwner) {
        return Result.fail(QueueWebApp.CODES.ONLY_OWNER, 'Owner functions are restricted to the script owner');
      }
      return call();
    }, secrets);
  },

  _respond: function(command, result, isOwnerFunction, secrets) {
    var S = QueueWebApp;
    try {
      if (result && result.ok === true) {
        return {
          ok: true,
          data: S._plain(result.data),
          serverNowMs: Clock.now().getTime()
        };
      }

      var failure = (result && result.error && typeof result.error === 'object') ? result.error : null;
      var code = (failure && typeof failure.code === 'string') ? failure.code : '';
      var row = S._rowFor(code, isOwnerFunction);

      if (row !== null) {
        // رمز الخطأ الداخلي المعلَن من الطبقات الأدنى يُشخَّص أيضًا (بلا أسرار).
        if (code === S.CODES.INTERNAL) {
          // علامة داخلية صريحة (مثل ENTRY_CONVERSION_FAILED) تصير هي source؛ وإلا يبقى النص المقصوص detail.
          var marker = (typeof failure.details === 'string' && /^[A-Z0-9_]{3,64}$/.test(failure.details)) ? failure.details : '';
          // Never log arbitrary details from a service failure: they may contain patient data.
          S._diagnose(command, marker !== '' ? marker : code, '', secrets);
        }
        return S._failure(code, row, code === S.CODES.LOGIN_LOCKED ? S._retryAfter(failure.details) : null);
      }

      // رمز غير مذكور في الجدول، أو رد بلا بنية Result.
      // Unknown failures are deliberately code-only in diagnostics; details/messages are untrusted.
      S._diagnose(command, code || 'UNKNOWN_SHAPE', '', secrets);
      return S._internalFailure();
    } catch (error) {
      S._diagnose(command, 'ENVELOPE_FAILED', '', secrets);
      return S._internalFailure();
    }
  },

  _failure: function(code, row, retryAfterSec) {
    var envelope = { ok: false, code: code, message: row.message, retryable: row.retryable === true };
    if (retryAfterSec !== null) envelope.retryAfterSec = retryAfterSec;
    return envelope;
  },

  _internalFailure: function() {
    var code = QueueWebApp.CODES.INTERNAL;
    return QueueWebApp._failure(code, QueueWebApp.MESSAGES[code], null);
  },

  _rowFor: function(code, isOwnerFunction) {
    var S = QueueWebApp;
    var has = Object.prototype.hasOwnProperty;
    if (has.call(S.MESSAGES, code)) return S.MESSAGES[code];
    if (isOwnerFunction === true && has.call(S.OWNER_MESSAGES, code)) return S.OWNER_MESSAGES[code];
    return null;
  },

  _retryAfter: function(details) {
    var seconds = (details && typeof details === 'object') ? details.retryAfterSec : null;
    if (typeof seconds !== 'number' || !isFinite(seconds) || seconds < 1) return null;
    return Math.min(Math.ceil(seconds), QueueWebApp.MAX_RETRY_AFTER_SEC);
  },

  /** نسخة JSON خالصة (لا Date ولا undefined ولا مراجع دائرية). */
  _plain: function(value) {
    return (value === undefined || value === null) ? null : JSON.parse(JSON.stringify(value));
  },

  _neutralPage: function() {
    return ContentService.createTextOutput(QueueWebApp.NEUTRAL_TEXT);
  },

  // ══════════════════════════════════════════════════════════
  // مدخلات الطلب
  // ══════════════════════════════════════════════════════════

  _isIdText: function(value) {
    return typeof value === 'string' && value.trim() !== '' && value.length <= QueueWebApp.MAX_ID_LENGTH;
  },

  /** clientRequestId للتشخيص فقط: شكل ضيق أو يُهمل (لا يُرفض الطلب بسببه). */
  _requestId: function(value) {
    return (typeof value === 'string' && QueueWebApp.REQUEST_ID_PATTERN.test(value)) ? value : '';
  },

  // ══════════════════════════════════════════════════════════
  // التشخيص (SYSTEM_LOG) — منقّح وأفضل جهد
  // ══════════════════════════════════════════════════════════

  _diagnose: function(command, sourceCode, detail, secrets) {
    try {
      LogRepository.write({
        timestamp: Clock.now(),
        command: command,
        phone: '',
        slotId: '',
        stage: 'END',
        success: false,
        durationMs: null,
        error: JSON.stringify({
          reason: QueueWebApp.CODES.INTERNAL,
          source: QueueWebApp._safeCode(sourceCode),
          detail: QueueWebApp._scrub(detail, secrets)
        })
      });
    } catch (error) {
      // التسجيل أفضل جهد: فشله لا يغيّر الرد ولا يكشف شيئًا.
    }
  },

  _safeCode: function(code) {
    return (typeof code === 'string' && /^[A-Za-z0-9_]{1,64}$/.test(code)) ? code : 'UNSAFE_CODE';
  },

  /**
   * سطر واحد قصير بلا مكدّس ولا ما يشبه رمزًا أو مفتاحًا أو بريدًا أو رقم هاتف.
   * يقبل نصًا أو كائنًا فيه message (مثل Error)؛ أي شيء آخر ⇒ ''.
   */
  _scrub: function(value, secrets) {
    var text = '';
    if (typeof value === 'string') {
      text = value;
    } else if (value && typeof value === 'object' && typeof value.message === 'string') {
      text = value.message;
    } else if (value && typeof value === 'object' && typeof value.name === 'string') {
      text = value.name;
    }
    // الأسرار المعروفة (PIN/رمز الجلسة المستلمان في هذا الاستدعاء) تُحذف حرفيًا أولًا.
    if (Object.prototype.toString.call(secrets) === '[object Array]') {
      for (var i = 0; i < secrets.length; i++) {
        if (typeof secrets[i] === 'string' && secrets[i].length >= 3) text = text.split(secrets[i]).join('[redacted]');
      }
    }
    text = text.split(/\r?\n/)[0];
    text = text.replace(/[\u0000-\u001f\u007f]/g, ' ');
    text = text.replace(/\s+at\s+\S+.*$/, '');
    text = text.replace(/[^\s@]+@[^\s@]+\.[^\s@]+/g, '[redacted]');
    text = text.replace(/[A-Za-z0-9_\-+\/=.]{20,}/g, '[redacted]');
    text = text.replace(/\d{6,}/g, '[redacted]');
    return text.substring(0, QueueWebApp.MAX_DIAGNOSTIC_LENGTH);
  }
};

// ══════════════════════════════════════════════════════════
// السطح العام (google.script.run + نشر الويب). أسطر تفويض فقط.
// ══════════════════════════════════════════════════════════

function doGet(e) {
  return QueueWebApp.serve(e);
}

function QUEUE_login(operatorId, pin) {
  return QueueWebApp.login(operatorId, pin);
}

function QUEUE_getBoard(token, dayKey, sinceVersion) {
  return QueueWebApp.getBoard(token, dayKey, sinceVersion);
}

function QUEUE_mark(token, req) {
  return QueueWebApp.mark(token, req);
}

function QUEUE_revealPhone(token, slotId, bk) {
  return QueueWebApp.revealPhone(token, slotId, bk);
}

function QUEUE_ownerInit() {
  return QueueWebApp.ownerInit();
}

function QUEUE_ownerSetOperator(id, label, pin) {
  return QueueWebApp.ownerSetOperator(id, label, pin);
}

function QUEUE_ownerDisableOperator(id) {
  return QueueWebApp.ownerDisableOperator(id);
}

function QUEUE_ownerSetEnabled(flag) {
  return QueueWebApp.ownerSetEnabled(flag);
}

function QUEUE_ownerRevokeSessions() {
  return QueueWebApp.ownerRevokeSessions();
}

function QUEUE_ownerStatus() {
  return QueueWebApp.ownerStatus();
}
