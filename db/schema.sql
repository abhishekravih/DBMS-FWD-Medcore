-- ============================================================================
-- BMSCE DBMS Micro Project (26CS3IPDBM)
-- Topic: Hospital Management & Pharmacy Analytics System
-- Normalization: 3NF (6 Lean Entities, PK/FK constraints, CHECK, Views, Trigger)
-- ============================================================================

CREATE DATABASE IF NOT EXISTS hospital_dbms;
USE hospital_dbms;

-- Drop in reverse dependency order for clean re-import
DROP VIEW IF EXISTS v_patient_summary;
DROP VIEW IF EXISTS v_pharmacy_revenue;
DROP VIEW IF EXISTS v_doctor_workload;
DROP TRIGGER IF EXISTS trg_decrement_stock_after_prescription;
DROP TABLE IF EXISTS PRESCRIPTION;
DROP TABLE IF EXISTS APPOINTMENT;
DROP TABLE IF EXISTS MEDICINE;
DROP TABLE IF EXISTS PHARMACY;
DROP TABLE IF EXISTS PATIENT;
DROP TABLE IF EXISTS DOCTOR;

-- 1. DOCTOR
CREATE TABLE DOCTOR (
    doctor_id VARCHAR(20) PRIMARY KEY,
    name VARCHAR(100) NOT NULL,
    specialization VARCHAR(100) NOT NULL,
    phone VARCHAR(20) NOT NULL,
    password VARCHAR(100) NOT NULL
);

-- 2. PATIENT (includes FK incharge_doctor_id -> DOCTOR)
CREATE TABLE PATIENT (
    patient_id VARCHAR(20) PRIMARY KEY,
    name VARCHAR(100) NOT NULL,
    dob DATE NOT NULL,
    phone VARCHAR(20) NOT NULL,
    incharge_doctor_id VARCHAR(20) NOT NULL,
    password VARCHAR(100) NOT NULL,
    CONSTRAINT fk_patient_incharge_doctor
        FOREIGN KEY (incharge_doctor_id) REFERENCES DOCTOR(doctor_id)
        ON UPDATE CASCADE ON DELETE RESTRICT
);

-- 3. PHARMACY
CREATE TABLE PHARMACY (
    pharmacy_id VARCHAR(20) PRIMARY KEY,
    pharmacy_name VARCHAR(120) NOT NULL,
    location VARCHAR(120) NOT NULL,
    password VARCHAR(100) NOT NULL
);

-- 4. MEDICINE (stocks per PHARMACY, CHECK stock_qty >= 0)
CREATE TABLE MEDICINE (
    medicine_id VARCHAR(20) PRIMARY KEY,
    med_name VARCHAR(120) NOT NULL,
    unit_price DECIMAL(10, 2) NOT NULL CHECK (unit_price >= 0),
    stock_qty INT NOT NULL CHECK (stock_qty >= 0),
    pharmacy_id VARCHAR(20) NOT NULL,
    CONSTRAINT fk_medicine_pharmacy
        FOREIGN KEY (pharmacy_id) REFERENCES PHARMACY(pharmacy_id)
        ON UPDATE CASCADE ON DELETE CASCADE
);

-- 5. APPOINTMENT (M:N link between PATIENT and DOCTOR)
CREATE TABLE APPOINTMENT (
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
);

-- 6. PRESCRIPTION (resolves M:N between APPOINTMENT and MEDICINE)
CREATE TABLE PRESCRIPTION (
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
);

-- ============================================================================
-- TRIGGER: Auto-decrement MEDICINE.stock_qty when a PRESCRIPTION is inserted
-- ============================================================================
DELIMITER //
CREATE TRIGGER trg_decrement_stock_after_prescription
AFTER INSERT ON PRESCRIPTION
FOR EACH ROW
BEGIN
    UPDATE MEDICINE
    SET stock_qty = stock_qty - NEW.quantity
    WHERE medicine_id = NEW.medicine_id;
END //
DELIMITER ;

-- ============================================================================
-- ANALYTICAL VIEWS
-- ============================================================================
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

CREATE VIEW v_patient_summary AS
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
GROUP BY p.patient_id, p.name, p.dob, p.phone, d.doctor_id, d.name, d.specialization;

