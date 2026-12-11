/**
 * ═══════════════════════════════════════
 * CONTRACT — QueueAccessService
 * ═══════════════════════════════════════
 * QM-1 / P2 — طبقة الوصول إلى واجهة إدارة الطابور (Application).
 * المرجع: عقد QM-1 §6.5 (نموذج الأمان) و§6.6 و§7.2 و§7.4 (بطاقة P2).
 *
 * يضمن:
 * - verifyEntry(k): البوابة الثانية لـ doGet — علم QUEUE_UI_ENABLED = 'true'
 *   ومفتاح الدخول بمقارنة ثابتة الزمن. أي رفض يُرجع الرمز نفسه
 *   QUEUE_ENTRY_DENIED دون كشف أي بوابة هي التي فشلت.
 * - login(id, pin): يُرجع جلسة موقّعة بصيغة v1.<payload base64url>.<توقيع hex>
 *   حمولتها {v, op, iat, exp, ep, n} (الأزمنة بالميلي ثانية). التوقيع
 *   HMAC-SHA256 بسرّ QUEUE_SESSION_SECRET على النص "v1.<payload>". عمر الجلسة 12
 *   ساعة افتراضياً (أقصاه 24). رسالة الفشل موحّدة لا تكشف أي الحقلين خاطئ
 *   (id غير معروف / PIN خاطئ / مشغّل معطّل / شكل غير صالح كلها QUEUE_LOGIN_FAILED
 *   بلا details). 5 محاولات فاشلة خلال 15 دقيقة لكل معرّف توقف الدخول 15 دقيقة
 *   (QUEUE_LOGIN_LOCKED مع details.retryAfterSec)؛ التقييد بأفضل جهد عبر
 *   QueueCache، والنجاح يصفّر العدّاد.
 * - verifyToken(token): بالترتيب: علم التفعيل ← التوقيع (ثابت الزمن) ← الانتهاء
 *   ← EPOCH ← وجود المشغّل وتفعيله (وأن الجلسة لم تصدر قبل آخر تعطيل أو تغيير
 *   PIN له). الهوية تُؤخذ من الرمز الموقّع وحده.
 * - دوال المالك: تتحقق من QueueOwnerContext.isOwnerContext() قبل أي قراءة تخزين
 *   وإلا ONLY_OWNER (فشل مغلق). ownerInit لا يستبدل سراً موجوداً ولا يُرجع سراً.
 *   ownerStatus وحده يُظهر مفتاح الدخول (لتكوين الرابط) ولا يُظهر أي سرّ آخر.
 * - لا تُرمى استثناءات من أي دالة عامة: كل شيء Result (CAS-008) وكل خطأ غير
 *   متوقع يتحول إلى QUEUE_INTERNAL_ERROR بلا تتبّع مكدّس ولا نص استثناء خام.
 * - مصدر الوقت الوحيد Clock.now() (CAS-009). لا Sheets ولا Calendar ولا
 *   WhatsApp ولا PropertiesService ولا Lock هنا (التخزين والقفل في
 *   QueueOperatorRepository).
 * - لا تسجيل: لا يكتب هذا الملف في أي سجل، فلا يمكن أن يسرّب PIN أو رمزاً أو
 *   سراً إلى LOG_SYSTEM.
 *
 * لا يضمن:
 * - بناء سياق الحضور أو أي تحقق من الحجز (P4/P5).
 * - منع القفل الدائم لمشغّل شرعي من محاولات فاشلة متعمَّدة (مقايضة معروفة في
 *   التقييد بالمعرّف؛ يُعالَج بالانتظار 15 دقيقة أو بإجراء المالك).
 * - صمود التقييد أمام إفراغ CacheService أو تعطّله (أفضل جهد حسب §6.5-4).
 *
 * رموز الأخطاء (المفردات المجمّدة في §6.4):
 *   QUEUE_DISABLED · QUEUE_LOGIN_FAILED · QUEUE_LOGIN_LOCKED ·
 *   QUEUE_TOKEN_INVALID · QUEUE_TOKEN_EXPIRED · ONLY_OWNER · QUEUE_INTERNAL_ERROR
 * ورموز داخلية إضافية لدوال المالك والبوابة (تحوّلها P5 إلى
 * QUEUE_INTERNAL_ERROR أو تمرّرها للمالك): QUEUE_ENTRY_DENIED ·
 * QUEUE_NOT_CONFIGURED · QUEUE_OPERATOR_ID_INVALID · QUEUE_OPERATOR_LABEL_INVALID ·
 * QUEUE_PIN_INVALID · QUEUE_ARGUMENT_INVALID · QUEUE_OPERATOR_NOT_FOUND ·
 * QUEUE_OPERATORS_STORAGE_FULL · LOCK_TIMEOUT.
 */
