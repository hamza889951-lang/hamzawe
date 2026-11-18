/**
 * ═══════════════════════════════════════
 * CONTRACT — ChannelBindingRepository
 * ═══════════════════════════════════════
 * Telegram gateway contract — T2.
 *
 * يضمن:
 * - تخزين ربط (رقم الهاتف ← عنوان القناة) في ورقة ChannelBindings عبر
 *   GoogleSheets فقط. الهاتف هو الهوية، وعنوان القناة (chat_id) عنوان
 *   إرسال فقط، ولا يمثل هوية مريض.
 * - ربط فعّال واحد على الأكثر لكل (هاتف، قناة)، وواحد على الأكثر لكل
 *   (عنوان، قناة). ربط جديد يُلغي القديم المعارض (REVOKED) ولا يحذفه.
 * - عمليات الكتابة داخل Lock (قراءة حية ← إلغاء المعارض ← إلحاق).
 * - Fail-closed: غياب الورقة أو أعمدتها يعيد CHANNEL_BINDINGS_SCHEMA_MISSING
 *   ولا تُنشأ الورقة تلقائيًا (تُنشأ يدويًا قبل تفعيل القناة).
 * - إرجاع Result في كل دالة (CAS-008).
 *
 * لا يضمن:
 * - أي تحقق من ملكية الرقم — ذلك لـ ChannelIdentityService.
 * - أي تطبيع للهاتف — يُمرَّر هنا بصيغته القياسية كما هو.
 * - أي وصول إلى Calendar أو Availability أو أي مزوّد رسائل.
 *
 * ملاحظة تشغيلية: المحادثة ما زالت واحدة لكل هاتف (Conversations لا تتغير)،
 * وهذه الورقة لا تحتوي حالة محادثة.
 */
