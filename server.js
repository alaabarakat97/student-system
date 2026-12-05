require('dotenv').config();
const express = require('express');
const multer = require('multer');
const XLSX = require('xlsx');
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } });
const cookieParser = require('cookie-parser');
const path = require('path');
const { query: q } = require('./db');
const { verifyPassword, randomToken } = require('./auth');

const app = express();
app.use(express.json());
app.use(cookieParser());

async function bumpVisits() {
  const cur = await q("SELECT value FROM settings WHERE key = 'site_visits'");
  const v = (cur.length ? parseInt(cur[0].value, 10) || 0 : 0) + 1;
  await q(
    "INSERT INTO settings (key, value) VALUES ('site_visits', $1) ON CONFLICT (key) DO UPDATE SET value = $1",
    [String(v)]
  );
  return v;
}

app.use((req, res, next) => {
  if (req.method === 'GET' && ['/', '/index.html', '/student.html', '/teacher.html'].includes(req.path)) {
    bumpVisits().catch(() => {});
  }
  next();
});

app.use(express.static(path.join(__dirname, 'public'), {
  setHeaders: (res, filePath) => {
    if (/\.(html|js|css)$/.test(filePath)) {
      res.setHeader('Cache-Control', 'no-store');
    }
  },
}));

const COOKIE = 'session';

async function getSession(req) {
  const token = req.cookies[COOKIE];
  if (!token) return null;
  const rows = await q('SELECT * FROM sessions WHERE token = $1', [token]);
  return rows[0] || null;
}

function requireTeacher(req, res, next) {
  getSession(req).then(s => {
    if (!s || s.role !== 'teacher') return res.status(401).json({ error: 'unauthorized' });
    req.session = s;
    next();
  }).catch(next);
}

function requireStudent(req, res, next) {
  getSession(req).then(s => {
    if (!s || s.role !== 'student') return res.status(401).json({ error: 'unauthorized' });
    req.session = s;
    next();
  }).catch(next);
}

async function setSession(res, role, refId) {
  const token = randomToken();
  await q('INSERT INTO sessions (token, role, ref_id) VALUES ($1,$2,$3)', [token, role, refId]);
  res.cookie(COOKIE, token, { httpOnly: true, sameSite: 'lax', maxAge: 30 * 24 * 3600 * 1000 });
}

// ---------- Auth ----------
app.post('/api/teacher/login', async (req, res) => {
  const { username, password } = req.body || {};
  const rows = await q('SELECT * FROM teachers WHERE username = $1', [username]);
  if (!rows[0] || !verifyPassword(password || '', rows[0].pass_hash)) {
    return res.status(401).json({ error: 'بيانات الدخول غير صحيحة' });
  }
  await setSession(res, 'teacher', rows[0].id);
  res.json({ ok: true });
});

// ---------- Student join requests ----------
app.post('/api/student/request', async (req, res) => {
  const { full_name, uni_number, class_num } = req.body || {};
  if (!full_name) return res.status(400).json({ error: 'الاسم الثلاثي مطلوب' });
  const uni = (uni_number || '').trim();
  const cls = class_num === '' || class_num === undefined ? null : class_num;
  if (uni) {
    const ex = await q('SELECT id FROM students WHERE uni_number = $1', [uni]);
    if (ex.length) return res.status(400).json({ error: 'هذا الرقم مسجل مسبقاً — يمكنك الدخول مباشرة' });
    const dup = await q("SELECT id FROM student_requests WHERE uni_number = $1 AND status = 'pending'", [uni]);
    if (dup.length) return res.status(400).json({ error: 'يوجد طلب قيد المراجعة لهذا الرقم' });
  }
  const token = randomToken();
  const rows = await q(
    'INSERT INTO student_requests (full_name, uni_number, class_num, token) VALUES ($1,$2,$3,$4) RETURNING id',
    [full_name, uni, cls, token]);
  res.json({ ok: true, id: rows[0].id, token });
});

