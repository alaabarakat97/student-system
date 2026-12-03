# نظام أنشطة الطلاب

نظام ويب بسيط لإدارة نشاطات طلاب مادة عملية:
- **الطالب**: يدخل برقمه الجامعي فقط، ويشاهد سجل حضوره، درجات المذاكرات والاختبار النهائي والتقييمات، والملاحظات العامة.
- **المعلم**: يسجل الدخول باسم مستخدم وكلمة مرور، يضيف الطلاب، يسجل الحضور (حاضر/غائب + ملاحظة)، ينشئ اختبارات وتقييمات ويدخل الدرجات مع ملاحظات للطالب، ويكتب ملاحظات عامة عن كل طالب ويطّلع على تقرير شامل.

## التشغيل محلياً

يتطلب قاعدة بيانات PostgreSQL (مجانية من [Neon](https://neon.tech)).

```bash
npm install
```

أنشئ ملف `.env`:

```
DATABASE_URL=postgresql://user:pass@host/db?sslmode=require
TEACHER_USERNAME=admin
TEACHER_PASSWORD=admin123
PORT=3000
```

ثم:

```bash
npm start
```

- واجهة الطالب: http://localhost:3000
- لوحة المعلم: http://localhost:3000/teacher.html

## النشر على Render (مجاني)

1. أنشئ حساباً على [Neon](https://neon.tech) → New Project → انسخ **connection string**.
2. ادفع الكود على GitHub (أو استخدم `git init` + push).
3. على [Render](https://render.com): **New → Web Service** → اربط المستودع.
   - Build Command: `npm install`
   - Start Command: `npm start`
4. في **Environment** أضف المتغيرات:
   - `DATABASE_URL` = رابط Neon
   - `TEACHER_USERNAME` و `TEACHER_PASSWORD` = بيانات دخولك (غيّر كلمة المرور الافتراضية!)
5. Deploy — سيعطيك Render رابطاً مثل `https://your-app.onrender.com`.

ملاحظة: أول تشغيل على Render قد يستغرق ~30 ثانية (خطة مجانية تبطئ عند الخمول).

## تغيير كلمة مرور المعلم

كلمة المرور تُخزَّن مشفّرة (scrypt). لتغييرها عدّل `TEACHER_PASSWORD` في متغيرات البيئة ثم احذف حساب المعلم من قاعدة البيانات ليُعاد إنشاؤه، أو نفّذ:

```sql
DELETE FROM teachers;
```

(سيُنشأ الحساب مجدداً عند أول تشغيل بالإعدادات الجديدة.)
