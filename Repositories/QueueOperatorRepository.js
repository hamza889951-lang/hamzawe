/**
 * ═══════════════════════════════════════
 * CONTRACT — QueueOperatorRepository
 * ═══════════════════════════════════════
 * QM-1 / P2 — تخزين إعدادات الوصول إلى واجهة الطابور (طبقة Repositories).
 *
 * يضمن:
 * - قراءة/كتابة خصائص *_QUEUE في Script Properties فقط، بنمط
 *   DoctorIdentityRepository (هذا الملف هو الحدّ الوحيد لمعرفة PropertiesService
 *   في هذه الميزة؛ لا تعرفه Application).
 * - إرجاع Result (CAS-008) من كل دالة عامة. الدوال التي تبدأ بـ _ داخلية
 *   (مستثناة من CAS-008) وقد تُرجع قيماً عادية.
 * - كل read-modify-write على QUEUE_OPERATORS أو على الأسرار أو على EPOCH يجري
 *   داخل Lock.runExclusive بقراءة طازجة، فلا يضيع تحديث بين استدعاءين متزامنين.
 * - الفشل المغلق: JSON تالف في QUEUE_OPERATORS لا يُعامَل كقائمة فارغة، ولا
 *   يُكتب فوقه.
 * - لا تُرجع أي دالة تتبّع مكدّس ولا نصّ استثناء خام (الأسباب رموز ثابتة فقط).
 * - listOperators() تُرجع عرضاً عاماً {id,label,enabled} دون salt/hash.
 *
 * لا يضمن:
 * - أي مصادقة أو تفويض (في QueueAccessService)، ولا أي تحقق من PIN.
 * - أي وصول إلى Sheets أو Calendar أو WhatsApp أو CacheService.
 * - أي تغيير في المخطط: لا أعمدة ولا أوراق جديدة؛ كله Script Properties.
 *
 * الخصائص (تُنشأ عبر QueueAccessService.ownerInit؛ السرّان لا يُستبدلان إن وُجدا):
 *   QUEUE_UI_ENABLED          'true' فقط تفعّل الواجهة (الافتراضي معطّلة)
 *   QUEUE_ENTRY_KEY           مفتاح الدخول في الرابط
 *   QUEUE_SESSION_SECRET      سر توقيع الجلسات وتجزئة PIN
 *   QUEUE_SESSION_EPOCH       عدّاد إبطال الجلسات (الافتراضي 1)
 *   QUEUE_OPERATORS           JSON: [{id,label,salt,hash,enabled,sessionsNotBeforeMs}]
 *   QUEUE_SESSION_TTL_HOURS   (اختياري) عمر الجلسة بالساعات: الافتراضي 12، الأقصى 24
 *
 * ملاحظة: sessionsNotBeforeMs حقل داخلي في سجل المشغّل (ليس عموداً في أي ورقة)؛
 * تُرفض به الجلسات الصادرة قبل آخر تعطيل أو تغيير PIN للمشغّل نفسه، كي لا تعود
 * جلسة قديمة للحياة عند إعادة التفعيل.
 */