app.get('/api/student/request-status', async (req, res) => {
  const token = req.query.token;
  if (!token) return res.status(400).json({ error: 'missing token' });
  const r = (await q('SELECT status, uni_number FROM student_requests WHERE token = $1', [token]))[0];
  if (!r) return res.status(404).json({ error: 'not found' });
  res.json(r);
});

app.get('/api/teacher/requests', requireTeacher, async (req, res) => {
  res.json(await q(
    "SELECT * FROM student_requests ORDER BY CASE WHEN status = 'pending' THEN 0 ELSE 1 END, created_at DESC"
  ));
});

app.post('/api/teacher/requests/:id/approve', requireTeacher, async (req, res) => {
  const r = (await q('SELECT * FROM student_requests WHERE id = $1', [req.params.id]))[0];
  if (!r) return res.status(404).json({ error: 'الطلب غير موجود' });
  if (r.status !== 'pending') return res.status(400).json({ error: 'تمت معالجة هذا الطلب مسبقاً' });
  let uni = r.uni_number;
  if (!uni) {
    do {
      uni = 'temp_' + Math.floor(100000 + Math.random() * 900000);
    } while ((await q('SELECT id FROM students WHERE uni_number = $1', [uni])).length);
  }
  try {
    await q('INSERT INTO students (full_name, uni_number, class_num) VALUES ($1,$2,$3)',
      [r.full_name, uni, r.class_num]);
  } catch (e) {
    if (e.code === '23505' || e.code === 'SQLITE_CONSTRAINT_UNIQUE') {
      return res.status(400).json({ error: 'هذا الرقم مسجل مسبقاً في قائمة الطلاب' });
    }
    throw e;
  }
  await q("UPDATE student_requests SET status = 'approved', uni_number = $2 WHERE id = $1", [r.id, uni]);
  res.json({ ok: true, uni_number: uni });
});

app.post('/api/teacher/requests/:id/reject', requireTeacher, async (req, res) => {
  await q("UPDATE student_requests SET status = 'rejected' WHERE id = $1 AND status = 'pending'", [req.params.id]);
  res.json({ ok: true });
});

app.post('/api/student/login', async (req, res) => {
  const uni = String((req.body || {}).uni_number || '').trim();
  const rows = await q('SELECT * FROM students WHERE uni_number = $1', [uni]);
  if (!rows[0]) return res.status(401).json({ error: 'الرقم الجامعي غير موجود' });
  await setSession(res, 'student', rows[0].id);
  res.json({ ok: true, name: rows[0].full_name });
});

app.post('/api/logout', async (req, res) => {
  const token = req.cookies[COOKIE];
  if (token) await q('DELETE FROM sessions WHERE token = $1', [token]);
  res.clearCookie(COOKIE);
  res.json({ ok: true });
});

// ---------- Teacher: students ----------
app.get('/api/teacher/students', requireTeacher, async (req, res) => {
  const rows = await q('SELECT * FROM students ORDER BY full_name');
  res.json(rows);
});

app.post('/api/teacher/students', requireTeacher, async (req, res) => {
  const { full_name, uni_number, class_num } = req.body || {};
  if (!full_name || !uni_number) return res.status(400).json({ error: 'الاسم والرقم الجامعي مطلوبان' });
  try {
    const rows = await q(
      'INSERT INTO students (full_name, uni_number, class_num) VALUES ($1,$2,$3) RETURNING *',
      [full_name, uni_number, class_num === '' || class_num === undefined ? null : class_num]);
    res.json(rows[0]);
  } catch (e) {
    if ((e.code === '23505' || e.code === 'SQLITE_CONSTRAINT_UNIQUE')) return res.status(400).json({ error: 'هذا الرقم الجامعي مسجل مسبقاً' });
    throw e;
  }
});

