# QM-1 — Queue Management: دليل التشغيل (مسودة المُجمِّع، تُراجَع في P9)

> الحالة: الكود مدموج ومُختبَر محلياً فقط. **لم يُدفع ولم يُنشر ولم تُجرَّ عليه تجربة staging.** كل خطوات هذا الدليل يدوية من المالك (AGENTS.md: git ونشر Apps Script وتجارب الإنتاج للمالك وحده).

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
- المقارنة اليومية أثناء التجربة (§10.3 من العقد): عدد صفوف `AUDIT_ATTENDANCE` بنتيجة `APPLIED` لليوم من مسار الطابور = عدد الصفوف المحسومة في `Availability`.

## 6. Script Properties (تُنشأ بـ ownerInit؛ لا أعمدة ولا أوراق جديدة)
`QUEUE_UI_ENABLED` (الافتراضي معطّل؛ `'true'` حرفياً تفعّل) · `QUEUE_ENTRY_KEY` · `QUEUE_SESSION_SECRET` · `QUEUE_SESSION_EPOCH` · `QUEUE_OPERATORS` · `QUEUE_SESSION_TTL_HOURS` (اختياري: 12، الأقصى 24).

## 7. قبل أي استعمال حقيقي (لم يُنجَز)
تجارب staging من §9 في العقد: **E1** (تعرّض الدوال العامة)، **E2** (هوية Google)، **E3** (بوابة doGet على النشر المشترك)، **E4** (6,500 صف)، **E5/E6/E7/E8**، **E9** (قراءة فقط على الإنتاج)، **E10** (نطاقات OAuth الصريحة لـ HtmlService/CacheService)، ثم **QM-54** على هاتف iOS وAndroid وحاسوب. وبوابة **BR-1..BR-7** عند وصول أرشيف Telegram.
