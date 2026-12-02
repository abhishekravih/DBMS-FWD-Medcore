const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');
const initSqlJs = require('sql.js');

let mode = 'mysql'; // 'mysql' or 'sqlite-fallback'
let mysqlPool = null;
let sqlJsDb = null;
let connectionDetail = '';
let initPromise = null;

const SQLITE_PATH = process.env.VERCEL
  ? '/tmp/local_fallback.sqlite'
  : path.join(__dirname, 'local_fallback.sqlite');

const MYSQL_DDL_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS DOCTOR (
    doctor_id VARCHAR(20) PRIMARY KEY,
    name VARCHAR(100) NOT NULL,
    specialization VARCHAR(100) NOT NULL,
    phone VARCHAR(20) NOT NULL,
    password VARCHAR(100) NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS PATIENT (
    patient_id VARCHAR(20) PRIMARY KEY,
    name VARCHAR(100) NOT NULL,
    dob DATE NOT NULL,
    phone VARCHAR(20) NOT NULL,
    incharge_doctor_id VARCHAR(20) NOT NULL,
    password VARCHAR(100) NOT NULL,
    CONSTRAINT fk_patient_incharge_doctor
      FOREIGN KEY (incharge_doctor_id) REFERENCES DOCTOR(doctor_id)
      ON UPDATE CASCADE ON DELETE RESTRICT
  )`,
  `CREATE TABLE IF NOT EXISTS PHARMACY (
    pharmacy_id VARCHAR(20) PRIMARY KEY,
    pharmacy_name VARCHAR(120) NOT NULL,
    location VARCHAR(120) NOT NULL,
    password VARCHAR(100) NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS MEDICINE (
    medicine_id VARCHAR(20) PRIMARY KEY,
    med_name VARCHAR(120) NOT NULL,
    unit_price DECIMAL(10, 2) NOT NULL CHECK (unit_price >= 0),
    stock_qty INT NOT NULL CHECK (stock_qty >= 0),
    pharmacy_id VARCHAR(20) NOT NULL,
    CONSTRAINT fk_medicine_pharmacy
      FOREIGN KEY (pharmacy_id) REFERENCES PHARMACY(pharmacy_id)
      ON UPDATE CASCADE ON DELETE CASCADE
  )`,
  `CREATE TABLE IF NOT EXISTS APPOINTMENT (
    appt_id INT AUTO_INCREMENT PRIMARY KEY,
    patient_id VARCHAR(20) NOT NULL,
    doctor_id VARCHAR(20) NOT NULL,
    appt_date DATE NOT NULL,
    diagnosis VARCHAR(255) DEFAULT 'Pending Consultation',
    status VARCHAR(30) NOT NULL DEFAULT 'Scheduled',
    CONSTRAINT fk_appt_patient
      FOREIGN KEY (patient_id) REFERENCES PATIENT(patient_id)
      ON UPDATE CASCADE ON DELETE CASCADE,
    CONSTRAINT fk_appt_doctor
      FOREIGN KEY (doctor_id) REFERENCES DOCTOR(doctor_id)
      ON UPDATE CASCADE ON DELETE RESTRICT
  )`,
  `CREATE TABLE IF NOT EXISTS PRESCRIPTION (
    presc_id INT AUTO_INCREMENT PRIMARY KEY,
    appt_id INT NOT NULL,
    medicine_id VARCHAR(20) NOT NULL,
    quantity INT NOT NULL CHECK (quantity > 0),
    dosage VARCHAR(100) NOT NULL,
    CONSTRAINT fk_presc_appt
      FOREIGN KEY (appt_id) REFERENCES APPOINTMENT(appt_id)
      ON UPDATE CASCADE ON DELETE CASCADE,
    CONSTRAINT fk_presc_medicine
      FOREIGN KEY (medicine_id) REFERENCES MEDICINE(medicine_id)
      ON UPDATE CASCADE ON DELETE RESTRICT
  )`
];

function persistSqlJs() {
  if (!sqlJsDb) return;
  try {
    const data = sqlJsDb.export();
    fs.writeFileSync(SQLITE_PATH, Buffer.from(data));
  } catch {
    // Ignore persistence errors on read-only filesystems
  }
}

function sqlJsAll(sql, params = []) {
  const stmt = sqlJsDb.prepare(sql);
  try {
    if (params.length > 0) stmt.bind(params);
    const rows = [];
    while (stmt.step()) {
      rows.push(stmt.getAsObject());
    }
    return rows;
  } finally {
    stmt.free();
  }
}

function sqlJsRun(sql, params = []) {
  sqlJsDb.run(sql, params);
  const changes = sqlJsDb.getRowsModified();
  const idRes = sqlJsDb.exec('SELECT last_insert_rowid() AS id');
  const insertId = idRes.length > 0 && idRes[0].values.length > 0 ? Number(idRes[0].values[0][0]) : 0;
  persistSqlJs();
  return { insertId, affectedRows: changes };
}

async function initMySQL() {
  const host = process.env.DB_HOST;
  const port = Number(process.env.DB_PORT || 3306);
  const user = process.env.DB_USER || 'root';
  const password = process.env.DB_PASSWORD || '';
  const database = process.env.DB_NAME || 'hospital_dbms';

  if (!host) {
    throw new Error('DB_HOST not configured');
  }

  const bootstrapConn = await mysql.createConnection({
    host,
    port,
    user,
    password,
    connectTimeout: 2500
  });
  await bootstrapConn.query(`CREATE DATABASE IF NOT EXISTS \`${database}\``);
  await bootstrapConn.end();

  mysqlPool = mysql.createPool({
    host,
    port,
    user,
    password,
    database,
    waitForConnections: true,
    connectionLimit: 10,
    dateStrings: true
  });

  for (const stmt of MYSQL_DDL_STATEMENTS) {
    await mysqlPool.query(stmt);
  }

  const [triggers] = await mysqlPool.query(`SHOW TRIGGERS LIKE 'PRESCRIPTION'`);
  const hasTrigger = triggers.some((t) => t.Trigger === 'trg_decrement_stock_after_prescription');
  if (!hasTrigger) {
    await mysqlPool.query(`
      CREATE TRIGGER trg_decrement_stock_after_prescription
      AFTER INSERT ON PRESCRIPTION
      FOR EACH ROW
      BEGIN
        UPDATE MEDICINE
        SET stock_qty = stock_qty - NEW.quantity
        WHERE medicine_id = NEW.medicine_id;
      END
    `);
  }

  await mysqlPool.query(`
    CREATE OR REPLACE VIEW v_doctor_workload AS
    SELECT
      d.doctor_id,
      d.name AS doctor_name,
      d.specialization,
      COUNT(DISTINCT p.patient_id) AS incharge_patients,
      COUNT(a.appt_id) AS total_appointments,
      SUM(CASE WHEN a.status = 'Completed' THEN 1 ELSE 0 END) AS completed_appointments
    FROM DOCTOR d
    LEFT JOIN PATIENT p ON d.doctor_id = p.incharge_doctor_id
    LEFT JOIN APPOINTMENT a ON d.doctor_id = a.doctor_id
    GROUP BY d.doctor_id, d.name, d.specialization
  `);

  await mysqlPool.query(`
    CREATE OR REPLACE VIEW v_pharmacy_revenue AS
    SELECT
      ph.pharmacy_id,
      ph.pharmacy_name,
      ph.location,
      COUNT(DISTINCT m.medicine_id) AS medicine_count,
      COALESCE(SUM(pr.quantity), 0) AS units_dispensed,
      COALESCE(ROUND(SUM(pr.quantity * m.unit_price), 2), 0.00) AS total_revenue
    FROM PHARMACY ph
    LEFT JOIN MEDICINE m ON ph.pharmacy_id = m.pharmacy_id
    LEFT JOIN PRESCRIPTION pr ON m.medicine_id = pr.medicine_id
    GROUP BY ph.pharmacy_id, ph.pharmacy_name, ph.location
  `);

  await mysqlPool.query(`
    CREATE OR REPLACE VIEW v_patient_summary AS
    SELECT
      p.patient_id,
      p.name AS patient_name,
      p.dob,
      TIMESTAMPDIFF(YEAR, p.dob, CURDATE()) AS age,
      p.phone,
      d.doctor_id AS incharge_doctor_id,
      d.name AS incharge_doctor_name,
      d.specialization AS doctor_specialization,
      COUNT(a.appt_id) AS total_visits
    FROM PATIENT p
    JOIN DOCTOR d ON p.incharge_doctor_id = d.doctor_id
    LEFT JOIN APPOINTMENT a ON p.patient_id = a.patient_id
    GROUP BY p.patient_id, p.name, p.dob, p.phone, d.doctor_id, d.name, d.specialization
  `);

  const [docCount] = await mysqlPool.query('SELECT COUNT(*) AS cnt FROM DOCTOR');
  if (docCount[0].cnt === 0) {
    await seedInitialData(async (sql, params) => mysqlPool.query(sql, params));
  }

  mode = 'mysql';
  connectionDetail = `MySQL (${user}@${host}:${port}/${database})`;
}