app.post('/api/teacher/students/import', requireTeacher, upload.single('file'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'ارفع ملف Excel أو CSV' });
    const wb = XLSX.read(req.file.buffer, { type: 'buffer' });
    const ws = wb.Sheets[wb.SheetNames[0]];
    const rows = XLSX.utils.sheet_to_json(ws, { header: 1, defval: '' });
    if (!rows.length) return res.status(400).json({ error: 'الملف فارغ' });

    // Detect header row (Arabic or English: num/name/cat, رقم/اسم/فئة)
    let startIdx = 0, uniIdx = 0, nameIdx = 1, classIdx = 2;
    const first = rows[0].map(c => String(c).trim().toLowerCase());
    const hasHeader = first.some(c => /رقم|اسم|فئة|جامعي|num|name|cat|class/.test(c));
    if (hasHeader) {
      uniIdx = first.findIndex(c => /رقم|جامعي|num|^id$/.test(c));
      nameIdx = first.findIndex(c => /اسم|name/.test(c));
      classIdx = first.findIndex(c => /فئة|cat|class/.test(c));
      if (uniIdx < 0 || nameIdx < 0) return res.status(400).json({ error: 'أعمدة الملف لازم تحتوي: الرقم الجامعي والاسم' });
      startIdx = 1;
    }

    const existing = new Set((await q('SELECT uni_number FROM students')).map(s => String(s.uni_number)));
    let added = 0, skipped = 0, invalid = 0;

    for (let i = startIdx; i < rows.length; i++) {
      const r = rows[i];
      const uni = String(r[uniIdx] ?? '').trim();
      const name = String(r[nameIdx] ?? '').trim();
      const clsRaw = classIdx >= 0 ? String(r[classIdx] ?? '').trim() : '';
      const cls = clsRaw === '' ? null : parseInt(clsRaw, 10);
      if (!uni || !name) { if (uni || name) invalid++; continue; }
      if (existing.has(uni)) { skipped++; continue; }
      try {
        await q('INSERT INTO students (full_name, uni_number, class_num) VALUES ($1,$2,$3)', [name, uni, Number.isNaN(cls) ? null : cls]);
        existing.add(uni);
        added++;
      } catch (e) { skipped++; }
    }
    res.json({ added, skipped, invalid });
  } catch (e) {
    res.status(400).json({ error: 'تعذر قراءة الملف: ' + e.message });
  }
});

app.put('/api/teacher/students/:id', requireTeacher, async (req, res) => {
  const { full_name, uni_number, class_num } = req.body || {};
  try {
    const rows = await q(
      'UPDATE students SET full_name=$1, uni_number=$2, class_num=$3 WHERE id=$4 RETURNING *',
      [full_name, uni_number, class_num === '' || class_num === undefined ? null : class_num, req.params.id]
    );
    res.json(rows[0]);
  } catch (e) {
    if ((e.code === '23505' || e.code === 'SQLITE_CONSTRAINT_UNIQUE')) return res.status(400).json({ error: 'هذا الرقم الجامعي مسجل مسبقاً' });
    throw e;
  }
});

app.post('/api/teacher/students/:id/temp-number', requireTeacher, async (req, res) => {
  const s = (await q('SELECT * FROM students WHERE id = $1', [req.params.id]))[0];
  if (!s) return res.status(404).json({ error: 'الطالب غير موجود' });
  let uni;
  do {
    uni = 'temp_' + Math.floor(100000 + Math.random() * 900000);
  } while (uni === s.uni_number ||
    (await q('SELECT id FROM students WHERE uni_number = $1', [uni])).length);
  await q('UPDATE students SET uni_number = $1 WHERE id = $2', [uni, s.id]);
  res.json({ uni_number: uni });
});

app.delete('/api/teacher/students/all', requireTeacher, async (req, res) => {
  await q('DELETE FROM students');
  res.json({ ok: true });
});

app.delete('/api/teacher/students/:id', requireTeacher, async (req, res) => {
  await q('DELETE FROM students WHERE id=$1', [req.params.id]);
  res.json({ ok: true });
});

// ---------- Teacher: attendance ----------
app.get('/api/teacher/attendance', requireTeacher, async (req, res) => {
  const rows = await q(`
    SELECT a.*, s.full_name, s.uni_number
    FROM attendance a JOIN students s ON s.id = a.student_id
    ORDER BY a.date DESC, s.full_name
  `);
  res.json(rows);
});

