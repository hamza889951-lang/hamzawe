/**
 * ═══════════════════════════════════════
 * CONTRACT — ChannelIdentityService
 * ═══════════════════════════════════════
 * Telegram gateway contract — T2 (E2: الهوية وربط الهاتف).
 *
 * يضمن:
 * - الهوية = رقم الهاتف المطبَّع كما في واتساب. عنوان القناة (chat_id) عنوان
 *   إرسال فقط، ولا يُستخدم username ولا أي معرّف قناة كهوية مريض.
 * - حدث من عنوان غير مربوط (وليس مشاركة جهة اتصال صالحة) لا يصل إلى Router
 *   ولا ينشئ Conversation: تُعاد رسالة تطلب مشاركة الرقم فقط.
 * - جهة الاتصال تُقبل فقط عندما يؤكد المحوّل أنها تخص مرسل الرسالة
 *   (ownedBySender) ويتأكد هذا الملف مرة ثانية من أن fromId == externalId.
 *   جهة اتصال لشخص آخر أو بلا معرّف مستخدم أو برقم غير صالح تُرفض.
 * - الربط يتم عبر ChannelBindingRepository.bindExclusive (ربط فعّال واحد
 *   لكل هاتف ولكل عنوان؛ تغيير حساب القناة لا يغيّر الهوية).
 * - Fail-closed: أي فشل في قراءة/كتابة الربط يُعاد كـ Result.fail ولا يُوجَّه
 *   الحدث إلى أي مكان.
 *
 * لا يضمن / لا يفعل:
 * - لا يرسل رسائل: يعيد نص الرد وخيارات التسليم فقط، والإرسال لاحقًا (T4).
 * - لا يلمس Conversations ولا Appointments ولا Availability.
 * - لا يقرأ Script Properties ولا يتصل بأي مزوّد.
 *
 * النتيجة data.status:
 *   BOUND            عنوان مربوط: يُوجَّه الحدث إلى Router بالهاتف (data.phone).
 *   BOUND_NOW        قُبلت جهة الاتصال وتم الربط الآن: يُوجَّه بالهاتف نفسه.
 *   CONTACT_REQUIRED لا هوية بعد: لا توجيه، أرسل data.reply بزر المشاركة.
 *   CONTACT_REJECTED جهة اتصال مرفوضة: لا توجيه، أرسل data.reply بزر المشاركة.
 */
const ChannelIdentityService = {

  STATUS: {
    BOUND: 'BOUND',
    BOUND_NOW: 'BOUND_NOW',
    CONTACT_REQUIRED: 'CONTACT_REQUIRED',
    CONTACT_REJECTED: 'CONTACT_REJECTED'
  },

  REQUEST_CONTACT_LABEL: 'مشاركة رقمي',

  MESSAGES: {
    CONTACT_REQUIRED:
      'مرحبًا بك. لإتمام الحجز نحتاج رقم هاتفك، يرجى الضغط على الزر أدناه لمشاركته.',
    CONTACT_NOT_OWNED:
      'الرقم المُرسَل لا يخص حسابك. يرجى الضغط على الزر أدناه لمشاركة رقمك أنت.',
    CONTACT_INVALID:
      'تعذّر قراءة الرقم. يرجى الضغط على الزر أدناه لمشاركته مرة أخرى.'
  },

  /**
   * @param {Object} event - الحدث الموحد من TelegramAdapter.parseIncomingPayload
   * @returns {Result} ok({ status, route, phone?, reply?, deliveryOptions? })
   */
  resolve: function(event) {
    if (!event ||
        event.channel !== ChannelBindingRepository.CHANNELS.TELEGRAM ||
        typeof event.externalId !== 'string' || !/^[0-9]+$/.test(event.externalId)) {
      return Result.fail('INVALID_CHANNEL_EVENT', 'A normalized channel event with a numeric externalId is required');
    }

    if (event.messageType === 'CONTACT') {
      return this._handleContact(event);
    }

    var found = ChannelBindingRepository.findActiveByExternalId(event.channel, event.externalId);
    if (!found.ok) return found;
    if (found.data === null) {
      return Result.ok(this._contactPrompt(this.STATUS.CONTACT_REQUIRED, this.MESSAGES.CONTACT_REQUIRED));
    }

    var phone = this._canonicalPhone(found.data.phone);
    if (phone === '') {
      // Corrupt binding row: never route on it. Ask for the number again.
      return Result.ok(this._contactPrompt(this.STATUS.CONTACT_REQUIRED, this.MESSAGES.CONTACT_REQUIRED));
    }

    return Result.ok({
      status: this.STATUS.BOUND,
      route: true,
      phone: phone,
      bindingId: found.data.bindingId
    });
  },

  _handleContact: function(event) {
    var contact = event.contact;
    if (!contact || contact.ownedBySender !== true || event.fromId !== event.externalId) {
      return Result.ok(this._contactPrompt(this.STATUS.CONTACT_REJECTED, this.MESSAGES.CONTACT_NOT_OWNED));
    }

    var phone = this._canonicalPhone(contact.phone);
    if (phone === '') {
      return Result.ok(this._contactPrompt(this.STATUS.CONTACT_REJECTED, this.MESSAGES.CONTACT_INVALID));
    }

    var bound = ChannelBindingRepository.bindExclusive(event.channel, phone, event.externalId);
    if (!bound.ok) return bound;

    return Result.ok({
      status: this.STATUS.BOUND_NOW,
      route: true,
      phone: phone,
      bindingId: bound.data.binding.bindingId,
      created: bound.data.created,
      revoked: bound.data.revoked
    });
  },

  /**
   * هاتف قياسي: PhoneUtils.normalize ثم أرقام فقط بطول مقبول عبر Validators.
   * @returns {string} الهاتف أو '' إن لم يكن صالحًا
   */
  _canonicalPhone: function(raw) {
    if (typeof raw !== 'string' && typeof raw !== 'number') return '';
    var phone = PhoneUtils.normalize(String(raw));
    if (typeof phone !== 'string' || !/^[0-9]{8,15}$/.test(phone)) return '';
    var valid = Validators.validatePhone(phone);
    return valid.ok ? phone : '';
  },

  _contactPrompt: function(status, reply) {
    return {
      status: status,
      route: false,
      reply: reply,
      deliveryOptions: {
        requestContact: { buttonLabel: this.REQUEST_CONTACT_LABEL }
      }
    };
  }
};