async function initSQLiteFallback() {
  const distDir = path.dirname(require.resolve('sql.js'));
  const wasmBinary = fs.readFileSync(path.join(distDir, 'sql-wasm.wasm'));
  const SQL = await initSqlJs({ wasmBinary });

  let existingBuffer = null;
  try {
    if (fs.existsSync(SQLITE_PATH)) {
      existingBuffer = fs.readFileSync(SQLITE_PATH);
    }
  } catch {
    existingBuffer = null;
  }

  sqlJsDb = existingBuffer ? new SQL.Database(existingBuffer) : new SQL.Database();
  sqlJsDb.exec(`
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS DOCTOR (
      doctor_id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      specialization TEXT NOT NULL,
      phone TEXT NOT NULL,
      password TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS PATIENT (
      patient_id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      dob TEXT NOT NULL,
      phone TEXT NOT NULL,
      incharge_doctor_id TEXT NOT NULL,
      password TEXT NOT NULL,
      FOREIGN KEY (incharge_doctor_id) REFERENCES DOCTOR(doctor_id)
        ON UPDATE CASCADE ON DELETE RESTRICT
    );

    CREATE TABLE IF NOT EXISTS PHARMACY (
      pharmacy_id TEXT PRIMARY KEY,
      pharmacy_name TEXT NOT NULL,
      location TEXT NOT NULL,
      password TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS MEDICINE (
      medicine_id TEXT PRIMARY KEY,
      med_name TEXT NOT NULL,
      unit_price REAL NOT NULL CHECK (unit_price >= 0),
      stock_qty INTEGER NOT NULL CHECK (stock_qty >= 0),
      pharmacy_id TEXT NOT NULL,
      FOREIGN KEY (pharmacy_id) REFERENCES PHARMACY(pharmacy_id)
        ON UPDATE CASCADE ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS APPOINTMENT (
      appt_id INTEGER PRIMARY KEY AUTOINCREMENT,
      patient_id TEXT NOT NULL,
      doctor_id TEXT NOT NULL,
      appt_date TEXT NOT NULL,
      diagnosis TEXT DEFAULT 'Pending Consultation',
      status TEXT NOT NULL DEFAULT 'Scheduled',
      FOREIGN KEY (patient_id) REFERENCES PATIENT(patient_id)
        ON UPDATE CASCADE ON DELETE CASCADE,
      FOREIGN KEY (doctor_id) REFERENCES DOCTOR(doctor_id)
        ON UPDATE CASCADE ON DELETE RESTRICT
    );

    CREATE TABLE IF NOT EXISTS PRESCRIPTION (
      presc_id INTEGER PRIMARY KEY AUTOINCREMENT,
      appt_id INTEGER NOT NULL,
      medicine_id TEXT NOT NULL,
      quantity INTEGER NOT NULL CHECK (quantity > 0),
      dosage TEXT NOT NULL,
      FOREIGN KEY (appt_id) REFERENCES APPOINTMENT(appt_id)
        ON UPDATE CASCADE ON DELETE CASCADE,
      FOREIGN KEY (medicine_id) REFERENCES MEDICINE(medicine_id)
        ON UPDATE CASCADE ON DELETE RESTRICT
    );

    CREATE TRIGGER IF NOT EXISTS trg_decrement_stock_after_prescription
    AFTER INSERT ON PRESCRIPTION
    FOR EACH ROW
    BEGIN
      UPDATE MEDICINE
      SET stock_qty = stock_qty - NEW.quantity
      WHERE medicine_id = NEW.medicine_id;
    END;

    DROP VIEW IF EXISTS v_doctor_workload;
    CREATE VIEW v_doctor_workload AS
    SELECT
      d.doctor_id,
      d.name AS doctor_name,
      d.specialization,
      COUNT(DISTINCT p.patient_id) AS incharge_patients,
      COUNT(a.appt_id) AS total_appointments,
      SUM(CASE WHEN a.status = 'Completed' THEN 1 ELSE 0 END) AS completed_appointments
    FROM DOCTOR d
    LEFT JOIN PATIENT p ON d.doctor_id = p.incharge_doctor_id
    LEFT JOIN APPOINTMENT a ON d.doctor_id = a.doctor_id
    GROUP BY d.doctor_id, d.name, d.specialization;

    DROP VIEW IF EXISTS v_pharmacy_revenue;
    CREATE VIEW v_pharmacy_revenue AS
    SELECT
      ph.pharmacy_id,
      ph.pharmacy_name,
      ph.location,
      COUNT(DISTINCT m.medicine_id) AS medicine_count,
      COALESCE(SUM(pr.quantity), 0) AS units_dispensed,
      COALESCE(ROUND(SUM(pr.quantity * m.unit_price), 2), 0.00) AS total_revenue
    FROM PHARMACY ph
    LEFT JOIN MEDICINE m ON ph.pharmacy_id = m.pharmacy_id
    LEFT JOIN PRESCRIPTION pr ON m.medicine_id = pr.medicine_id
    GROUP BY ph.pharmacy_id, ph.pharmacy_name, ph.location;

    DROP VIEW IF EXISTS v_patient_summary;
    CREATE VIEW v_patient_summary AS
    SELECT
      p.patient_id,
      p.name AS patient_name,
      p.dob,
      CAST((julianday('now') - julianday(p.dob)) / 365.25 AS INTEGER) AS age,
      p.phone,
      d.doctor_id AS incharge_doctor_id,
      d.name AS incharge_doctor_name,
      d.specialization AS doctor_specialization,
      COUNT(a.appt_id) AS total_visits
    FROM PATIENT p
    JOIN DOCTOR d ON p.incharge_doctor_id = d.doctor_id
    LEFT JOIN APPOINTMENT a ON p.patient_id = a.patient_id
    GROUP BY p.patient_id, p.name, p.dob, p.phone, d.doctor_id, d.name, d.specialization;
  `);

  const countRows = sqlJsAll('SELECT COUNT(*) AS cnt FROM DOCTOR');
  if (countRows[0].cnt === 0) {
    seedInitialDataSync((sql, params) => sqlJsDb.run(sql, params));
    persistSqlJs();
  }

  mode = 'sqlite-fallback';
  connectionDetail = 'Local Embedded SQL (set DB_HOST in env for external MySQL)';
}