app.post('/api/teacher/attendance', requireTeacher, async (req, res) => {
  const { student_id, date, status, note } = req.body || {};
  if (!student_id || !date || !['present', 'absent'].includes(status)) {
    return res.status(400).json({ error: 'بيانات غير صحيحة' });
  }
  const rows = await q(`
    INSERT INTO attendance (student_id, date, status, note) VALUES ($1,$2,$3,$4)
    ON CONFLICT (student_id, date)
    DO UPDATE SET status=$3, note=$4
    RETURNING *
  `, [student_id, date, status, note || '']);
  res.json(rows[0]);
});

app.delete('/api/teacher/attendance/:id', requireTeacher, async (req, res) => {
  await q('DELETE FROM attendance WHERE id=$1', [req.params.id]);
  res.json({ ok: true });
});

const normDateVal = v => {
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  if (typeof v === 'number' && v > 20000) {
    const d = XLSX.SSF.parse_date_code(v);
    if (d) return `${d.y}-${String(d.m).padStart(2, '0')}-${String(d.d).padStart(2, '0')}`;
  }
  const s = String(v ?? '').trim();
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  m = s.match(/^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{4})/);
  if (m) return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  return null;
};
const normStatusVal = v => {
  const s = String(v ?? '').trim().toLowerCase();
  if (['نعم', 'true', '1', 'yes', 'y', 'حاضر', 'present', 'p'].includes(s)) return 'present';
  if (['لا', 'false', '0', 'no', 'n', 'غائب', 'absent', 'a'].includes(s)) return 'absent';
  return null;
};

app.get('/api/teacher/attendance/template', requireTeacher, async (req, res) => {
  const students = await q('SELECT full_name, uni_number FROM students ORDER BY full_name');
  let dates = [];
  if (req.query.from && req.query.to) {
    const d1 = new Date(req.query.from), d2 = new Date(req.query.to);
    if (!isNaN(d1) && !isNaN(d2) && d1 <= d2) {
      for (let d = new Date(d1); d <= d2 && dates.length < 30; d.setDate(d.getDate() + 7)) {
        dates.push(d.toISOString().slice(0, 10));
      }
    }
  }
  const header = ['الرقم الجامعي', 'الاسم', ...dates];
  const ws = XLSX.utils.aoa_to_sheet([
    header,
    ...students.map(s => [s.uni_number, s.full_name, ...dates.map(() => '')]),
  ]);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'الحضور');
  const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', 'attachment; filename="attendance_template.xlsx"');
  res.send(buf);
});