-- ============================================================================
-- SAMPLE SEED DATA (DML)
-- ============================================================================
INSERT INTO DOCTOR (doctor_id, name, specialization, phone, password) VALUES
('DOC101', 'Dr. Ananya Rao', 'Cardiology', '9845011223', 'doc123'),
('DOC102', 'Dr. Karthik Shetty', 'General Medicine', '9845022334', 'doc123'),
('DOC103', 'Dr. Meera Nair', 'Dermatology', '9845033445', 'doc123'),
('DOC104', 'Dr. Vikram Kulkarni', 'Orthopedics', '9845044556', 'doc123');

INSERT INTO PATIENT (patient_id, name, dob, phone, incharge_doctor_id, password) VALUES
('PAT101', 'Aarav Sharma', '1998-04-12', '9900112233', 'DOC101', 'pat123'),
('PAT102', 'Diya Menon', '2003-09-25', '9900223344', 'DOC102', 'pat123'),
('PAT103', 'Rohan Verma', '1987-11-05', '9900334455', 'DOC101', 'pat123'),
('PAT104', 'Sneha Gowda', '1995-02-18', '9900445566', 'DOC103', 'pat123'),
('PAT105', 'Nikhil Bhat', '1979-07-30', '9900556677', 'DOC104', 'pat123'),
('PAT106', 'Priya Hegde', '2001-12-09', '9900667788', 'DOC102', 'pat123');

INSERT INTO PHARMACY (pharmacy_id, pharmacy_name, location, password) VALUES
('PHR101', 'BMSCE Campus Pharmacy', 'Bull Temple Road, Block A', 'phr123'),
('PHR102', 'MedPlus Basavanagudi', 'Gandhi Bazaar Main Rd', 'phr123');

INSERT INTO MEDICINE (medicine_id, med_name, unit_price, stock_qty, pharmacy_id) VALUES
('MED101', 'Atorvastatin 10mg', 18.50, 140, 'PHR101'),
('MED102', 'Paracetamol 650mg', 4.00, 320, 'PHR101'),
('MED103', 'Amoxicillin 500mg', 12.75, 18, 'PHR101'),
('MED104', 'Metformin 500mg', 9.25, 200, 'PHR102'),
('MED105', 'Cetirizine 10mg', 5.50, 15, 'PHR102'),
('MED106', 'Ibuprofen 400mg', 7.00, 95, 'PHR102'),
('MED107', 'Pantoprazole 40mg', 11.00, 160, 'PHR101'),
('MED108', 'Calcium D3 Tablets', 15.00, 12, 'PHR102');

INSERT INTO APPOINTMENT (patient_id, doctor_id, appt_date, diagnosis, status) VALUES
('PAT101', 'DOC101', '2026-11-18', 'Elevated Cholesterol & BP Check', 'Completed'),
('PAT102', 'DOC102', '2026-11-20', 'Viral Fever & Throat Infection', 'Completed'),
('PAT103', 'DOC101', '2026-11-22', 'Mild Chest Discomfort Follow-up', 'Completed'),
('PAT104', 'DOC103', '2026-11-25', 'Seasonal Allergic Dermatitis', 'Completed'),
('PAT105', 'DOC104', '2026-11-28', 'Lower Back Sprain', 'Completed'),
('PAT106', 'DOC102', '2026-12-01', 'Acute Gastritis', 'Scheduled'),
('PAT101', 'DOC101', '2026-12-03', 'Routine Cardiac Review', 'Scheduled');

-- Note: Inserting prescriptions triggers trg_decrement_stock_after_prescription
INSERT INTO PRESCRIPTION (appt_id, medicine_id, quantity, dosage) VALUES
(1, 'MED101', 10, '1 tablet at night'),
(2, 'MED102', 6, '1 tablet SOS for fever'),
(2, 'MED103', 10, '1 capsule twice daily for 5 days'),
(3, 'MED101', 15, '1 tablet daily after dinner'),
(4, 'MED105', 10, '1 tablet at bedtime'),
(5, 'MED106', 8, '1 tablet after meals'),
(5, 'MED108', 10, '1 tablet every morning');