const ChannelBindingRepository = {

  SHEET_NAME: 'ChannelBindings',

  HEADERS: [
    'bindingId',
    'phone',
    'channel',
    'external_id',
    'status',
    'bound_at',
    'revoked_at'
  ],

  STATUS: {
    ACTIVE: 'ACTIVE',
    REVOKED: 'REVOKED'
  },

  CHANNELS: {
    TELEGRAM: 'TELEGRAM'
  },

  /**
   * يتحقق من وجود الورقة وكل أعمدتها. لا ينشئ شيئًا.
   * @returns {Result} ok({}) | fail(CHANNEL_BINDINGS_SCHEMA_MISSING)
   */
  _checkSchema: function() {
    var headers;
    try {
      headers = GoogleSheets.getHeaders(this.SHEET_NAME);
    } catch (e) {
      return Result.fail(
        'CHANNEL_BINDINGS_SCHEMA_MISSING',
        'ChannelBindings sheet is missing',
        e && e.message ? e.message : String(e)
      );
    }
    var present = {};
    for (var i = 0; i < (headers || []).length; i++) present[String(headers[i])] = true;
    var missing = [];
    for (var j = 0; j < this.HEADERS.length; j++) {
      if (!present[this.HEADERS[j]]) missing.push(this.HEADERS[j]);
    }
    if (missing.length > 0) {
      return Result.fail(
        'CHANNEL_BINDINGS_SCHEMA_MISSING',
        'ChannelBindings sheet is missing required columns',
        { missing: missing }
      );
    }
    return Result.ok({});
  },

  _isDigits: function(value) {
    return typeof value === 'string' && /^[0-9]+$/.test(value);
  },

  _toBinding: function(row) {
    return {
      bindingId: String(row.bindingId),
      phone: String(row.phone),
      channel: String(row.channel),
      externalId: String(row.external_id),
      status: String(row.status),
      boundAt: String(row.bound_at || ''),
      revokedAt: String(row.revoked_at || '')
    };
  },

  _activeRows: function(channel) {
    var self = this;
    return GoogleSheets.queryRows(this.SHEET_NAME, function(row) {
      return String(row.channel) === channel &&
        String(row.status) === self.STATUS.ACTIVE;
    });
  },

  /**
   * @param {string} channel
   * @param {string} externalId
   * @returns {Result} ok(binding | null)
   */
  findActiveByExternalId: function(channel, externalId) {
    if (!channel || !this._isDigits(externalId)) {
      return Result.fail('INVALID_ARGUMENT', 'channel and a numeric externalId are required');
    }
    var schema = this._checkSchema();
    if (!schema.ok) return schema;
    try {
      var rows = this._activeRows(channel).filter(function(row) {
        return String(row.external_id) === externalId;
      });
      return Result.ok(rows.length > 0 ? this._toBinding(rows[0]) : null);
    } catch (e) {
      return Result.fail('CHANNEL_BINDINGS_READ_FAILED', e.message, e.stack);
    }
  },

  /**
   * @param {string} channel
   * @param {string} phone canonical phone
   * @returns {Result} ok(binding | null)
   */
  findActiveByPhone: function(channel, phone) {
    if (!channel || !this._isDigits(phone)) {
      return Result.fail('INVALID_ARGUMENT', 'channel and a numeric phone are required');
    }
    var schema = this._checkSchema();
    if (!schema.ok) return schema;
    try {
      var rows = this._activeRows(channel).filter(function(row) {
        return String(row.phone) === phone;
      });
      return Result.ok(rows.length > 0 ? this._toBinding(rows[0]) : null);
    } catch (e) {
      return Result.fail('CHANNEL_BINDINGS_READ_FAILED', e.message, e.stack);
    }
  },

  /**
   * يربط (phone ← externalId) حصريًا داخل Lock:
   * - الربط المطابق تمامًا يبقى كما هو (idempotent).
   * - أي ربط فعّال آخر لنفس الهاتف أو لنفس العنوان يصبح REVOKED.
   * - ثم يُلحق ربط ACTIVE جديد عند الحاجة.
   * الإلغاء يسبق الإلحاق عمدًا: لو فشل الإلحاق يبقى المستخدم بلا ربط
   * فيُطلب منه مشاركة رقمه ثانية (فشل آمن)، ولا يبقى ربطان فعّالان متعارضان.
   *
   * @param {string} channel
   * @param {string} phone canonical digits-only phone
   * @param {string} externalId numeric channel address
   * @returns {Result} ok({ binding, created, revoked })
   */
  bindExclusive: function(channel, phone, externalId) {
    if (!channel || !this._isDigits(phone) || !this._isDigits(externalId)) {
      return Result.fail('INVALID_ARGUMENT', 'channel, numeric phone and numeric externalId are required');
    }
    var self = this;
    return Lock.runExclusive('channel-binding:' + channel, function() {
      var schema = self._checkSchema();
      if (!schema.ok) return schema;

      var nowIso = Clock.now().toISOString();
      var active = self._activeRows(channel);
      var keep = null;
      var toRevoke = [];

      for (var i = 0; i < active.length; i++) {
        var row = active[i];
        var samePhone = String(row.phone) === phone;
        var sameAddress = String(row.external_id) === externalId;
        if (samePhone && sameAddress) {
          if (keep === null) keep = row; else toRevoke.push(row);
        } else if (samePhone || sameAddress) {
          toRevoke.push(row);
        }
      }

      for (var j = 0; j < toRevoke.length; j++) {
        GoogleSheets.updateRowByColumn(
          self.SHEET_NAME,
          'bindingId',
          String(toRevoke[j].bindingId),
          { status: self.STATUS.REVOKED, revoked_at: nowIso }
        );
      }

      if (keep !== null) {
        return Result.ok({
          binding: self._toBinding(keep),
          created: false,
          revoked: toRevoke.length
        });
      }

      var created = {
        bindingId: IdGenerator.generateChannelBindingId(),
        phone: phone,
        channel: channel,
        external_id: externalId,
        status: self.STATUS.ACTIVE,
        bound_at: nowIso,
        revoked_at: ''
      };
      GoogleSheets.appendRow(self.SHEET_NAME, created);

      return Result.ok({
        binding: self._toBinding(created),
        created: true,
        revoked: toRevoke.length
      });
    });
  }
};