const QueueAccessService = {

  CODES: {
    DISABLED: 'QUEUE_DISABLED',
    LOGIN_FAILED: 'QUEUE_LOGIN_FAILED',
    LOGIN_LOCKED: 'QUEUE_LOGIN_LOCKED',
    TOKEN_INVALID: 'QUEUE_TOKEN_INVALID',
    TOKEN_EXPIRED: 'QUEUE_TOKEN_EXPIRED',
    ONLY_OWNER: 'ONLY_OWNER',
    INTERNAL: 'QUEUE_INTERNAL_ERROR',
    ENTRY_DENIED: 'QUEUE_ENTRY_DENIED',
    NOT_CONFIGURED: 'QUEUE_NOT_CONFIGURED',
    OPERATOR_ID_INVALID: 'QUEUE_OPERATOR_ID_INVALID',
    OPERATOR_LABEL_INVALID: 'QUEUE_OPERATOR_LABEL_INVALID',
    PIN_INVALID: 'QUEUE_PIN_INVALID',
    ARGUMENT_INVALID: 'QUEUE_ARGUMENT_INVALID'
  },

  // رموز التخزين المسموح بتمريرها كما هي (غير ذلك يصير QUEUE_INTERNAL_ERROR).
  STORAGE_PASS_THROUGH: {
    LOCK_TIMEOUT: 'Queue configuration is busy; retry',
    QUEUE_NOT_CONFIGURED: 'Queue access is not initialized',
    QUEUE_OPERATOR_NOT_FOUND: 'Queue operator was not found',
    QUEUE_OPERATORS_STORAGE_FULL: 'Queue operators storage is full'
  },

  SESSION_VERSION: 'v1',
  SESSION_PAYLOAD_VERSION: 1,
  MAX_TOKEN_LENGTH: 1024,
  NONCE_BYTES: 8,
  SALT_BYTES: 16,

  MIN_PIN_LENGTH: 6,
  MAX_PIN_LENGTH: 64,
  MAX_LOGIN_ID_INPUT_LENGTH: 64,

  MAX_FAILED_ATTEMPTS: 5,
  ATTEMPT_WINDOW_MS: 15 * 60 * 1000,
  LOCKOUT_MS: 15 * 60 * 1000,
  THROTTLE_KEY_PREFIX: 'qlogin:',

  // قيم وهمية تُجرى عليها نفس العمليات عند غياب المشغّل، لتقليل فرق الزمن
  // بين "معرّف غير موجود" و"PIN خاطئ".
  DUMMY_SALT: '00000000000000000000000000000000',
  DUMMY_HASH: '0000000000000000000000000000000000000000000000000000000000000000',

  // ═══════════════════════════════════════
  // البوابة الثانية لـ doGet
  // ═══════════════════════════════════════

  /**
   * @param {*} k - المعامل k من الرابط
   * @returns {Result} ok({entry:true}) | fail(QUEUE_ENTRY_DENIED)
   */
  verifyEntry: function(k) {
    var S = QueueAccessService;
    try {
      var enabled = QueueOperatorRepository.isEnabled();
      var keyRead = QueueOperatorRepository.getEntryKey();
      var provided = (typeof k === 'string') ? k : '';
      var stored = keyRead.ok ? keyRead.data : '';

      // تُنفَّذ المقارنة دائماً (بلا قطع مبكر) ثم تُجمع النتائج.
      var same = QueueCrypto.constantTimeEqual(provided, stored);

      var gateOpen = enabled.ok === true && enabled.data === true;
      var keyOk = same === true && stored.length > 0 && provided.length > 0;
      if (gateOpen && keyOk) return Result.ok({ entry: true });
    } catch (e) {
      // يسقط إلى الرفض الموحّد
    }
    return Result.fail(S.CODES.ENTRY_DENIED, 'Queue entry denied');
  },

  // ═══════════════════════════════════════
  // الدخول
  // ═══════════════════════════════════════

  /**
   * @param {*} operatorId
   * @param {*} pin
   * @returns {Result} ok({token, expiresAtMs, operator:{id,label}}) |
   *   fail(QUEUE_DISABLED | QUEUE_LOGIN_FAILED | QUEUE_LOGIN_LOCKED{retryAfterSec} |
   *        QUEUE_NOT_CONFIGURED | QUEUE_INTERNAL_ERROR | LOCK_TIMEOUT)
   */
  login: function(operatorId, pin) {
    var S = QueueAccessService;
    var C = S.CODES;
    return S._guard(function() {
      var gate = S._requireEnabled();
      if (!gate.ok) return gate;

      var id = S._normalizeLoginId(operatorId);
      var nowMs = S._nowMs();

      if (id) {
        var state = S._readThrottle(id);
        if (state && state.u > nowMs) {
          return Result.fail(C.LOGIN_LOCKED, 'Login is temporarily locked',
            { retryAfterSec: Math.max(1, Math.ceil((state.u - nowMs) / 1000)) });
        }
      }

      var secretRead = QueueOperatorRepository.getSessionSecret();
      if (!secretRead.ok) return S._fromStorage(secretRead);

      var found = id ? QueueOperatorRepository.findOperator(id) : null;
      if (found && !found.ok && found.error.code !== 'QUEUE_OPERATOR_NOT_FOUND') {
        return S._fromStorage(found);
      }
      var known = !!(found && found.ok);
      var operator = known ? found.data : null;

      var pinText = (typeof pin === 'string') ? pin : '';
      var pinShapeOk = pinText.length >= S.MIN_PIN_LENGTH && pinText.length <= S.MAX_PIN_LENGTH;

      // العمليات نفسها تُنفَّذ في كل الحالات (حتى عند غياب المشغّل).
      var salt = known ? operator.salt : S.DUMMY_SALT;
      var expected = known ? operator.hash : S.DUMMY_HASH;
      var candidate = QueueCrypto.hmacSha256Hex(secretRead.data, (pinShapeOk ? pinText : '') + id + salt);
      var matches = QueueCrypto.constantTimeEqual(candidate, expected);

      var accepted = known && operator.enabled === true && pinShapeOk && matches === true;
      if (!accepted) {
        if (id) S._recordFailure(id, nowMs);
        return S._loginFailed();
      }

      S._clearFailures(id);

      var epochRead = QueueOperatorRepository.getEpoch();
      if (!epochRead.ok) return S._fromStorage(epochRead);
      var ttlRead = QueueOperatorRepository.getSessionTtlHours();
      var ttlHours = ttlRead.ok ? ttlRead.data : QueueOperatorRepository.SESSION_TTL_DEFAULT_HOURS;

      var expiresAtMs = nowMs + Math.round(ttlHours * 3600000);
      var payload = {
        v: S.SESSION_PAYLOAD_VERSION,
        op: operator.id,
        iat: nowMs,
        exp: expiresAtMs,
        ep: epochRead.data,
        n: QueueCrypto.randomHex(S.NONCE_BYTES)
      };
      var signingInput = S.SESSION_VERSION + '.' + QueueCrypto.base64UrlEncode(JSON.stringify(payload));
      var signature = QueueCrypto.hmacSha256Hex(secretRead.data, signingInput);

      return Result.ok({
        token: signingInput + '.' + signature,
        expiresAtMs: expiresAtMs,
        operator: { id: operator.id, label: operator.label }
      });
    });
  },

  /**
   * @param {*} token
   * @returns {Result} ok({id,label,operatorId:'queue:<id>',issuedAtMs,expiresAtMs}) |
   *   fail(QUEUE_DISABLED | QUEUE_TOKEN_INVALID | QUEUE_TOKEN_EXPIRED |
   *        QUEUE_NOT_CONFIGURED | QUEUE_INTERNAL_ERROR)
   */
  verifyToken: function(token) {
    var S = QueueAccessService;
    var C = S.CODES;
    return S._guard(function() {
      var gate = S._requireEnabled();
      if (!gate.ok) return gate;

      var invalid = function() {
        return Result.fail(C.TOKEN_INVALID, 'Session token is invalid');
      };

      if (typeof token !== 'string' || token.length === 0 || token.length > S.MAX_TOKEN_LENGTH) {
        return invalid();
      }
      var parts = token.split('.');
      if (parts.length !== 3 || parts[0] !== S.SESSION_VERSION) return invalid();
      if (!/^[A-Za-z0-9_-]+$/.test(parts[1]) || !/^[0-9a-f]{64}$/.test(parts[2])) return invalid();

      var secretRead = QueueOperatorRepository.getSessionSecret();
      if (!secretRead.ok) return S._fromStorage(secretRead);

      // 1) التوقيع (قبل فك الحمولة أو الوثوق بأي حقل منها)
      var expectedSignature = QueueCrypto.hmacSha256Hex(secretRead.data, parts[0] + '.' + parts[1]);
      if (QueueCrypto.constantTimeEqual(expectedSignature, parts[2]) !== true) return invalid();

      var payload = S._decodePayload(parts[1]);
      if (!payload) return invalid();

      // 2) الانتهاء
      var nowMs = S._nowMs();
      if (nowMs >= payload.exp) {
        return Result.fail(C.TOKEN_EXPIRED, 'Session token has expired');
      }

      // 3) EPOCH
      var epochRead = QueueOperatorRepository.getEpoch();
      if (!epochRead.ok) return S._fromStorage(epochRead);
      if (payload.ep !== epochRead.data) return invalid();

      // 4) وجود المشغّل وتفعيله (وأن الجلسة لم تصدر قبل آخر تعطيل/تغيير PIN)
      var found = QueueOperatorRepository.findOperator(payload.op);
      if (!found.ok) {
        if (found.error.code === 'QUEUE_OPERATOR_NOT_FOUND') return invalid();
        return S._fromStorage(found);
      }
      var operator = found.data;
      if (operator.enabled !== true) return invalid();
      if (payload.iat < operator.sessionsNotBeforeMs) return invalid();

      return Result.ok({
        id: operator.id,
        label: operator.label,
        operatorId: 'queue:' + operator.id,
        issuedAtMs: payload.iat,
        expiresAtMs: payload.exp
      });
    });
  },

  // ═══════════════════════════════════════
  // دوال المالك (كلها تتحقق من المالك أولاً)
  // ═══════════════════════════════════════

  /** يُنشئ السرّ والمفتاح وEPOCH إن غابت، ولا يستبدل موجوداً. لا يُرجع أسراراً. */
  ownerInit: function() {
    var S = QueueAccessService;
    return S._guard(function() {
      var owner = S._requireOwner();
      if (!owner.ok) return owner;

      var init = QueueOperatorRepository.initSecretsIfMissing();
      if (!init.ok) return S._fromStorage(init);
      return Result.ok(init.data);
    });
  },

  /**
   * ينشئ مشغّلاً أو يغيّر اسمه وPIN (ويفعّله). تغيير PIN يُبطل جلساته السابقة
   * ويفكّ أي قفل دخول قائم لهذا المعرّف.
   * @returns {Result} ok({id,label,enabled}) — لا salt ولا hash ولا PIN.
   */
  ownerSetOperator: function(id, label, pin) {
    var S = QueueAccessService;
    var C = S.CODES;
    return S._guard(function() {
      var owner = S._requireOwner();
      if (!owner.ok) return owner;

      if (typeof id !== 'string' || !QueueOperatorRepository.OPERATOR_ID_PATTERN.test(id)) {
        return Result.fail(C.OPERATOR_ID_INVALID, 'Operator id is invalid');
      }
      var cleanLabel = (typeof label === 'string') ? label.trim() : '';
      if (cleanLabel.length < 1
        || cleanLabel.length > QueueOperatorRepository.LABEL_MAX_LENGTH
        || QueueOperatorRepository.LABEL_FORBIDDEN_PATTERN.test(cleanLabel)) {
        return Result.fail(C.OPERATOR_LABEL_INVALID, 'Operator label is invalid');
      }
      if (typeof pin !== 'string' || pin.length < S.MIN_PIN_LENGTH || pin.length > S.MAX_PIN_LENGTH) {
        return Result.fail(C.PIN_INVALID, 'Operator PIN is invalid');
      }

      var secretRead = QueueOperatorRepository.getSessionSecret();
      if (!secretRead.ok) return S._fromStorage(secretRead);

      var salt = QueueCrypto.randomHex(S.SALT_BYTES);
      var hash = QueueCrypto.hmacSha256Hex(secretRead.data, pin + id + salt);

      var saved = QueueOperatorRepository.saveOperator({
        id: id,
        label: cleanLabel,
        salt: salt,
        hash: hash,
        enabled: true,
        sessionsNotBeforeMs: S._nowMs()
      });
      if (!saved.ok) return S._fromStorage(saved);

      // إعادة تعيين المالك لـ PIN تفكّ أي قفل دخول قائم لهذا المعرّف (وسيلة المالك
      // الوحيدة لفكّ القفل ضمن الواجهة المجمّدة؛ التقييد بأفضل جهد أصلاً).
      S._clearFailures(id);
      return Result.ok(saved.data);
    });
  },

  /** يعطّل مشغّلاً ويُسقط جلساته (ولا تعود عند إعادة التفعيل). */
  ownerDisableOperator: function(id) {
    var S = QueueAccessService;
    return S._guard(function() {
      var owner = S._requireOwner();
      if (!owner.ok) return owner;

      if (typeof id !== 'string' || !QueueOperatorRepository.OPERATOR_ID_PATTERN.test(id)) {
        return Result.fail(S.CODES.OPERATOR_ID_INVALID, 'Operator id is invalid');
      }
      var disabled = QueueOperatorRepository.disableOperator(id, S._nowMs());
      if (!disabled.ok) return S._fromStorage(disabled);
      return Result.ok(disabled.data);
    });
  },

  /** مفتاح الإيقاف: false يوقف الدخول والتحقق والبوابة فوراً. */
  ownerSetEnabled: function(flag) {
    var S = QueueAccessService;
    return S._guard(function() {
      var owner = S._requireOwner();
      if (!owner.ok) return owner;

      if (typeof flag !== 'boolean') {
        return Result.fail(S.CODES.ARGUMENT_INVALID, 'Enabled flag must be a boolean');
      }
      var written = QueueOperatorRepository.setEnabled(flag);
      if (!written.ok) return S._fromStorage(written);
      return Result.ok({ enabled: flag });
    });
  },

  /** يزيد EPOCH فتسقط كل الجلسات القائمة. */
  ownerRevokeSessions: function() {
    var S = QueueAccessService;
    return S._guard(function() {
      var owner = S._requireOwner();
      if (!owner.ok) return owner;

      var bumped = QueueOperatorRepository.bumpEpoch();
      if (!bumped.ok) return S._fromStorage(bumped);
      return Result.ok({ revoked: true, epoch: bumped.data });
    });
  },

  /**
   * حالة بلا أسرار؛ مفتاح الدخول وحده يظهر (لتكوين الرابط).
   * @returns {Result} ok({enabled, entryKey, sessionSecretSet, epoch, sessionTtlHours, operators})
   */
  ownerStatus: function() {
    var S = QueueAccessService;
    return S._guard(function() {
      var owner = S._requireOwner();
      if (!owner.ok) return owner;

      var enabled = QueueOperatorRepository.isEnabled();
      if (!enabled.ok) return S._fromStorage(enabled);

      var keyRead = QueueOperatorRepository.getEntryKey();
      if (!keyRead.ok && keyRead.error.code !== 'QUEUE_NOT_CONFIGURED') return S._fromStorage(keyRead);

      var secretRead = QueueOperatorRepository.getSessionSecret();
      if (!secretRead.ok && secretRead.error.code !== 'QUEUE_NOT_CONFIGURED') return S._fromStorage(secretRead);

      var epoch = QueueOperatorRepository.getEpoch();
      if (!epoch.ok) return S._fromStorage(epoch);

      var ttl = QueueOperatorRepository.getSessionTtlHours();
      if (!ttl.ok) return S._fromStorage(ttl);

      var operators = QueueOperatorRepository.listOperators();
      if (!operators.ok) return S._fromStorage(operators);

      return Result.ok({
        enabled: enabled.data,
        entryKey: keyRead.ok ? keyRead.data : null,
        sessionSecretSet: secretRead.ok,
        epoch: epoch.data,
        sessionTtlHours: ttl.data,
        operators: operators.data
      });
    });
  },

  // ═══════════════════════════════════════
  // داخلية (_)
  // ═══════════════════════════════════════

  _nowMs: function() {
    return Clock.now().getTime();
  },

  _loginFailed: function() {
    return Result.fail(QueueAccessService.CODES.LOGIN_FAILED, 'Invalid credentials');
  },

  // لا استثناء يخرج من دالة عامة؛ والسبب اسم الخطأ فقط (لا message ولا stack).
  _guard: function(fn) {
    try {
      return fn();
    } catch (e) {
      return Result.fail(QueueAccessService.CODES.INTERNAL, 'Unexpected queue access failure',
        (e && typeof e.name === 'string' && e.name) ? e.name : 'Error');
    }
  },

  _requireEnabled: function() {
    var S = QueueAccessService;
    var enabled = QueueOperatorRepository.isEnabled();
    if (!enabled.ok) return S._fromStorage(enabled);
    if (enabled.data !== true) {
      return Result.fail(S.CODES.DISABLED, 'Queue interface is disabled');
    }
    return Result.ok(true);
  },

  _requireOwner: function() {
    var S = QueueAccessService;
    var allowed = false;
    try {
      allowed = QueueOwnerContext.isOwnerContext() === true;
    } catch (e) {
      allowed = false;
    }
    if (!allowed) {
      return Result.fail(S.CODES.ONLY_OWNER, 'This function is restricted to the script owner');
    }
    return Result.ok(true);
  },

  // لا تُمرَّر details القادمة من التخزين أو من Lock (قد تحمل مكدّس استثناء).
  _fromStorage: function(result) {
    var S = QueueAccessService;
    var code = result && result.error && result.error.code;
    if (typeof code === 'string' && Object.prototype.hasOwnProperty.call(S.STORAGE_PASS_THROUGH, code)) {
      return Result.fail(code, S.STORAGE_PASS_THROUGH[code]);
    }
    return Result.fail(S.CODES.INTERNAL, 'Queue storage operation failed');
  },

  // يقبل الأحرف اللاتينية الكبيرة كما تكتبها لوحات المفاتيح (تحويل ASCII فقط)،
  // ويُرجع '' إن لم يطابق الشكل المعتمد.
  _normalizeLoginId: function(raw) {
    var S = QueueAccessService;
    if (typeof raw !== 'string' || raw.length > S.MAX_LOGIN_ID_INPUT_LENGTH) return '';
    var id = raw.trim().replace(/[A-Z]/g, function(ch) {
      return String.fromCharCode(ch.charCodeAt(0) + 32);
    });
    return QueueOperatorRepository.OPERATOR_ID_PATTERN.test(id) ? id : '';
  },

  _decodePayload: function(encoded) {
    try {
      var p = JSON.parse(QueueCrypto.base64UrlDecode(encoded));
      if (!p || typeof p !== 'object' || Array.isArray(p)) return null;
      if (p.v !== QueueAccessService.SESSION_PAYLOAD_VERSION) return null;
      if (typeof p.op !== 'string' || !QueueOperatorRepository.OPERATOR_ID_PATTERN.test(p.op)) return null;
      if (typeof p.iat !== 'number' || !isFinite(p.iat)) return null;
      if (typeof p.exp !== 'number' || !isFinite(p.exp)) return null;
      if (typeof p.ep !== 'number' || Math.floor(p.ep) !== p.ep) return null;
      if (typeof p.n !== 'string' || p.n.length === 0) return null;
      return { op: p.op, iat: p.iat, exp: p.exp, ep: p.ep };
    } catch (e) {
      return null;
    }
  },

  // ── تقييد محاولات الدخول (QueueCache بأفضل جهد: أي فشل فيه لا يوقف الدخول) ──

  _throttleKey: function(id) {
    return QueueAccessService.THROTTLE_KEY_PREFIX + id;
  },

  /** @returns {{c:number,f:number,u:number}|null} c=عدد الفشل، f=بداية النافذة، u=نهاية القفل */
  _readThrottle: function(id) {
    try {
      var read = QueueCache.get(QueueAccessService._throttleKey(id));
      if (!read || read.ok !== true || typeof read.data !== 'string' || read.data === '') return null;
      var s = JSON.parse(read.data);
      if (s && typeof s === 'object'
        && typeof s.c === 'number' && isFinite(s.c)
        && typeof s.f === 'number' && isFinite(s.f)
        && typeof s.u === 'number' && isFinite(s.u)) {
        return { c: s.c, f: s.f, u: s.u };
      }
    } catch (e) {
      // أفضل جهد
    }
    return null;
  },

  _recordFailure: function(id, nowMs) {
    var S = QueueAccessService;
    try {
      var s = S._readThrottle(id);
      if (!s || (nowMs - s.f) > S.ATTEMPT_WINDOW_MS || (s.u > 0 && s.u <= nowMs)) {
        s = { c: 0, f: nowMs, u: 0 };
      }
      s.c += 1;
      if (s.c >= S.MAX_FAILED_ATTEMPTS) {
        s.u = nowMs + S.LOCKOUT_MS;
      }
      var expiresAtMs = Math.max(s.f + S.ATTEMPT_WINDOW_MS, s.u);
      var ttlSec = Math.max(1, Math.ceil((expiresAtMs - nowMs) / 1000));
      QueueCache.put(S._throttleKey(id), JSON.stringify(s), ttlSec);
    } catch (e) {
      // أفضل جهد
    }
  },

  _clearFailures: function(id) {
    try {
      if (id) QueueCache.remove(QueueAccessService._throttleKey(id));
    } catch (e) {
      // أفضل جهد
    }
  }
};