function getSeedRecords() {
  return {
    doctors: [
      ['DOC101', 'Dr. Ananya Rao', 'Cardiology', '9845011223', 'doc123'],
      ['DOC102', 'Dr. Karthik Shetty', 'General Medicine', '9845022334', 'doc123'],
      ['DOC103', 'Dr. Meera Nair', 'Dermatology', '9845033445', 'doc123'],
      ['DOC104', 'Dr. Vikram Kulkarni', 'Orthopedics', '9845044556', 'doc123']
    ],
    patients: [
      ['PAT101', 'Aarav Sharma', '1998-04-12', '9900112233', 'DOC101', 'pat123'],
      ['PAT102', 'Diya Menon', '2003-09-25', '9900223344', 'DOC102', 'pat123'],
      ['PAT103', 'Rohan Verma', '1987-11-05', '9900334455', 'DOC101', 'pat123'],
      ['PAT104', 'Sneha Gowda', '1995-02-18', '9900445566', 'DOC103', 'pat123'],
      ['PAT105', 'Nikhil Bhat', '1979-07-30', '9900556677', 'DOC104', 'pat123'],
      ['PAT106', 'Priya Hegde', '2001-12-09', '9900667788', 'DOC102', 'pat123']
    ],
    pharmacies: [
      ['PHR101', 'BMSCE Campus Pharmacy', 'Bull Temple Road, Block A', 'phr123'],
      ['PHR102', 'MedPlus Basavanagudi', 'Gandhi Bazaar Main Rd', 'phr123']
    ],
    medicines: [
      ['MED101', 'Atorvastatin 10mg', 18.50, 140, 'PHR101'],
      ['MED102', 'Paracetamol 650mg', 4.00, 320, 'PHR101'],
      ['MED103', 'Amoxicillin 500mg', 12.75, 18, 'PHR101'],
      ['MED104', 'Metformin 500mg', 9.25, 200, 'PHR102'],
      ['MED105', 'Cetirizine 10mg', 5.50, 15, 'PHR102'],
      ['MED106', 'Ibuprofen 400mg', 7.00, 95, 'PHR102'],
      ['MED107', 'Pantoprazole 40mg', 11.00, 160, 'PHR101'],
      ['MED108', 'Calcium D3 Tablets', 15.00, 12, 'PHR102']
    ],
    appointments: [
      ['PAT101', 'DOC101', '2026-11-18', 'Elevated Cholesterol & BP Check', 'Completed'],
      ['PAT102', 'DOC102', '2026-11-20', 'Viral Fever & Throat Infection', 'Completed'],
      ['PAT103', 'DOC101', '2026-11-22', 'Mild Chest Discomfort Follow-up', 'Completed'],
      ['PAT104', 'DOC103', '2026-11-25', 'Seasonal Allergic Dermatitis', 'Completed'],
      ['PAT105', 'DOC104', '2026-11-28', 'Lower Back Sprain', 'Completed'],
      ['PAT106', 'DOC102', '2026-12-01', 'Acute Gastritis', 'Scheduled'],
      ['PAT101', 'DOC101', '2026-12-03', 'Routine Cardiac Review', 'Scheduled']
    ],
    prescriptions: [
      [1, 'MED101', 10, '1 tablet at night'],
      [2, 'MED102', 6, '1 tablet SOS for fever'],
      [2, 'MED103', 10, '1 capsule twice daily for 5 days'],
      [3, 'MED101', 15, '1 tablet daily after dinner'],
      [4, 'MED105', 10, '1 tablet at bedtime'],
      [5, 'MED106', 8, '1 tablet after meals'],
      [5, 'MED108', 10, '1 tablet every morning']
    ]
  };
}