const QueueOperatorRepository = {

  KEYS: {
    UI_ENABLED: 'QUEUE_UI_ENABLED',
    ENTRY_KEY: 'QUEUE_ENTRY_KEY',
    SESSION_SECRET: 'QUEUE_SESSION_SECRET',
    SESSION_EPOCH: 'QUEUE_SESSION_EPOCH',
    OPERATORS: 'QUEUE_OPERATORS',
    SESSION_TTL_HOURS: 'QUEUE_SESSION_TTL_HOURS'
  },

  // مصدر وحيد لقواعد الشكل (يستهلكها QueueAccessService أيضاً — CAS-005).
  OPERATOR_ID_PATTERN: /^[a-z0-9_-]{2,20}$/,
  LABEL_MAX_LENGTH: 40,
  LABEL_FORBIDDEN_PATTERN: /[\u0000-\u001f\u007f]/,

  SESSION_TTL_DEFAULT_HOURS: 12,
  SESSION_TTL_MAX_HOURS: 24,
  EPOCH_DEFAULT: 1,
  ENTRY_KEY_BYTES: 16,
  SESSION_SECRET_BYTES: 32,

  // حد قيمة الخاصية الواحدة في Script Properties نحو 9KB؛ نترك هامشاً.
  OPERATORS_MAX_SERIALIZED_LENGTH: 8000,

  LOCK_KEY: 'QUEUE_ACCESS_CONFIG',

  // ═══════════════════════════════════════
  // قراءة
  // ═══════════════════════════════════════

  /**
   * الواجهة مفعّلة فقط إذا كانت القيمة النصية 'true' حرفياً.
   * @returns {Result} ok(boolean) | fail(QUEUE_STORAGE_UNAVAILABLE)
   */
  isEnabled: function() {
    try {
      var raw = PropertiesService.getScriptProperties()
        .getProperty(QueueOperatorRepository.KEYS.UI_ENABLED);
      return Result.ok(raw === 'true');
    } catch (e) {
      return QueueOperatorRepository._unavailable(e);
    }
  },

  /** @returns {Result} ok(string) | fail(QUEUE_NOT_CONFIGURED | QUEUE_STORAGE_UNAVAILABLE) */
  getEntryKey: function() {
    return QueueOperatorRepository._readRequiredText(
      QueueOperatorRepository.KEYS.ENTRY_KEY, 'ENTRY_KEY_MISSING');
  },

  /** @returns {Result} ok(string) | fail(QUEUE_NOT_CONFIGURED | QUEUE_STORAGE_UNAVAILABLE) */
  getSessionSecret: function() {
    return QueueOperatorRepository._readRequiredText(
      QueueOperatorRepository.KEYS.SESSION_SECRET, 'SESSION_SECRET_MISSING');
  },

  /**
   * عدّاد إبطال الجلسات. قيمة غائبة أو غير صالحة = الافتراضي (1).
   * @returns {Result} ok(integer >= 1) | fail(QUEUE_STORAGE_UNAVAILABLE)
   */
  getEpoch: function() {
    try {
      var raw = PropertiesService.getScriptProperties()
        .getProperty(QueueOperatorRepository.KEYS.SESSION_EPOCH);
      return Result.ok(QueueOperatorRepository._parseEpoch(raw));
    } catch (e) {
      return QueueOperatorRepository._unavailable(e);
    }
  },

  /**
   * عمر الجلسة بالساعات: الافتراضي 12، وأي قيمة غير صالحة ترجع للافتراضي،
   * والسقف 24.
   * @returns {Result} ok(number) | fail(QUEUE_STORAGE_UNAVAILABLE)
   */
  getSessionTtlHours: function() {
    try {
      var raw = PropertiesService.getScriptProperties()
        .getProperty(QueueOperatorRepository.KEYS.SESSION_TTL_HOURS);
      var hours = (raw === null || raw === undefined || String(raw).trim() === '')
        ? NaN
        : Number(raw);
      if (!isFinite(hours) || hours <= 0) {
        hours = QueueOperatorRepository.SESSION_TTL_DEFAULT_HOURS;
      }
      if (hours > QueueOperatorRepository.SESSION_TTL_MAX_HOURS) {
        hours = QueueOperatorRepository.SESSION_TTL_MAX_HOURS;
      }
      return Result.ok(hours);
    } catch (e) {
      return QueueOperatorRepository._unavailable(e);
    }
  },

  /**
   * عرض عام للمشغّلين بلا salt/hash.
   * @returns {Result} ok([{id,label,enabled}]) | fail(QUEUE_STORAGE_CORRUPT | QUEUE_STORAGE_UNAVAILABLE)
   */
  listOperators: function() {
    var read = QueueOperatorRepository._readOperators();
    if (!read.ok) return QueueOperatorRepository._readFailure(read);
    return Result.ok(read.list.map(QueueOperatorRepository._publicView));
  },

  /**
   * السجل الكامل (يتضمن salt/hash) — للاستعمال الداخلي في QueueAccessService.
   * @returns {Result} ok(record) | fail(QUEUE_OPERATOR_NOT_FOUND | QUEUE_STORAGE_CORRUPT | QUEUE_STORAGE_UNAVAILABLE)
   */
  findOperator: function(id) {
    var read = QueueOperatorRepository._readOperators();
    if (!read.ok) return QueueOperatorRepository._readFailure(read);
    var idx = QueueOperatorRepository._indexOf(read.list, id);
    if (idx < 0) {
      return Result.fail('QUEUE_OPERATOR_NOT_FOUND', 'Queue operator was not found');
    }
    return Result.ok(read.list[idx]);
  },

  // ═══════════════════════════════════════
  // كتابة (كلها داخل القفل بقراءة طازجة)
  // ═══════════════════════════════════════

  /**
   * إنشاء أو استبدال سجل مشغّل (upsert بحسب id).
   * @param {{id,label,salt,hash,enabled,sessionsNotBeforeMs}} record
   * @returns {Result} ok({id,label,enabled}) | fail(QUEUE_OPERATOR_INVALID |
   *   QUEUE_OPERATORS_STORAGE_FULL | QUEUE_STORAGE_CORRUPT | LOCK_TIMEOUT | QUEUE_STORAGE_FAILED)
   */
  saveOperator: function(record) {
    var clean = QueueOperatorRepository._normalizeRecord(record);
    if (!clean) {
      return Result.fail('QUEUE_OPERATOR_INVALID', 'Queue operator record is invalid');
    }
    return QueueOperatorRepository._mutateOperators(function(list) {
      var next = list.slice();
      var idx = QueueOperatorRepository._indexOf(next, clean.id);
      if (idx >= 0) {
        next[idx] = clean;
      } else {
        next.push(clean);
      }
      return { list: next, data: QueueOperatorRepository._publicView(clean) };
    });
  },

  /**
   * تعطيل مشغّل ذرياً (قراءة طازجة داخل القفل) وإبطال جلساته السابقة.
   * @param {string} id
   * @param {number} atMs - زمن التعطيل من Clock (يحدّد sessionsNotBeforeMs)
   * @returns {Result} ok({id,label,enabled:false}) | fail(QUEUE_OPERATOR_NOT_FOUND | ...)
   */
  disableOperator: function(id, atMs) {
    if (typeof atMs !== 'number' || !isFinite(atMs) || atMs < 0) {
      return Result.fail('QUEUE_OPERATOR_INVALID', 'Queue operator update time is invalid');
    }
    return QueueOperatorRepository._mutateOperators(function(list) {
      var idx = QueueOperatorRepository._indexOf(list, id);
      if (idx < 0) {
        return { fail: Result.fail('QUEUE_OPERATOR_NOT_FOUND', 'Queue operator was not found') };
      }
      var next = list.slice();
      var current = next[idx];
      var updated = {
        id: current.id,
        label: current.label,
        salt: current.salt,
        hash: current.hash,
        enabled: false,
        sessionsNotBeforeMs: Math.max(current.sessionsNotBeforeMs, atMs)
      };
      next[idx] = updated;
      return { list: next, data: QueueOperatorRepository._publicView(updated) };
    });
  },

  /**
   * مفتاح الإيقاف. لا يتطلب قفلاً (كتابة خاصية واحدة ذرية).
   * @param {boolean} flag
   * @returns {Result} ok(boolean) | fail(QUEUE_ARGUMENT_INVALID | QUEUE_STORAGE_FAILED)
   */
  setEnabled: function(flag) {
    if (flag !== true && flag !== false) {
      return Result.fail('QUEUE_ARGUMENT_INVALID', 'Enabled flag must be a boolean');
    }
    try {
      PropertiesService.getScriptProperties()
        .setProperty(QueueOperatorRepository.KEYS.UI_ENABLED, flag ? 'true' : 'false');
      return Result.ok(flag);
    } catch (e) {
      return QueueOperatorRepository._writeFailed(e);
    }
  },

  /**
   * يزيد EPOCH بواحد (يُسقط كل الجلسات القائمة).
   * @returns {Result} ok(number) | fail(LOCK_TIMEOUT | QUEUE_STORAGE_FAILED)
   */
  bumpEpoch: function() {
    return Lock.runExclusive(QueueOperatorRepository.LOCK_KEY, function() {
      try {
        var props = PropertiesService.getScriptProperties();
        var current = QueueOperatorRepository._parseEpoch(
          props.getProperty(QueueOperatorRepository.KEYS.SESSION_EPOCH));
        var next = current + 1;
        props.setProperty(QueueOperatorRepository.KEYS.SESSION_EPOCH, String(next));
        return Result.ok(next);
      } catch (e) {
        return QueueOperatorRepository._writeFailed(e);
      }
    });
  },

  /**
   * يُنشئ مفتاح الدخول وسرّ الجلسات وEPOCH إن كانت غائبة، ولا يستبدل أي قيمة
   * موجودة أبداً. الفحص والكتابة معاً داخل القفل.
   * @returns {Result} ok({entryKeyCreated, sessionSecretCreated, epochInitialized})
   *   — لا تُرجع أي سر.
   */
  initSecretsIfMissing: function() {
    return Lock.runExclusive(QueueOperatorRepository.LOCK_KEY, function() {
      try {
        var K = QueueOperatorRepository.KEYS;
        var props = PropertiesService.getScriptProperties();
        var created = { entryKeyCreated: false, sessionSecretCreated: false, epochInitialized: false };

        if (!QueueOperatorRepository._hasText(props.getProperty(K.ENTRY_KEY))) {
          props.setProperty(K.ENTRY_KEY, QueueCrypto.randomHex(QueueOperatorRepository.ENTRY_KEY_BYTES));
          created.entryKeyCreated = true;
        }
        if (!QueueOperatorRepository._hasText(props.getProperty(K.SESSION_SECRET))) {
          props.setProperty(K.SESSION_SECRET, QueueCrypto.randomHex(QueueOperatorRepository.SESSION_SECRET_BYTES));
          created.sessionSecretCreated = true;
        }
        var epochRaw = props.getProperty(K.SESSION_EPOCH);
        if (!QueueOperatorRepository._hasText(epochRaw)) {
          props.setProperty(K.SESSION_EPOCH, String(QueueOperatorRepository.EPOCH_DEFAULT));
          created.epochInitialized = true;
        }
        return Result.ok(created);
      } catch (e) {
        return QueueOperatorRepository._writeFailed(e);
      }
    });
  },

  // ═══════════════════════════════════════
  // داخلية (_) — مستثناة من CAS-008
  // ═══════════════════════════════════════

  _mutateOperators: function(mutator) {
    return Lock.runExclusive(QueueOperatorRepository.LOCK_KEY, function() {
      try {
        var read = QueueOperatorRepository._readOperators();
        if (!read.ok) return QueueOperatorRepository._readFailure(read);

        var outcome = mutator(read.list);
        if (outcome.fail) return outcome.fail;

        var json = JSON.stringify(outcome.list);
        if (json.length > QueueOperatorRepository.OPERATORS_MAX_SERIALIZED_LENGTH) {
          return Result.fail('QUEUE_OPERATORS_STORAGE_FULL', 'Queue operators storage is full');
        }
        PropertiesService.getScriptProperties()
          .setProperty(QueueOperatorRepository.KEYS.OPERATORS, json);
        return Result.ok(outcome.data);
      } catch (e) {
        return QueueOperatorRepository._writeFailed(e);
      }
    });
  },

  /** @returns {{ok:boolean, list?:Array, reason?:string}} */
  _readOperators: function() {
    var raw;
    try {
      raw = PropertiesService.getScriptProperties()
        .getProperty(QueueOperatorRepository.KEYS.OPERATORS);
    } catch (e) {
      return { ok: false, reason: 'UNAVAILABLE', error: e };
    }
    if (raw === null || raw === undefined || String(raw).trim() === '') {
      return { ok: true, list: [] };
    }
    var parsed;
    try {
      parsed = JSON.parse(String(raw));
    } catch (e) {
      return { ok: false, reason: 'CORRUPT' };
    }
    if (!Array.isArray(parsed)) return { ok: false, reason: 'CORRUPT' };

    var list = [];
    var seen = {};
    for (var i = 0; i < parsed.length; i++) {
      var clean = QueueOperatorRepository._normalizeRecord(parsed[i]);
      if (!clean || Object.prototype.hasOwnProperty.call(seen, clean.id)) {
        return { ok: false, reason: 'CORRUPT' };
      }
      seen[clean.id] = true;
      list.push(clean);
    }
    return { ok: true, list: list };
  },

  _readFailure: function(read) {
    if (read.reason === 'CORRUPT') {
      return Result.fail('QUEUE_STORAGE_CORRUPT', 'Queue operators storage is corrupt');
    }
    return QueueOperatorRepository._unavailable(read.error);
  },

  /** @returns {Object|null} نسخة منظّفة بالحقول المعروفة فقط، أو null إن كان الشكل غير صالح */
  _normalizeRecord: function(rec) {
    if (!rec || typeof rec !== 'object' || Array.isArray(rec)) return null;
    if (typeof rec.id !== 'string' || !QueueOperatorRepository.OPERATOR_ID_PATTERN.test(rec.id)) return null;
    if (typeof rec.label !== 'string') return null;
    var label = rec.label.trim();
    if (label.length < 1 || label.length > QueueOperatorRepository.LABEL_MAX_LENGTH) return null;
    if (QueueOperatorRepository.LABEL_FORBIDDEN_PATTERN.test(label)) return null;
    if (typeof rec.salt !== 'string' || !/^[0-9a-f]{16,128}$/.test(rec.salt)) return null;
    if (typeof rec.hash !== 'string' || !/^[0-9a-f]{64}$/.test(rec.hash)) return null;
    if (typeof rec.enabled !== 'boolean') return null;
    var notBefore = rec.sessionsNotBeforeMs === undefined ? 0 : rec.sessionsNotBeforeMs;
    if (typeof notBefore !== 'number' || !isFinite(notBefore) || notBefore < 0) return null;
    return {
      id: rec.id,
      label: label,
      salt: rec.salt,
      hash: rec.hash,
      enabled: rec.enabled,
      sessionsNotBeforeMs: notBefore
    };
  },

  _publicView: function(rec) {
    return { id: rec.id, label: rec.label, enabled: rec.enabled };
  },

  _indexOf: function(list, id) {
    for (var i = 0; i < list.length; i++) {
      if (list[i].id === id) return i;
    }
    return -1;
  },

  _parseEpoch: function(raw) {
    var n = (raw === null || raw === undefined || String(raw).trim() === '')
      ? NaN
      : Number(raw);
    if (!isFinite(n) || n < 1 || Math.floor(n) !== n) {
      return QueueOperatorRepository.EPOCH_DEFAULT;
    }
    return n;
  },

  _hasText: function(value) {
    return typeof value === 'string' && value.length > 0;
  },

  _readRequiredText: function(key, missingReason) {
    try {
      var raw = PropertiesService.getScriptProperties().getProperty(key);
      if (!QueueOperatorRepository._hasText(raw)) {
        return Result.fail('QUEUE_NOT_CONFIGURED', 'Queue access is not initialized', missingReason);
      }
      return Result.ok(raw);
    } catch (e) {
      return QueueOperatorRepository._unavailable(e);
    }
  },

  // الأسباب رموز ثابتة فقط: لا e.message ولا e.stack (قد تحمل مدخلات أو أسراراً).
  _reasonOf: function(e) {
    return (e && typeof e.name === 'string' && e.name) ? e.name : 'Error';
  },

  _unavailable: function(e) {
    return Result.fail('QUEUE_STORAGE_UNAVAILABLE', 'Queue storage is unavailable',
      QueueOperatorRepository._reasonOf(e));
  },

  _writeFailed: function(e) {
    return Result.fail('QUEUE_STORAGE_FAILED', 'Queue storage operation failed',
      QueueOperatorRepository._reasonOf(e));
  }
};