app.post('/api/teacher/attendance/import', requireTeacher, upload.single('file'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'ارفع ملف Excel أو CSV' });
    const wb = XLSX.read(req.file.buffer, { type: 'buffer' });
    const rows = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1, defval: '' });
    if (!rows.length) return res.status(400).json({ error: 'الملف فارغ' });

    const students = await q('SELECT id, uni_number FROM students');
    const map = new Map(students.map(s => [String(s.uni_number), s.id]));
    const upsert = (sid, date, status) => q(
      `INSERT INTO attendance (student_id, date, status, note) VALUES ($1,$2,$3,'')
       ON CONFLICT (student_id, date) DO UPDATE SET status=$3`,
      [sid, date, status]
    );

    let added = 0, skipped = 0, invalid = 0;
    const errs = [];
    const bad = (msg) => { if (errs.length < 5) errs.push(msg); };

    // Format A: header row, columns = dates (template format)
    const headerRaw = rows[0];
    const uniI = headerRaw.findIndex(c => /رقم|uni|num|^id$/i.test(String(c).trim()));
    const dateCols = [];
    headerRaw.forEach((c, j) => {
      if (j === uniI) return;
      const d = normDateVal(c);
      if (d) dateCols.push({ j, date: d });
    });
    if (uniI >= 0 && dateCols.length) {
      for (let i = 1; i < rows.length; i++) {
        const r = rows[i];
        const uni = String(r[uniI] ?? '').trim();
        if (!uni) continue;
        const sid = map.get(uni);
        if (!sid) { skipped++; bad(`سطر ${i + 1}: الرقم ${uni} غير موجود`); continue; }
        let rowAdded = 0;
        for (const { j, date } of dateCols) {
          const cell = r[j];
          if (cell === '' || cell === null || cell === undefined) continue;
          const status = normStatusVal(cell);
          if (!status) { invalid++; bad(`سطر ${i + 1}، عمود ${date}: قيمة غير صحيحة "${cell}"`); continue; }
          await upsert(sid, date, status);
          added++; rowAdded++;
        }
        if (!rowAdded && !invalid) skipped++;
      }
      return res.json({ added, skipped, invalid, errors: errs });
    }

    // Format B: uni, date, status columns
    const first = headerRaw.map(c => String(c).trim().toLowerCase());
    let start = 0, uI = 0, dI = 2, sI = 3;
    const hasHeader = first.some(c => /رقم|اسم|تاريخ|حضور|غياب|uni|name|date|status|present|absent/.test(c));
    if (hasHeader) {
      uI = first.findIndex(c => /رقم|uni|num|^id$/.test(c));
      dI = first.findIndex(c => /تاريخ|date/.test(c));
      sI = first.findIndex(c => /حضور|حالة|status|present|absent/.test(c));
      if (uI < 0 || dI < 0 || sI < 0) {
        return res.status(400).json({ error: 'الأعمدة المطلوبة: الرقم الجامعي، التاريخ، الحضور' });
      }
      start = 1;
    }
    for (let i = start; i < rows.length; i++) {
      const r = rows[i];
      const uni = String(r[uI] ?? '').trim();
      if (!uni && !String(r[dI] ?? '').trim() && !String(r[sI] ?? '').trim()) continue;
      const sid = map.get(uni);
      const date = normDateVal(r[dI]);
      const status = normStatusVal(r[sI]);
      if (!sid) { skipped++; bad(`سطر ${i + 1}: الرقم ${uni} غير موجود`); continue; }
      if (!date || !status) { invalid++; bad(`سطر ${i + 1}: تاريخ أو حالة غير صحيحة`); continue; }
      await upsert(sid, date, status);
      added++;
    }
    res.json({ added, skipped, invalid, errors: errs });
  } catch (e) {
    res.status(400).json({ error: 'تعذر قراءة الملف: ' + e.message });
  }
});

// ---------- Teacher: assessments & grades ----------
app.get('/api/teacher/assessments', requireTeacher, async (req, res) => {
  const [a, g] = await Promise.all([
    q(`
      SELECT a.*, COUNT(g.id) AS graded
      FROM assessments a LEFT JOIN grades g ON g.assessment_id = a.id
      GROUP BY a.id ORDER BY a.date DESC NULLS LAST, a.id DESC
    `),
    q(`
      SELECT g.assessment_id, g.student_id, g.grade, g.comment, g.submitted
      FROM grades g
    `),
  ]);
  const byAssessment = {};
  for (const row of g) {
    (byAssessment[row.assessment_id] = byAssessment[row.assessment_id] || {})[row.student_id] = row;
  }
  res.json(a.map(x => ({ ...x, _grades: byAssessment[x.id] || {} })));
});

app.post('/api/teacher/assessments', requireTeacher, async (req, res) => {
  const { title, category, max_grade, date } = req.body || {};
  if (!title || !['quiz', 'final'].includes(category)) {
    return res.status(400).json({ error: 'بيانات غير صحيحة' });
  }
  const rows = await q(
    'INSERT INTO assessments (title, category, max_grade, date) VALUES ($1,$2,$3,$4) RETURNING *',
    [title, category, max_grade || 100, date || null]
  );
  res.json(rows[0]);
});

app.delete('/api/teacher/assessments/:id', requireTeacher, async (req, res) => {
  await q('DELETE FROM assessments WHERE id=$1', [req.params.id]);
  res.json({ ok: true });
});