async function seedInitialData(execFn) {
  const s = getSeedRecords();
  for (const r of s.doctors) {
    await execFn('INSERT INTO DOCTOR (doctor_id, name, specialization, phone, password) VALUES (?, ?, ?, ?, ?)', r);
  }
  for (const r of s.patients) {
    await execFn('INSERT INTO PATIENT (patient_id, name, dob, phone, incharge_doctor_id, password) VALUES (?, ?, ?, ?, ?, ?)', r);
  }
  for (const r of s.pharmacies) {
    await execFn('INSERT INTO PHARMACY (pharmacy_id, pharmacy_name, location, password) VALUES (?, ?, ?, ?)', r);
  }
  for (const r of s.medicines) {
    await execFn('INSERT INTO MEDICINE (medicine_id, med_name, unit_price, stock_qty, pharmacy_id) VALUES (?, ?, ?, ?, ?)', r);
  }
  for (const r of s.appointments) {
    await execFn('INSERT INTO APPOINTMENT (patient_id, doctor_id, appt_date, diagnosis, status) VALUES (?, ?, ?, ?, ?)', r);
  }
  for (const r of s.prescriptions) {
    await execFn('INSERT INTO PRESCRIPTION (appt_id, medicine_id, quantity, dosage) VALUES (?, ?, ?, ?)', r);
  }
}

