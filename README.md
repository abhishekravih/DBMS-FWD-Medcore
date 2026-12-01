# MedCore DBMS Portal — Hospital & Pharmacy Analytics (26CS3IPDBM)

A full-stack DBMS Micro Project built with **HTML, CSS, Vanilla JavaScript, Node.js (Express), and MySQL** (with an automatic embedded SQL fallback when MySQL is offline so the UI and SQL Query Console always run smoothly).

## Features
- **Unified Login & Register Portal** for **Patient**, **Doctor**, and **Pharmacy** roles using prefixed IDs (`PAT101`, `DOC101`, `PHR101`).
  - Patient registration includes a live **In-Charge Doctor** dropdown (`incharge_doctor_id` FK).
- **Role Dashboards**:
  - **Patient**: View In-Charge Doctor, book appointments, inspect consultation status and prescribed medicines with `line_total` billing.
  - **Doctor**: View assigned In-Charge Patients, update appointment diagnosis/status, and issue prescriptions (automatically fires `trg_decrement_stock_after_prescription` to decrement `MEDICINE.stock_qty`).
  - **Pharmacy**: Manage medicine inventory, restock/update prices, monitor low-stock alerts (`stock_qty <= 20`), and track dispensed prescriptions & revenue.
- **Live SQL Query Console**: Execute custom `SELECT`, `JOIN`, `GROUP BY`, `VIEW`, `SHOW TABLES`, or `DESCRIBE` queries directly from the portal, with 1-click analytical presets and CSV export.

## Demo Credentials
| Role | ID | Password |
| :--- | :--- | :--- |
| Patient | `PAT101` | `pat123` |
| Doctor | `DOC101` | `doc123` |
| Pharmacy | `PHR101` | `phr123` |

## Connecting to Local MySQL
1. Ensure MySQL Server (or XAMPP MySQL) is running on `127.0.0.1:3306`.
2. Update `.env` with your MySQL credentials (`DB_USER`, `DB_PASSWORD`, etc.).
3. (Optional) Import `db/schema.sql` manually in MySQL Workbench or let `server.js` auto-create `hospital_dbms`, all 6 tables, 3 views, the stock-decrement trigger, and sample data on startup.
4. Run:
   ```bash
   npm start
   ```
   Open `http://localhost:3000`.
