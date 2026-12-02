require('dotenv').config();
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const cors = require('cors');
const XLSX = require('xlsx');
const JSZip = require('jszip');
const {
  initDatabase,
  getDbStatus,
  query,
  listDatabaseObjects,
  getTableOrViewData,
  executeRawConsoleQuery
} = require('./db/database');

const app = express();
const PORT = Number(process.env.PORT || 3000);
const MANAGER_PASSWORD = process.env.MANAGER_PASSWORD || '1234';
const MANAGER_SECRET =
  process.env.MANAGER_SECRET ||
  crypto.createHash('sha256').update(`medcore-mgr-secret-${MANAGER_PASSWORD}`).digest('hex');
const MANAGER_COOKIE = 'medcore_mgr_token';

app.use(cors());
app.use(express.json({ limit: '10mb' }));
app.use(express.static(path.join(__dirname, 'public')));
app.use(async (req, res, next) => {
  try {
    await initDatabase();
    next();
  } catch (err) {
    next(err);
  }
});

// ----------------------------------------------------------------------------
// Manager Signed-Token Authentication Helpers
// ----------------------------------------------------------------------------
function parseCookies(cookieHeader) {
  const cookies = {};
  if (!cookieHeader) return cookies;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    cookies[key] = decodeURIComponent(val);
  }
  return cookies;
}

function signManagerToken() {
  const payload = {
    role: 'manager',
    iat: Date.now(),
    exp: Date.now() + 12 * 60 * 60 * 1000
  };
  const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', MANAGER_SECRET).update(encoded).digest('base64url');
  return `${encoded}.${sig}`;
}

function verifyManagerToken(token) {
  if (!token || typeof token !== 'string' || !token.includes('.')) return null;
  const [encoded, sig] = token.split('.');
  if (!encoded || !sig) return null;
  const expectedSig = crypto.createHmac('sha256', MANAGER_SECRET).update(encoded).digest('base64url');
  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }
  try {
    const payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
    if (payload.role !== 'manager' || Date.now() > Number(payload.exp || 0)) {
      return null;
    }
    return payload;
  } catch {
    return null;
  }
}

function extractManagerToken(req) {
  const authHeader = req.headers.authorization || '';
  if (authHeader.startsWith('Bearer ')) {
    return authHeader.slice(7).trim();
  }
  const cookies = parseCookies(req.headers.cookie);
  return cookies[MANAGER_COOKIE] || null;
}

function requireManagerAuth(req, res, next) {
  const token = extractManagerToken(req);
  if (!token) {
    return res.status(401).json({ error: 'Unauthorized: Manager authentication required.' });
  }
  const payload = verifyManagerToken(token);
  if (!payload) {
    return res.status(403).json({ error: 'Forbidden: Invalid or expired Manager session.' });
  }
  req.manager = payload;
  next();
}