function seedInitialDataSync(execFn) {
  const s = getSeedRecords();
  for (const r of s.doctors) {
    execFn('INSERT INTO DOCTOR (doctor_id, name, specialization, phone, password) VALUES (?, ?, ?, ?, ?)', r);
  }
  for (const r of s.patients) {
    execFn('INSERT INTO PATIENT (patient_id, name, dob, phone, incharge_doctor_id, password) VALUES (?, ?, ?, ?, ?, ?)', r);
  }
  for (const r of s.pharmacies) {
    execFn('INSERT INTO PHARMACY (pharmacy_id, pharmacy_name, location, password) VALUES (?, ?, ?, ?)', r);
  }
  for (const r of s.medicines) {
    execFn('INSERT INTO MEDICINE (medicine_id, med_name, unit_price, stock_qty, pharmacy_id) VALUES (?, ?, ?, ?, ?)', r);
  }
  for (const r of s.appointments) {
    execFn('INSERT INTO APPOINTMENT (patient_id, doctor_id, appt_date, diagnosis, status) VALUES (?, ?, ?, ?, ?)', r);
  }
  for (const r of s.prescriptions) {
    execFn('INSERT INTO PRESCRIPTION (appt_id, medicine_id, quantity, dosage) VALUES (?, ?, ?, ?)', r);
  }
}