app.post('/api/teacher/grades', requireTeacher, async (req, res) => {
  const { assessment_id, student_id, grade, comment, submitted } = req.body || {};
  if (!assessment_id || !student_id) return res.status(400).json({ error: 'بيانات غير صحيحة' });
  const g = grade === '' || grade === null || grade === undefined ? null : Number(grade);
  const sub = submitted === 0 || submitted === false || submitted === '0' ? 0 : 1;
  const rows = await q(`
    INSERT INTO grades (assessment_id, student_id, grade, comment, submitted) VALUES ($1,$2,$3,$4,$5)
    ON CONFLICT (assessment_id, student_id)
    DO UPDATE SET grade=$3, comment=$4, submitted=$5
    RETURNING *
  `, [assessment_id, student_id, g, comment || '', sub]);
  res.json(rows[0]);
});

// ---------- Evaluations (per-student entries) ----------
async function getEvalSettings() {
  const rows = await q('SELECT key, value FROM settings');
  const s = {};
  for (const r of rows) s[r.key] = r.value;
  return {
    threshold: Number(s.eval_threshold ?? 6),
    max: Number(s.eval_max ?? 10),
  };
}

app.get('/api/teacher/visits', requireTeacher, async (req, res) => {
  const cur = await q("SELECT value FROM settings WHERE key = 'site_visits'");
  res.json({ count: cur.length ? parseInt(cur[0].value, 10) || 0 : 0 });
});

app.get('/api/teacher/eval-settings', requireTeacher, async (req, res) => {
  res.json(await getEvalSettings());
});

app.post('/api/teacher/eval-settings', requireTeacher, async (req, res) => {
  const { threshold, max } = req.body || {};
  for (const [k, v] of [['eval_threshold', threshold], ['eval_max', max]]) {
    if (v !== undefined && v !== '' && v !== null) {
      await q('INSERT INTO settings (key, value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value=$2', [k, String(v)]);
    }
  }
  res.json(await getEvalSettings());
});

app.post('/api/teacher/student-evals', requireTeacher, async (req, res) => {
  const { student_id, grade, comment } = req.body || {};
  if (!student_id) return res.status(400).json({ error: 'بيانات غير صحيحة' });
  const g = grade === '' || grade === null || grade === undefined ? null : Number(grade);
  const rows = await q(
    'INSERT INTO student_evals (student_id, grade, comment) VALUES ($1,$2,$3) RETURNING *',
    [student_id, g, comment || '']);
  res.json(rows[0]);
});

app.delete('/api/teacher/student-evals/:id', requireTeacher, async (req, res) => {
  await q('DELETE FROM student_evals WHERE id=$1', [req.params.id]);
  res.json({ ok: true });
});

// ---------- Teacher: general comments ----------
app.post('/api/teacher/comments', requireTeacher, async (req, res) => {
  const { student_id, body } = req.body || {};
  if (!student_id || !body) return res.status(400).json({ error: 'بيانات غير صحيحة' });
  const rows = await q(
    'INSERT INTO comments (student_id, body) VALUES ($1,$2) RETURNING *', [student_id, body]);
  res.json(rows[0]);
});

app.delete('/api/teacher/comments/:id', requireTeacher, async (req, res) => {
  await q('DELETE FROM comments WHERE id=$1', [req.params.id]);
  res.json({ ok: true });
});

// ---------- Teacher: full report per student ----------
app.get('/api/teacher/report/:studentId', requireTeacher, async (req, res) => {
  const id = req.params.studentId;
  const [att, grades, comments, student, evals, evalSettings, sn] = await Promise.all([
    q('SELECT * FROM attendance WHERE student_id=$1 ORDER BY date DESC', [id]),
    q(`
      SELECT g.*, a.title, a.category, a.max_grade, a.date
      FROM grades g JOIN assessments a ON a.id = g.assessment_id
      WHERE g.student_id=$1 ORDER BY a.date DESC NULLS LAST
    `, [id]),
    q('SELECT * FROM comments WHERE student_id=$1 ORDER BY created_at DESC', [id]),
    q('SELECT * FROM students WHERE id=$1', [id]),
    q('SELECT * FROM student_evals WHERE student_id=$1 ORDER BY id DESC', [id]),
    getEvalSettings(),
    q('SELECT * FROM student_notes WHERE student_id=$1 ORDER BY id DESC', [id]),
  ]);
  res.json({
    student: student[0],
    attendance: att,
    grades,
    comments,
    evals,
    evalSettings,
    studentNotes: sn,
  });
});