// ----------------------------------------------------------------------------
// Export Formatting Helpers (CSV & Excel .xlsx)
// ----------------------------------------------------------------------------
function escapeCsvCell(val) {
  if (val === null || val === undefined) return '';
  const str = String(val);
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function toCsvBuffer(columns, rows) {
  const cols = columns && columns.length ? columns : (rows[0] ? Object.keys(rows[0]) : []);
  const headerLine = cols.map(escapeCsvCell).join(',');
  const dataLines = rows.map((row) => cols.map((col) => escapeCsvCell(row[col])).join(','));
  const content = '\uFEFF' + [headerLine, ...dataLines].join('\r\n');
  return Buffer.from(content, 'utf8');
}

function buildWorksheet(columns, rows) {
  const cols = columns && columns.length ? columns : (rows[0] ? Object.keys(rows[0]) : []);
  let ws;
  if (rows.length > 0) {
    ws = XLSX.utils.json_to_sheet(rows, { header: cols });
  } else {
    ws = XLSX.utils.aoa_to_sheet([cols]);
  }
  ws['!cols'] = cols.map((c) => {
    const maxLen = Math.max(
      String(c).length,
      ...rows.slice(0, 200).map((r) => String(r[c] ?? '').length)
    );
    return { wch: Math.min(Math.max(maxLen + 3, 12), 48) };
  });
  return ws;
}

function toWorkbookBuffer(sheets) {
  const wb = XLSX.utils.book_new();
  for (const sheet of sheets) {
    const safeTitle = String(sheet.name).slice(0, 31).replace(/[\\/*?:[\]]/g, '_');
    const ws = buildWorksheet(sheet.columns, sheet.rows);
    XLSX.utils.book_append_sheet(wb, ws, safeTitle);
  }
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
}

// ----------------------------------------------------------------------------
// Health & Metadata
// ----------------------------------------------------------------------------
app.get('/api/health', (req, res) => {
  res.json({ ok: true, ...getDbStatus() });
});

app.get('/api/doctors', async (req, res) => {
  try {
    const rows = await query(
      'SELECT doctor_id, name, specialization, phone FROM DOCTOR ORDER BY doctor_id'
    );
    res.json({ doctors: rows });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/pharmacies', async (req, res) => {
  try {
    const rows = await query(
      'SELECT pharmacy_id, pharmacy_name, location FROM PHARMACY ORDER BY pharmacy_id'
    );
    res.json({ pharmacies: rows });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/medicines', async (req, res) => {
  try {
    const rows = await query(`
      SELECT m.medicine_id, m.med_name, m.unit_price, m.stock_qty,
             m.pharmacy_id, ph.pharmacy_name, ph.location
      FROM MEDICINE m
      JOIN PHARMACY ph ON m.pharmacy_id = ph.pharmacy_id
      ORDER BY m.medicine_id
    `);
    res.json({ medicines: rows });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/next-id/:role', async (req, res) => {
  const roleMap = {
    doctor: { table: 'DOCTOR', col: 'doctor_id', prefix: 'DOC' },
    patient: { table: 'PATIENT', col: 'patient_id', prefix: 'PAT' },
    pharmacy: { table: 'PHARMACY', col: 'pharmacy_id', prefix: 'PHR' },
    medicine: { table: 'MEDICINE', col: 'medicine_id', prefix: 'MED' }
  };
  const cfg = roleMap[req.params.role];
  if (!cfg) return res.status(400).json({ error: 'Invalid role' });

  try {
    const rows = await query(`SELECT ${cfg.col} AS id FROM ${cfg.table}`);
    let maxNum = 100;
    for (const r of rows) {
      const m = String(r.id).match(/(\d+)$/);
      if (m) {
        const n = parseInt(m[1], 10);
        if (n > maxNum) maxNum = n;
      }
    }
    res.json({ suggestedId: `${cfg.prefix}${maxNum + 1}` });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ----------------------------------------------------------------------------
// Unified Authentication: Register & Login (Doctor, Patient, Pharmacy)
// ----------------------------------------------------------------------------
app.post('/api/auth/register', async (req, res) => {
  const { role } = req.body;
  try {
    if (role === 'doctor') {
      const { doctor_id, name, specialization, phone, password } = req.body;
      if (!doctor_id || !name || !specialization || !phone || !password) {
        return res.status(400).json({ error: 'All doctor fields are required.' });
      }
      const existing = await query('SELECT doctor_id FROM DOCTOR WHERE doctor_id = ?', [doctor_id.trim()]);
      if (existing.length > 0) {
        return res.status(409).json({ error: `Doctor ID ${doctor_id} already exists.` });
      }
      await query(
        'INSERT INTO DOCTOR (doctor_id, name, specialization, phone, password) VALUES (?, ?, ?, ?, ?)',
        [doctor_id.trim(), name.trim(), specialization.trim(), phone.trim(), password]
      );
      return res.status(201).json({
        message: 'Doctor registered successfully!',
        user: { role: 'doctor', doctor_id: doctor_id.trim(), name: name.trim(), specialization: specialization.trim(), phone: phone.trim() }
      });
    }

    if (role === 'patient') {
      const { patient_id, name, dob, phone, incharge_doctor_id, password } = req.body;
      if (!patient_id || !name || !dob || !phone || !incharge_doctor_id || !password) {
        return res.status(400).json({ error: 'All patient fields including In-Charge Doctor are required.' });
      }
      const existing = await query('SELECT patient_id FROM PATIENT WHERE patient_id = ?', [patient_id.trim()]);
      if (existing.length > 0) {
        return res.status(409).json({ error: `Patient ID ${patient_id} already exists.` });
      }
      const doc = await query('SELECT doctor_id, name, specialization FROM DOCTOR WHERE doctor_id = ?', [incharge_doctor_id.trim()]);
      if (doc.length === 0) {
        return res.status(400).json({ error: 'Selected In-Charge Doctor ID does not exist.' });
      }
      await query(
        'INSERT INTO PATIENT (patient_id, name, dob, phone, incharge_doctor_id, password) VALUES (?, ?, ?, ?, ?, ?)',
        [patient_id.trim(), name.trim(), dob, phone.trim(), incharge_doctor_id.trim(), password]
      );
      return res.status(201).json({
        message: 'Patient registered successfully!',
        user: {
          role: 'patient',
          patient_id: patient_id.trim(),
          name: name.trim(),
          dob,
          phone: phone.trim(),
          incharge_doctor_id: incharge_doctor_id.trim(),
          incharge_doctor_name: doc[0].name
        }
      });
    }

    if (role === 'pharmacy') {
      const { pharmacy_id, pharmacy_name, location, password } = req.body;
      if (!pharmacy_id || !pharmacy_name || !location || !password) {
        return res.status(400).json({ error: 'All pharmacy fields are required.' });
      }
      const existing = await query('SELECT pharmacy_id FROM PHARMACY WHERE pharmacy_id = ?', [pharmacy_id.trim()]);
      if (existing.length > 0) {
        return res.status(409).json({ error: `Pharmacy ID ${pharmacy_id} already exists.` });
      }
      await query(
        'INSERT INTO PHARMACY (pharmacy_id, pharmacy_name, location, password) VALUES (?, ?, ?, ?)',
        [pharmacy_id.trim(), pharmacy_name.trim(), location.trim(), password]
      );
      return res.status(201).json({
        message: 'Pharmacy registered successfully!',
        user: { role: 'pharmacy', pharmacy_id: pharmacy_id.trim(), pharmacy_name: pharmacy_name.trim(), location: location.trim() }
      });
    }

    return res.status(400).json({ error: 'Invalid role selected.' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/auth/login', async (req, res) => {
  const { role, id, password } = req.body;
  if (!role || !id || !password) {
    return res.status(400).json({ error: 'Role, ID, and Password are required.' });
  }

  try {
    if (role === 'doctor') {
      const rows = await query(
        'SELECT doctor_id, name, specialization, phone FROM DOCTOR WHERE doctor_id = ? AND password = ?',
        [id.trim(), password]
      );
      if (rows.length === 0) return res.status(401).json({ error: 'Invalid Doctor ID or password.' });
      return res.json({ user: { role: 'doctor', ...rows[0] } });
    }

    if (role === 'patient') {
      const rows = await query(
        `SELECT p.patient_id, p.name, p.dob, p.phone, p.incharge_doctor_id,
                d.name AS incharge_doctor_name, d.specialization AS incharge_doctor_specialization, d.phone AS incharge_doctor_phone
         FROM PATIENT p
         JOIN DOCTOR d ON p.incharge_doctor_id = d.doctor_id
         WHERE p.patient_id = ? AND p.password = ?`,
        [id.trim(), password]
      );
      if (rows.length === 0) return res.status(401).json({ error: 'Invalid Patient ID or password.' });
      return res.json({ user: { role: 'patient', ...rows[0] } });
    }

    if (role === 'pharmacy') {
      const rows = await query(
        'SELECT pharmacy_id, pharmacy_name, location FROM PHARMACY WHERE pharmacy_id = ? AND password = ?',
        [id.trim(), password]
      );
      if (rows.length === 0) return res.status(401).json({ error: 'Invalid Pharmacy ID or password.' });
      return res.json({ user: { role: 'pharmacy', ...rows[0] } });
    }

    return res.status(400).json({ error: 'Invalid role.' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ----------------------------------------------------------------------------
// Patient Portal Endpoints
// ----------------------------------------------------------------------------
app.get('/api/patient/:id/overview', async (req, res) => {
  const patientId = req.params.id;
  try {
    const profileRows = await query(
      `SELECT patient_id, patient_name, dob, age, phone,
              incharge_doctor_id, incharge_doctor_name, doctor_specialization, total_visits
       FROM v_patient_summary WHERE patient_id = ?`,
      [patientId]
    );
    if (profileRows.length === 0) return res.status(404).json({ error: 'Patient not found.' });

    const appointments = await query(
      `SELECT a.appt_id, a.appt_date, a.diagnosis, a.status,
              d.doctor_id, d.name AS doctor_name, d.specialization
       FROM APPOINTMENT a
       JOIN DOCTOR d ON a.doctor_id = d.doctor_id
       WHERE a.patient_id = ?
       ORDER BY a.appt_date DESC, a.appt_id DESC`,
      [patientId]
    );

    const prescriptions = await query(
      `SELECT pr.presc_id, pr.appt_id, a.appt_date, d.name AS doctor_name,
              m.medicine_id, m.med_name, m.unit_price, pr.quantity, pr.dosage,
              ROUND(pr.quantity * m.unit_price, 2) AS line_total,
              ph.pharmacy_name, ph.location
       FROM PRESCRIPTION pr
       JOIN APPOINTMENT a ON pr.appt_id = a.appt_id
       JOIN DOCTOR d ON a.doctor_id = d.doctor_id
       JOIN MEDICINE m ON pr.medicine_id = m.medicine_id
       JOIN PHARMACY ph ON m.pharmacy_id = ph.pharmacy_id
       WHERE a.patient_id = ?
       ORDER BY pr.presc_id DESC`,
      [patientId]
    );

    res.json({ profile: profileRows[0], appointments, prescriptions });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/appointments', async (req, res) => {
  const { patient_id, doctor_id, appt_date, diagnosis } = req.body;
  if (!patient_id || !doctor_id || !appt_date) {
    return res.status(400).json({ error: 'Patient ID, Doctor ID, and Appointment Date are required.' });
  }
  try {
    const result = await query(
      `INSERT INTO APPOINTMENT (patient_id, doctor_id, appt_date, diagnosis, status)
       VALUES (?, ?, ?, ?, 'Scheduled')`,
      [patient_id, doctor_id, appt_date, diagnosis?.trim() || 'General Consultation']
    );
    res.status(201).json({ message: 'Appointment booked!', appt_id: result.insertId });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ----------------------------------------------------------------------------
// Doctor Portal Endpoints
// ----------------------------------------------------------------------------
app.get('/api/doctor/:id/overview', async (req, res) => {
  const doctorId = req.params.id;
  try {
    const workloadRows = await query(
      'SELECT * FROM v_doctor_workload WHERE doctor_id = ?',
      [doctorId]
    );
    if (workloadRows.length === 0) return res.status(404).json({ error: 'Doctor not found.' });

    const inchargePatients = await query(
      `SELECT patient_id, patient_name, dob, age, phone, total_visits
       FROM v_patient_summary
       WHERE incharge_doctor_id = ?
       ORDER BY patient_id`,
      [doctorId]
    );

    const appointments = await query(
      `SELECT a.appt_id, a.patient_id, p.name AS patient_name, p.phone AS patient_phone,
              a.appt_date, a.diagnosis, a.status
       FROM APPOINTMENT a
       JOIN PATIENT p ON a.patient_id = p.patient_id
       WHERE a.doctor_id = ?
       ORDER BY a.appt_date DESC, a.appt_id DESC`,
      [doctorId]
    );

    const prescriptions = await query(
      `SELECT pr.presc_id, pr.appt_id, p.name AS patient_name, m.med_name,
              pr.quantity, pr.dosage, ROUND(pr.quantity * m.unit_price, 2) AS line_total
       FROM PRESCRIPTION pr
       JOIN APPOINTMENT a ON pr.appt_id = a.appt_id
       JOIN PATIENT p ON a.patient_id = p.patient_id
       JOIN MEDICINE m ON pr.medicine_id = m.medicine_id
       WHERE a.doctor_id = ?
       ORDER BY pr.presc_id DESC`,
      [doctorId]
    );

    res.json({
      workload: workloadRows[0],
      inchargePatients,
      appointments,
      prescriptions
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.patch('/api/appointments/:apptId', async (req, res) => {
  const { diagnosis, status } = req.body;
  try {
    await query(
      'UPDATE APPOINTMENT SET diagnosis = ?, status = ? WHERE appt_id = ?',
      [diagnosis || 'Consultation Updated', status || 'Completed', req.params.apptId]
    );
    res.json({ message: 'Appointment updated!' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/prescriptions', async (req, res) => {
  const { appt_id, medicine_id, quantity, dosage } = req.body;
  const qty = Number(quantity);
  if (!appt_id || !medicine_id || !qty || qty <= 0 || !dosage) {
    return res.status(400).json({ error: 'Appointment, Medicine, positive Quantity, and Dosage are required.' });
  }

  try {
    const medRows = await query('SELECT med_name, stock_qty FROM MEDICINE WHERE medicine_id = ?', [medicine_id]);
    if (medRows.length === 0) return res.status(404).json({ error: 'Medicine not found.' });
    if (medRows[0].stock_qty < qty) {
      return res.status(400).json({
        error: `Insufficient stock for ${medRows[0].med_name} (Available: ${medRows[0].stock_qty}, Requested: ${qty}). CHECK constraint prevents negative stock.`
      });
    }

    // Inserting into PRESCRIPTION fires trg_decrement_stock_after_prescription
    const result = await query(
      'INSERT INTO PRESCRIPTION (appt_id, medicine_id, quantity, dosage) VALUES (?, ?, ?, ?)',
      [appt_id, medicine_id, qty, dosage.trim()]
    );

    const updatedMed = await query('SELECT stock_qty FROM MEDICINE WHERE medicine_id = ?', [medicine_id]);
    res.status(201).json({
      message: `Prescription #${result.insertId} issued! Trigger auto-updated ${medRows[0].med_name} stock to ${updatedMed[0].stock_qty}.`,
      presc_id: result.insertId,
      remaining_stock: updatedMed[0].stock_qty
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ----------------------------------------------------------------------------
// Pharmacy Portal Endpoints
// ----------------------------------------------------------------------------
app.get('/api/pharmacy/:id/overview', async (req, res) => {
  const pharmacyId = req.params.id;
  try {
    const summaryRows = await query(
      'SELECT * FROM v_pharmacy_revenue WHERE pharmacy_id = ?',
      [pharmacyId]
    );
    if (summaryRows.length === 0) return res.status(404).json({ error: 'Pharmacy not found.' });

    const inventory = await query(
      `SELECT medicine_id, med_name, unit_price, stock_qty
       FROM MEDICINE
       WHERE pharmacy_id = ?
       ORDER BY stock_qty ASC, medicine_id`,
      [pharmacyId]
    );

    const dispensed = await query(
      `SELECT pr.presc_id, a.appt_id, a.appt_date, p.name AS patient_name,
              d.name AS doctor_name, m.medicine_id, m.med_name, pr.quantity,
              pr.dosage, ROUND(pr.quantity * m.unit_price, 2) AS line_total
       FROM PRESCRIPTION pr
       JOIN MEDICINE m ON pr.medicine_id = m.medicine_id
       JOIN APPOINTMENT a ON pr.appt_id = a.appt_id
       JOIN PATIENT p ON a.patient_id = p.patient_id
       JOIN DOCTOR d ON a.doctor_id = d.doctor_id
       WHERE m.pharmacy_id = ?
       ORDER BY pr.presc_id DESC`,
      [pharmacyId]
    );

    res.json({
      summary: summaryRows[0],
      inventory,
      dispensed
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/medicines', async (req, res) => {
  const { medicine_id, med_name, unit_price, stock_qty, pharmacy_id } = req.body;
  if (!medicine_id || !med_name || unit_price == null || stock_qty == null || !pharmacy_id) {
    return res.status(400).json({ error: 'All medicine fields are required.' });
  }
  try {
    await query(
      'INSERT INTO MEDICINE (medicine_id, med_name, unit_price, stock_qty, pharmacy_id) VALUES (?, ?, ?, ?, ?)',
      [medicine_id.trim(), med_name.trim(), Number(unit_price), Number(stock_qty), pharmacy_id.trim()]
    );
    res.status(201).json({ message: `Medicine ${medicine_id} added to inventory!` });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.patch('/api/medicines/:medId', async (req, res) => {
  const { unit_price, stock_qty } = req.body;
  if (Number(unit_price) < 0 || Number(stock_qty) < 0) {
    return res.status(400).json({ error: 'Price and stock quantity cannot be negative.' });
  }
  try {
    await query(
      'UPDATE MEDICINE SET unit_price = ?, stock_qty = ? WHERE medicine_id = ?',
      [Number(unit_price), Number(stock_qty), req.params.medId]
    );
    res.json({ message: `Medicine ${req.params.medId} updated!` });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ----------------------------------------------------------------------------
// Manager Authentication & Protected SQL Terminal / Export Endpoints
// ----------------------------------------------------------------------------
app.post('/api/manager/login', (req, res) => {
  const provided = String(req.body?.password ?? '');
  const a = Buffer.from(provided);
  const b = Buffer.from(MANAGER_PASSWORD);
  const valid = a.length === b.length && crypto.timingSafeEqual(a, b);
  if (!valid) {
    return res.status(401).json({ error: 'Invalid Manager password.' });
  }
  const token = signManagerToken();
  res.cookie(MANAGER_COOKIE, token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: Boolean(process.env.VERCEL),
    maxAge: 12 * 60 * 60 * 1000,
    path: '/'
  });
  res.json({ ok: true, role: 'manager', token });
});

app.get('/api/manager/session', requireManagerAuth, (req, res) => {
  res.json({ ok: true, role: 'manager', exp: req.manager.exp });
});

app.post('/api/manager/logout', (req, res) => {
  res.clearCookie(MANAGER_COOKIE, { path: '/' });
  res.json({ ok: true });
});

app.get('/api/manager/tables', requireManagerAuth, async (req, res) => {
  try {
    const objects = await listDatabaseObjects();
    res.json(objects);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/sql/presets', requireManagerAuth, (req, res) => {
  res.json({
    presets: [
      {
        title: '1. Multi-Table Join: Prescription Billing',
        category: 'JOIN + Derived Attribute',
        sql: `SELECT pr.presc_id, p.name AS patient_name, d.name AS doctor_name,
       m.med_name, ph.pharmacy_name, pr.quantity, m.unit_price,
       ROUND(pr.quantity * m.unit_price, 2) AS line_total
FROM PRESCRIPTION pr
JOIN APPOINTMENT a ON pr.appt_id = a.appt_id
JOIN PATIENT p ON a.patient_id = p.patient_id
JOIN DOCTOR d ON a.doctor_id = d.doctor_id
JOIN MEDICINE m ON pr.medicine_id = m.medicine_id
JOIN PHARMACY ph ON m.pharmacy_id = ph.pharmacy_id
ORDER BY line_total DESC`
      },
      {
        title: '2. View: Doctor Workload',
        category: 'VIEW + Aggregation',
        sql: `SELECT * FROM v_doctor_workload ORDER BY total_appointments DESC`
      },
      {
        title: '3. View: Pharmacy Revenue',
        category: 'VIEW + Revenue',
        sql: `SELECT * FROM v_pharmacy_revenue ORDER BY total_revenue DESC`
      },
      {
        title: '4. View: Patient Summary',
        category: 'VIEW + Derived Age',
        sql: `SELECT * FROM v_patient_summary ORDER BY patient_id`
      },
      {
        title: '5. Subquery: Above-Average Price Medicines',
        category: 'Subquery',
        sql: `SELECT m.medicine_id, m.med_name, m.unit_price, m.stock_qty, ph.pharmacy_name
FROM MEDICINE m
JOIN PHARMACY ph ON m.pharmacy_id = ph.pharmacy_id
WHERE m.unit_price > (SELECT AVG(unit_price) FROM MEDICINE)
ORDER BY m.unit_price DESC`
      },
      {
        title: '6. GROUP BY + HAVING: Low Stock / High Demand',
        category: 'GROUP BY + HAVING',
        sql: `SELECT m.medicine_id, m.med_name, m.stock_qty,
       COALESCE(SUM(pr.quantity), 0) AS total_prescribed
FROM MEDICINE m
LEFT JOIN PRESCRIPTION pr ON m.medicine_id = pr.medicine_id
GROUP BY m.medicine_id, m.med_name, m.stock_qty
HAVING m.stock_qty <= 20 OR COALESCE(SUM(pr.quantity), 0) >= 10
ORDER BY m.stock_qty ASC`
      },
      {
        title: '7. Show Tables & Views',
        category: 'Schema Inspection',
        sql: `SHOW TABLES`
      }
    ]
  });
});

async function handleManagerSqlExecute(req, res) {
  const { sql } = req.body;
  if (!sql || !sql.trim()) {
    return res.status(400).json({ error: 'SQL query cannot be empty.' });
  }
  try {
    const result = await executeRawConsoleQuery(sql, { allowWrite: true });
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
}

app.post('/api/sql/execute', requireManagerAuth, handleManagerSqlExecute);
app.post('/api/manager/sql', requireManagerAuth, handleManagerSqlExecute);

app.post('/api/manager/export/query', requireManagerAuth, (req, res) => {
  try {
    const { columns = [], rows = [], format = 'xlsx', filename = 'query_result' } = req.body || {};
    if (!Array.isArray(rows) || !Array.isArray(columns)) {
      return res.status(400).json({ error: 'Invalid export payload.' });
    }
    const safeBase = String(filename).replace(/[^a-zA-Z0-9_-]/g, '_') || 'query_result';
    if (format === 'csv') {
      const buf = toCsvBuffer(columns, rows);
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${safeBase}.csv"`);
      return res.send(buf);
    }
    const buf = toWorkbookBuffer([{ name: 'QueryResult', columns, rows }]);
    res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    );
    res.setHeader('Content-Disposition', `attachment; filename="${safeBase}.xlsx"`);
    return res.send(buf);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/manager/export/table/:name', requireManagerAuth, async (req, res) => {
  try {
    const format = String(req.query.format || 'csv').toLowerCase();
    const tableData = await getTableOrViewData(req.params.name);
    const safeName = tableData.name.replace(/[^a-zA-Z0-9_-]/g, '_');

    if (format === 'xlsx') {
      const buf = toWorkbookBuffer([tableData]);
      res.setHeader(
        'Content-Type',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
      );
      res.setHeader('Content-Disposition', `attachment; filename="${safeName}.xlsx"`);
      return res.send(buf);
    }

    const buf = toCsvBuffer(tableData.columns, tableData.rows);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${safeName}.csv"`);
    return res.send(buf);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.get('/api/manager/export/full', requireManagerAuth, async (req, res) => {
  try {
    const format = String(req.query.format || 'xlsx').toLowerCase();
    const { tables } = await listDatabaseObjects();
    const allSheets = [];
    for (const t of tables) {
      allSheets.push(await getTableOrViewData(t.name));
    }

    if (format === 'csv' || format === 'csv-zip') {
      const zip = new JSZip();
      for (const sheet of allSheets) {
        zip.file(`${sheet.name}.csv`, toCsvBuffer(sheet.columns, sheet.rows));
      }
      const zipBuf = await zip.generateAsync({ type: 'nodebuffer' });
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Content-Disposition', 'attachment; filename="hospital_dbms_csv_export.zip"');
      return res.send(zipBuf);
    }

    const buf = toWorkbookBuffer(allSheets);
    res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    );
    res.setHeader('Content-Disposition', 'attachment; filename="hospital_dbms_full.xlsx"');
    return res.send(buf);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Fallback to index.html
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

function ensureDbReady() {
  return initDatabase();
}

if (require.main === module) {
  ensureDbReady()
    .then(() => {
      app.listen(PORT, () => {
        console.log(`Hospital DBMS Portal running at http://localhost:${PORT}`);
      });
    })
    .catch((err) => {
      console.error('Failed to start server:', err);
      process.exit(1);
    });
}

module.exports = app;