function initDatabase() {
  if (!initPromise) {
    initPromise = (async () => {
      try {
        await initMySQL();
        console.log(`[DB] Connected to ${connectionDetail}`);
      } catch (err) {
        console.warn(`[DB] MySQL unavailable (${err.code || err.message}). Falling back to embedded SQL (sql.js).`);
        await initSQLiteFallback();
        console.log(`[DB] Running in ${connectionDetail}`);
      }
    })();
  }
  return initPromise;
}

function getDbStatus() {
  return {
    engine: mode,
    detail: connectionDetail,
    database: process.env.DB_NAME || 'hospital_dbms'
  };
}

async function query(sql, params = []) {
  await initDatabase();
  if (mode === 'mysql') {
    const [rows] = await mysqlPool.query(sql, params);
    return rows;
  }
  const trimmed = sql.trim().toUpperCase();
  if (trimmed.startsWith('SELECT') || trimmed.startsWith('WITH') || trimmed.startsWith('PRAGMA')) {
    return sqlJsAll(sql, params);
  }
  return sqlJsRun(sql, params);
}

async function listDatabaseObjects() {
  await initDatabase();
  const tables = [];
  const views = [];

  if (mode === 'mysql') {
    const dbName = process.env.DB_NAME || 'hospital_dbms';
    const objs = await query(
      `SELECT TABLE_NAME AS name, TABLE_TYPE AS type
       FROM information_schema.TABLES
       WHERE TABLE_SCHEMA = ?
       ORDER BY TABLE_TYPE, TABLE_NAME`,
      [dbName]
    );
    for (const o of objs) {
      const safeName = String(o.name).replace(/`/g, '');
      const cntRows = await query(`SELECT COUNT(*) AS cnt FROM \`${safeName}\``);
      const item = { name: o.name, rowCount: Number(cntRows[0]?.cnt || 0) };
      if (o.type === 'VIEW') views.push(item);
      else tables.push(item);
    }
    return { tables, views };
  }

  const objs = sqlJsAll(
    `SELECT name, type FROM sqlite_master
     WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%'
     ORDER BY type, name`
  );
  for (const o of objs) {
    const safeName = String(o.name).replace(/"/g, '');
    const cntRows = sqlJsAll(`SELECT COUNT(*) AS cnt FROM "${safeName}"`);
    const item = { name: o.name, rowCount: Number(cntRows[0]?.cnt || 0) };
    if (o.type === 'view') views.push(item);
    else tables.push(item);
  }
  return { tables, views };
}

async function getTableOrViewData(objectName) {
  await initDatabase();
  const { tables, views } = await listDatabaseObjects();
  const allowed = [...tables, ...views].find(
    (item) => item.name.toLowerCase() === String(objectName).trim().toLowerCase()
  );
  if (!allowed) {
    throw new Error(`Table or view "${objectName}" does not exist.`);
  }

  if (mode === 'mysql') {
    const safeName = allowed.name.replace(/`/g, '');
    const [rows, fields] = await mysqlPool.query(`SELECT * FROM \`${safeName}\``);
    const columns = fields ? fields.map((f) => f.name) : (rows[0] ? Object.keys(rows[0]) : []);
    return { name: allowed.name, columns, rows };
  }

  const safeName = allowed.name.replace(/"/g, '');
  const sql = `SELECT * FROM "${safeName}"`;
  const rows = sqlJsAll(sql);
  let columns = rows.length > 0 ? Object.keys(rows[0]) : [];
  if (columns.length === 0) {
    const res = sqlJsDb.exec(sql);
    if (res.length > 0) columns = res[0].columns;
  }
  return { name: allowed.name, columns, rows };
}

async function executeRawConsoleQuery(rawSql, options = {}) {
  await initDatabase();
  const cleaned = rawSql.trim().replace(/;+\s*$/, '');
  const upper = cleaned.toUpperCase();

  const allowedPrefixes = ['SELECT', 'SHOW', 'DESCRIBE', 'DESC', 'EXPLAIN', 'WITH'];
  const allowWrite = options.allowWrite === true || String(process.env.ALLOW_WRITE_SQL || '').toLowerCase() === 'true';

  if (cleaned.includes(';')) {
    throw new Error('Please run one SQL statement at a time (semicolons inside a query are blocked).');
  }

  const isReadQuery = allowedPrefixes.some(
    (p) => upper === p || upper.startsWith(p + ' ') || upper.startsWith(p + '\n') || upper.startsWith(p + '\t')
  );
  if (!isReadQuery && !allowWrite) {
    throw new Error('Only read/inspection queries (SELECT, SHOW, DESCRIBE, EXPLAIN, WITH) are permitted.');
  }

  const start = performance.now();

  if (mode === 'mysql') {
    const [rows, fields] = await mysqlPool.query(cleaned);
    const executionMs = Number((performance.now() - start).toFixed(2));
    if (Array.isArray(rows)) {
      const columns = fields ? fields.map((f) => f.name) : (rows[0] ? Object.keys(rows[0]) : []);
      return { columns, rows, rowCount: rows.length, executionMs, engine: mode };
    }
    return {
      columns: ['affectedRows', 'insertId', 'info'],
      rows: [{ affectedRows: rows.affectedRows, insertId: rows.insertId, info: rows.info || 'OK' }],
      rowCount: 1,
      executionMs,
      engine: mode
    };
  }

  let execSql = cleaned;
  let isCustomMetaQuery = false;
  if (/^SHOW\s+DATABASES$/i.test(cleaned)) {
    const dbName = (process.env.DB_NAME || 'hospital_dbms').replace(/'/g, "''");
    execSql = `SELECT '${dbName}' AS Database_Name`;
    isCustomMetaQuery = true;
  } else if (/^SHOW\s+TABLES$/i.test(cleaned)) {
    execSql = `SELECT name AS Tables_in_hospital_dbms, type AS Object_Type FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' ORDER BY type, name`;
    isCustomMetaQuery = true;
  } else if (/^SHOW\s+FULL\s+TABLES$/i.test(cleaned)) {
    execSql = `SELECT name AS Tables_in_hospital_dbms, UPPER(type) AS Table_type FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' ORDER BY type, name`;
    isCustomMetaQuery = true;
  } else if (/^SHOW\s+TRIGGERS/i.test(cleaned)) {
    execSql = `SELECT name AS Trigger_Name, tbl_name AS Table_Name, sql AS Definition FROM sqlite_master WHERE type = 'trigger'`;
    isCustomMetaQuery = true;
  } else if (/^(DESCRIBE|DESC)\s+([a-zA-Z0-9_]+)$/i.test(cleaned)) {
    const tableName = cleaned.split(/\s+/)[1];
    execSql = `PRAGMA table_info(${tableName})`;
    isCustomMetaQuery = true;
  } else {
    execSql = execSql
      .replace(/TIMESTAMPDIFF\s*\(\s*YEAR\s*,\s*([^,]+?)\s*,\s*CURDATE\(\)\s*\)/gi, "CAST((julianday('now') - julianday($1)) / 365.25 AS INTEGER)")
      .replace(/\bCURDATE\s*\(\s*\)/gi, "DATE('now')")
      .replace(/\bNOW\s*\(\s*\)/gi, "DATETIME('now')");
  }

  const upperExec = execSql.trim().toUpperCase();
  if (isCustomMetaQuery || upperExec.startsWith('SELECT') || upperExec.startsWith('WITH') || upperExec.startsWith('PRAGMA') || upperExec.startsWith('EXPLAIN')) {
    const rows = sqlJsAll(execSql);
    const executionMs = Number((performance.now() - start).toFixed(2));
    let columns = rows.length > 0 ? Object.keys(rows[0]) : [];
    if (columns.length === 0) {
      const res = sqlJsDb.exec(execSql);
      if (res.length > 0) columns = res[0].columns;
    }
    return { columns, rows, rowCount: rows.length, executionMs, engine: mode };
  }

  const info = sqlJsRun(execSql);
  const executionMs = Number((performance.now() - start).toFixed(2));
  return {
    columns: ['changes', 'lastInsertRowid'],
    rows: [{ changes: info.affectedRows, lastInsertRowid: info.insertId }],
    rowCount: 1,
    executionMs,
    engine: mode
  };
}

module.exports = {
  initDatabase,
  getDbStatus,
  query,
  listDatabaseObjects,
  getTableOrViewData,
  executeRawConsoleQuery
};
