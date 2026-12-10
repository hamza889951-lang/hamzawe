# QM-1 — Queue Management: دليل التشغيل (مسودة المُجمِّع، تُراجَع في P9)

> الحالة: PR #113 ما زال Draft / Open وغير مدموج. اجتاز كود QM-1 اختبارات GitHub Actions الآلية على commit `f98de78b2c8d71342a86a066ee05f2b0be4f8edd`؛ هذا لا يعني مزامنة Apps Script أو نشره أو اختباره حياً. لم يُنفذ `clasp push` أو نشر أو تجربة staging. كل خطوات هذا الدليل يدوية من المالك بعد تفويض مستقل.

## 1. ما هي الميزة
صفحة ويب للسكرتيرة تعرض مراجعي يوم العيادة مرتبين برقم الباص وتسجّل «حضر / لم يحضر» بضغطة واحدة (مع تراجع 3 ثوانٍ)، دون فتح Google Calendar. لا تغيّر الحجز ولا الإلغاء ولا التغيير ولا 6B ولا ردود واتساب. **الإضافة القديمة (Calendar Add-on) لم تُعطَّل** وتبقى بديلاً احتياطياً.

## 2. ما الذي يُدفع (clasp)
- يجب أن يُدفع `QueueUI.html` مع باقي ملفات الكود؛ وإلا تعيد `doGet` النص المحايد وتكتب تشخيص `UNAVAILABLE_PAGE`.
- لا تُدفع `tests/` ولا `docs/` (آلية clasp غير ظاهرة في المستودع — يؤكدها المالك: UNKNOWN).
- ملفات جديدة: `QueueWebApp.js`, `Application/Queue{AccessService,BoardService,BookingToken}.js`, `Repositories/QueueOperatorRepository.js`, `Infrastructure/Queue{Crypto,Cache,OwnerContext}.js`, `QueueUI.html`. معدَّلان: `BusNumberCalculator.js` (دالة نقية إضافية) و`Application/AttendanceService.js` (مساران إضافيان بالـ Slot). لا تغيير في `appsscript.json` ولا المحفّزات ولا الـ Worker.

## 3. التهيئة الأولى (المالك، مرة واحدة)
1. ادفع الكود وحدّث الإصدار على **النشر القائم** (لتبقى بوابة واتساب على رابطها).
2. دوال المالك ترفض أي حساب غير المالك، ولا تقبل وسائط من زر Run. أنشئ دالة **مؤقتة** وشغّلها مرة واحدة ثم **احذفها فوراً** (حتى لا يبقى PIN في الكود):
   ```js
   function TEMP_setupQueue() {
     QUEUE_ownerInit();                                          // يولّد المفتاح والسر (لا يستبدل موجوداً)
     QUEUE_ownerSetOperator('sec1', 'السكرتيرة', 'PIN-6-or-more'); // PIN من 6 خانات فأكثر
     QUEUE_ownerSetEnabled(true);
     console.log(JSON.stringify(QUEUE_ownerStatus()));            // هنا فقط يظهر مفتاح الدخول
   }
   ```
3. رابط السكرتيرة = رابط النشر القائم + `?k=<entryKey من ownerStatus>`. المفتاح سرّ: لا يُنشر ولا يُحفظ في المستودع.
4. المعرّف: أحرف صغيرة/أرقام/`_`/`-` (2–20). تغيير PIN لمشغّل = استدعاء `QUEUE_ownerSetOperator` نفسه (يُبطل جلساته ويفك قفله).

## 4. الإيقاف والطوارئ (كلها فورية)
| الحالة | الإجراء |
|---|---|
| إيقاف الواجهة | `QUEUE_ownerSetEnabled(false)` (لا يمسّ الحجز ولا الإضافة) |
| ضياع هاتف السكرتيرة أو تسرّب الرابط | `QUEUE_ownerRevokeSessions()` + `QUEUE_ownerDisableOperator('sec1')`؛ وتدوير المفتاح بحذف الخاصية `QUEUE_ENTRY_KEY` يدوياً ثم `QUEUE_ownerInit()` (لا تحذف `QUEUE_SESSION_SECRET` وإلا بطلت كل الـ PIN) |
| قُفل الدخول 15 دقيقة (5 محاولات خاطئة) | انتظر، أو أعد تعيين PIN بـ `QUEUE_ownerSetOperator` |

## 5. ما تراه السكرتيرة وما يلزم المالك
- «السجل يحتاج مراجعة» ⇒ كُتب الحضور لكن فشل إلحاق صف التدقيق: راجع `ATTENDANCE_AUDIT` يدوياً (لا أداة إصلاح تلقائية).
- «⚠ حجز عالق بلا حدث» ⇒ يمكن تسجيل حضوره، لكن إلغاءه لاحقاً سيفشل (لا حدث تقويم).
- «غير مؤكد» ⇒ الواجهة تتحقق من اللوحة ولا تعيد الإرسال قبل التحقق؛ لا إجراء مطلوب.
- «تعذّر حساب أرقام الباص» ⇒ تحقق من ورقة `Settings` (بدء الدوام ومدة الفتحة).
- المقارنة اليومية أثناء التجربة (§10.3 من العقد): عدد صفوف `ATTENDANCE_AUDIT` بنتيجة `APPLIED` لليوم من مسار الطابور = عدد الصفوف المحسومة في `Availability`.

## 6. Script Properties (تُنشأ بـ ownerInit؛ لا أعمدة ولا أوراق جديدة)
`QUEUE_UI_ENABLED` (الافتراضي معطّل؛ `'true'` حرفياً تفعّل) · `QUEUE_ENTRY_KEY` · `QUEUE_SESSION_SECRET` · `QUEUE_SESSION_EPOCH` · `QUEUE_OPERATORS` · `QUEUE_SESSION_TTL_HOURS` (اختياري: 12، الأقصى 24).

## 7. قبل أي استعمال حقيقي (لم يُنجَز)
مصفوفة الأدلة والاختبارات لـ E1–E10 وQM-54 موجودة في `docs/operations/QM1_E1-E10_QM54_VALIDATION_MATRIX.md`. لم يُعثر على معايير القبول الأصلية لـ E5–E8؛ لذلك تبقى UNKNOWN ولا تُغلق اعتماداً على اختبارات مجاورة أو افتراضات. جميع اختبارات Apps Script الحية والأجهزة ما زالت غير منفذة. بوابة **BR-1..BR-7** خارج نطاق هذا التسليم.