// ---------- Student: own notes ----------
app.post('/api/student/notes', requireStudent, async (req, res) => {
  const body = String((req.body || {}).body || '').trim();
  if (!body) return res.status(400).json({ error: 'اكتب ملاحظة أولاً' });
  const rows = await q(
    'INSERT INTO student_notes (student_id, body) VALUES ($1,$2) RETURNING *',
    [req.session.ref_id, body]);
  res.json(rows[0]);
});

app.delete('/api/student/notes/:id', requireStudent, async (req, res) => {
  const rows = await q('SELECT * FROM student_notes WHERE id=$1 AND student_id=$2', [req.params.id, req.session.ref_id]);
  if (!rows[0]) return res.status(404).json({ error: 'الملاحظة غير موجودة' });
  if (rows[0].is_read) {
    return res.status(403).json({ error: 'هذه الملاحظة تمت قراءتها — لا يمكن حذفها' });
  }
  const created = rows[0].created_at;
  const t = created instanceof Date ? created : new Date(String(created).replace(' ', 'T') + 'Z');
  const ageHours = (Date.now() - t.getTime()) / 3600000;
  if (ageHours > 8) {
    return res.status(403).json({ error: 'لا يمكن حذف الملاحظة بعد مرور 8 ساعات — تواصل مع الأستاذ' });
  }
  await q('DELETE FROM student_notes WHERE id=$1', [req.params.id]);
  res.json({ ok: true });
});

// ---------- Teacher: view student notes ----------
app.get('/api/teacher/notes', requireTeacher, async (req, res) => {
  const rows = await q(`
    SELECT n.*, s.full_name, s.uni_number
    FROM student_notes n JOIN students s ON s.id = n.student_id
    ORDER BY n.id DESC
  `);
  res.json(rows);
});

app.delete('/api/teacher/notes/:id', requireTeacher, async (req, res) => {
  await q('DELETE FROM student_notes WHERE id=$1', [req.params.id]);
  res.json({ ok: true });
});

app.post('/api/teacher/notes/:id/reply', requireTeacher, async (req, res) => {
  const reply = String((req.body || {}).reply || '').trim();
  if (!reply) return res.status(400).json({ error: 'اكتب الرد أولاً' });
  const rows = await q(
    'UPDATE student_notes SET teacher_reply=$1, is_read=1 WHERE id=$2 RETURNING *', [reply, req.params.id]);
  res.json(rows[0]);
});

app.post('/api/teacher/notes/:id/read', requireTeacher, async (req, res) => {
  await q('UPDATE student_notes SET is_read=1 WHERE id=$1', [req.params.id]);
  res.json({ ok: true });
});

// ---------- Student: own data ----------
app.get('/api/student/me', requireStudent, async (req, res) => {
  const id = req.session.ref_id;
  const [student, att, grades, comments, evals, evalSettings, notes] = await Promise.all([
    q('SELECT * FROM students WHERE id=$1', [id]),
    q('SELECT * FROM attendance WHERE student_id=$1 ORDER BY date DESC', [id]),
    q(`
      SELECT a.id AS assessment_id, a.title, a.category, a.max_grade, a.date,
             g.grade, g.comment, g.submitted
      FROM assessments a
      LEFT JOIN grades g ON g.assessment_id = a.id AND g.student_id = $1
      ORDER BY a.date DESC NULLS LAST
    `, [id]),
    q('SELECT * FROM comments WHERE student_id=$1 ORDER BY created_at DESC', [id]),
    q('SELECT * FROM student_evals WHERE student_id=$1 ORDER BY id DESC', [id]),
    getEvalSettings(),
    q('SELECT * FROM student_notes WHERE student_id=$1 ORDER BY id DESC', [id]),
  ]);
  res.json({
    student: student[0],
    attendance: att,
    grades,
    comments,
    evals,
    evalSettings,
    notes,
  });
});

module.exports = app;

if (require.main === module) {
  const PORT = process.env.PORT || 3000;
  app.listen(PORT, () => console.log(`Server running on port ${PORT}`));
}
