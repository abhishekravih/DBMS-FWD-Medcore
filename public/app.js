const state = {
  authMode: 'login', // 'login' | 'register'
  authRole: 'patient', // 'patient' | 'doctor' | 'pharmacy'
  user: null,
  managerToken: sessionStorage.getItem('medcore_mgr_token') || null,
  doctors: [],
  medicines: [],
  lastSqlResult: null,
  sqlHistory: JSON.parse(localStorage.getItem('medcore_sql_history') || '[]'),
  historyIndex: -1
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
async function api(url, options = {}) {
  const headers = { 'Content-Type': 'application/json', ...(options.headers || {}) };
  if (state.managerToken && (url.startsWith('/api/manager') || url.startsWith('/api/sql'))) {
    headers.Authorization = `Bearer ${state.managerToken}`;
  }
  const res = await fetch(url, {
    credentials: 'include',
    ...options,
    headers
  });
  const data = await res.json();
  if (!res.ok) {
    throw new Error(data.error || 'Request failed');
  }
  return data;
}

function showAlert(elId, msg, type = 'error') {
  const el = document.getElementById(elId);
  el.textContent = msg;
  el.className = `alert alert-${type}`;
  el.classList.remove('hidden');
}

function hideAlert(elId) {
  document.getElementById(elId).classList.add('hidden');
}

function showToast(msg, type = 'success') {
  showAlert('workspaceToast', msg, type);
  setTimeout(() => hideAlert('workspaceToast'), 5000);
}

function escapeHtml(val) {
  if (val === null || val === undefined) return '';
  return String(val)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// ---------------------------------------------------------------------------
// Initialization & DB Status
// ---------------------------------------------------------------------------
async function initApp() {
  try {
    const health = await api('/api/health');
    const badge = document.getElementById('dbStatusBadge');
    const label = badge.querySelector('.db-label');
    if (health.engine === 'mysql') {
      label.textContent = `MySQL · ${health.database}`;
      badge.className = 'db-indicator is-mysql';
      document.getElementById('termConnectionLine').textContent = `Connected to ${health.detail}`;
    } else {
      label.textContent = 'Local SQL';
      badge.title = health.detail;
      badge.className = 'db-indicator is-fallback';
      document.getElementById('termConnectionLine').textContent = `${health.detail} (${health.database})`;
    }
  } catch (err) {
    const badge = document.getElementById('dbStatusBadge');
    badge.querySelector('.db-label').textContent = 'Offline';
  }

  await loadPublicDoctors();
  await suggestNextRegistrationId();

  // Check if already authenticated as Manager (or navigated to /manager)
  if (state.managerToken || window.location.pathname === '/manager') {
    try {
      await api('/api/manager/session');
      await enterManagerTerminal();
      return;
    } catch {
      state.managerToken = null;
      sessionStorage.removeItem('medcore_mgr_token');
      if (window.location.pathname === '/manager') {
        showManagerLoginGate();
        return;
      }
    }
  }

  // Restore standard user session if present
  const saved = localStorage.getItem('medcore_user');
  if (saved) {
    try {
      state.user = JSON.parse(saved);
      enterWorkspace();
    } catch {
      localStorage.removeItem('medcore_user');
    }
  }
}

async function loadPublicDoctors() {
  try {
    const data = await api('/api/doctors');
    state.doctors = data.doctors;
    const regSelect = document.getElementById('regPatInchargeDoc');
    regSelect.innerHTML = state.doctors
      .map((d) => `<option value="${escapeHtml(d.doctor_id)}">${escapeHtml(d.doctor_id)} — ${escapeHtml(d.name)} (${escapeHtml(d.specialization)})</option>`)
      .join('');
  } catch (err) {
    console.error(err);
  }
}

async function suggestNextRegistrationId() {
  try {
    const data = await api(`/api/next-id/${state.authRole}`);
    if (state.authRole === 'patient') document.getElementById('regPatId').value = data.suggestedId;
    if (state.authRole === 'doctor') document.getElementById('regDocId').value = data.suggestedId;
    if (state.authRole === 'pharmacy') document.getElementById('regPhrId').value = data.suggestedId;
  } catch {
    // ignore
  }
}

// ---------------------------------------------------------------------------
// Auth UI Controls
// ---------------------------------------------------------------------------
function updateAuthView() {
  hideAlert('authAlert');
  const isLogin = state.authMode === 'login';
  document.getElementById('showLoginBtn').classList.toggle('active', isLogin);
  document.getElementById('showRegisterBtn').classList.toggle('active', !isLogin);
  document.getElementById('loginForm').classList.toggle('hidden', !isLogin);
  document.getElementById('registerForm').classList.toggle('hidden', isLogin);

  document.querySelectorAll('#authRoleTabs .role-tab').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.role === state.authRole);
  });

  const labelMap = {
    patient: ['Patient ID', 'e.g., PAT101'],
    doctor: ['Doctor ID', 'e.g., DOC101'],
    pharmacy: ['Pharmacy ID', 'e.g., PHR101']
  };
  document.getElementById('loginIdLabel').textContent = labelMap[state.authRole][0];
  document.getElementById('loginId').placeholder = labelMap[state.authRole][1];

  document.getElementById('regPatientFields').classList.toggle('hidden', state.authRole !== 'patient');
  document.getElementById('regDoctorFields').classList.toggle('hidden', state.authRole !== 'doctor');
  document.getElementById('regPharmacyFields').classList.toggle('hidden', state.authRole !== 'pharmacy');

  if (!isLogin) {
    suggestNextRegistrationId();
    if (state.authRole === 'patient') loadPublicDoctors();
  }
}

document.getElementById('showLoginBtn').addEventListener('click', () => {
  state.authMode = 'login';
  updateAuthView();
});

document.getElementById('showRegisterBtn').addEventListener('click', () => {
  state.authMode = 'register';
  updateAuthView();
});

document.querySelectorAll('#authRoleTabs .role-tab').forEach((btn) => {
  btn.addEventListener('click', () => {
    state.authRole = btn.dataset.role;
    updateAuthView();
  });
});

document.querySelectorAll('.demo-fill-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    state.authMode = 'login';
    state.authRole = btn.dataset.role;
    updateAuthView();
    document.getElementById('loginId').value = btn.dataset.id;
    document.getElementById('loginPassword').value = btn.dataset.pass;
  });
});

document.getElementById('loginForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  hideAlert('authAlert');
  try {
    const id = document.getElementById('loginId').value.trim();
    const password = document.getElementById('loginPassword').value;
    const data = await api('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ role: state.authRole, id, password })
    });
    state.user = data.user;
    localStorage.setItem('medcore_user', JSON.stringify(state.user));
    enterWorkspace();
  } catch (err) {
    showAlert('authAlert', err.message, 'error');
  }
});

document.getElementById('registerForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  hideAlert('authAlert');
  const password = document.getElementById('regPassword').value;
  let payload = { role: state.authRole, password };

  if (state.authRole === 'patient') {
    payload = {
      ...payload,
      patient_id: document.getElementById('regPatId').value.trim(),
      name: document.getElementById('regPatName').value.trim(),
      dob: document.getElementById('regPatDob').value,
      phone: document.getElementById('regPatPhone').value.trim(),
      incharge_doctor_id: document.getElementById('regPatInchargeDoc').value
    };
  } else if (state.authRole === 'doctor') {
    payload = {
      ...payload,
      doctor_id: document.getElementById('regDocId').value.trim(),
      name: document.getElementById('regDocName').value.trim(),
      specialization: document.getElementById('regDocSpec').value.trim(),
      phone: document.getElementById('regDocPhone').value.trim()
    };
  } else if (state.authRole === 'pharmacy') {
    payload = {
      ...payload,
      pharmacy_id: document.getElementById('regPhrId').value.trim(),
      pharmacy_name: document.getElementById('regPhrName').value.trim(),
      location: document.getElementById('regPhrLoc').value.trim()
    };
  }

  try {
    const data = await api('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify(payload)
    });
    state.user = data.user;
    localStorage.setItem('medcore_user', JSON.stringify(state.user));
    await loadPublicDoctors();
    enterWorkspace();
    showToast(data.message, 'success');
  } catch (err) {
    showAlert('authAlert', err.message, 'error');
  }
});

// ---------------------------------------------------------------------------
// Workspace & Navigation
// ---------------------------------------------------------------------------
function enterWorkspace() {
  document.getElementById('authSection').classList.add('hidden');
  document.getElementById('workspaceSection').classList.remove('hidden');
  document.getElementById('userChip').classList.remove('hidden');

  const u = state.user;
  document.getElementById('userChipRole').textContent = u.role;
  const displayName = u.name || u.pharmacy_name;
  const displayId = u.patient_id || u.doctor_id || u.pharmacy_id;
  document.getElementById('userChipText').textContent = `${displayName} (${displayId})`;

  switchWorkspaceTab('dashboard');
  loadRoleDashboard();
}

document.getElementById('logoutBtn').addEventListener('click', () => {
  state.user = null;
  localStorage.removeItem('medcore_user');
  document.getElementById('workspaceSection').classList.add('hidden');
  document.getElementById('userChip').classList.add('hidden');
  document.getElementById('authSection').classList.remove('hidden');
  updateAuthView();
});

function switchWorkspaceTab(tabName) {
  document.querySelectorAll('.nav-tab').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tab === tabName);
  });
  document.getElementById('tabDashboard').classList.toggle('hidden', tabName !== 'dashboard');
  document.getElementById('tabSchema').classList.toggle('hidden', tabName !== 'schema');
}

document.querySelectorAll('.nav-tab').forEach((btn) => {
  btn.addEventListener('click', () => switchWorkspaceTab(btn.dataset.tab));
});

document.getElementById('refreshWorkspaceBtn').addEventListener('click', () => {
  loadRoleDashboard();
  showToast('Dashboard data refreshed from database.', 'success');
});

async function loadRoleDashboard() {
  document.querySelectorAll('.role-dashboard').forEach((el) => el.classList.add('hidden'));
  if (!state.user) return;
  if (state.user.role === 'patient') {
    document.getElementById('patientDashboard').classList.remove('hidden');
    await loadPatientDashboard();
  } else if (state.user.role === 'doctor') {
    document.getElementById('doctorDashboard').classList.remove('hidden');
    await loadDoctorDashboard();
  } else if (state.user.role === 'pharmacy') {
    document.getElementById('pharmacyDashboard').classList.remove('hidden');
    await loadPharmacyDashboard();
  }
}

// ---------------------------------------------------------------------------
// PATIENT DASHBOARD
// ---------------------------------------------------------------------------
async function loadPatientDashboard() {
  const pid = state.user.patient_id;
  await loadPublicDoctors();
  const data = await api(`/api/patient/${encodeURIComponent(pid)}/overview`);
  const p = data.profile;

  const totalSpend = data.prescriptions.reduce((acc, r) => acc + Number(r.line_total || 0), 0);
  document.getElementById('patientKpis').innerHTML = `
    <div class="kpi-card"><div class="kpi-label">Patient ID</div><div class="kpi-value">${escapeHtml(p.patient_id)}</div></div>
    <div class="kpi-card"><div class="kpi-label">Derived Age</div><div class="kpi-value">${escapeHtml(p.age)} yrs</div></div>
    <div class="kpi-card"><div class="kpi-label">Total Appointments</div><div class="kpi-value">${data.appointments.length}</div></div>
    <div class="kpi-card"><div class="kpi-label">Medicine Billing</div><div class="kpi-value">₹${totalSpend.toFixed(2)}</div></div>
  `;

  document.getElementById('patientInchargeCard').innerHTML = `
    <div class="detail-row"><span>Doctor ID</span><strong>${escapeHtml(p.incharge_doctor_id)}</strong></div>
    <div class="detail-row"><span>In-Charge Doctor</span><strong>${escapeHtml(p.incharge_doctor_name)}</strong></div>
    <div class="detail-row"><span>Specialization</span><strong>${escapeHtml(p.doctor_specialization)}</strong></div>
    <div class="detail-row"><span>Patient Phone</span><strong>${escapeHtml(p.phone)}</strong></div>
  `;

  const apptDocSelect = document.getElementById('apptDoctorSelect');
  apptDocSelect.innerHTML = state.doctors
    .map((d) => `<option value="${escapeHtml(d.doctor_id)}" ${d.doctor_id === p.incharge_doctor_id ? 'selected' : ''}>${escapeHtml(d.name)} (${escapeHtml(d.specialization)})</option>`)
    .join('');

  if (!document.getElementById('apptDateInput').value) {
    document.getElementById('apptDateInput').value = new Date().toISOString().slice(0, 10);
  }

  document.querySelector('#patientApptTable tbody').innerHTML = data.appointments.length
    ? data.appointments
        .map(
          (a) => `<tr>
            <td>#${a.appt_id}</td>
            <td>${escapeHtml(a.appt_date)}</td>
            <td>${escapeHtml(a.doctor_name)} (${escapeHtml(a.doctor_id)})</td>
            <td>${escapeHtml(a.specialization)}</td>
            <td>${escapeHtml(a.diagnosis)}</td>
            <td><span class="badge ${a.status === 'Completed' ? 'badge-success' : 'badge-warn'}">${escapeHtml(a.status)}</span></td>
          </tr>`
        )
        .join('')
    : '<tr><td colspan="6" class="muted">No appointments yet.</td></tr>';

  document.querySelector('#patientPrescTable tbody').innerHTML = data.prescriptions.length
    ? data.prescriptions
        .map(
          (pr) => `<tr>
            <td>#${pr.presc_id}</td>
            <td>${escapeHtml(pr.appt_date)}</td>
            <td>${escapeHtml(pr.doctor_name)}</td>
            <td><strong>${escapeHtml(pr.med_name)}</strong></td>
            <td>${escapeHtml(pr.dosage)}</td>
            <td>${pr.quantity}</td>
            <td>₹${Number(pr.unit_price).toFixed(2)}</td>
            <td><strong>₹${Number(pr.line_total).toFixed(2)}</strong></td>
            <td>${escapeHtml(pr.pharmacy_name)}</td>
          </tr>`
        )
        .join('')
    : '<tr><td colspan="9" class="muted">No prescriptions issued yet.</td></tr>';
}

document.getElementById('bookApptForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    const res = await api('/api/appointments', {
      method: 'POST',
      body: JSON.stringify({
        patient_id: state.user.patient_id,
        doctor_id: document.getElementById('apptDoctorSelect').value,
        appt_date: document.getElementById('apptDateInput').value,
        diagnosis: document.getElementById('apptReasonInput').value.trim()
      })
    });
    document.getElementById('apptReasonInput').value = '';
    await loadPatientDashboard();
    showToast(`Appointment #${res.appt_id} booked successfully!`);
  } catch (err) {
    showToast(err.message, 'error');
  }
});

// ---------------------------------------------------------------------------
// DOCTOR DASHBOARD
// ---------------------------------------------------------------------------
async function loadDoctorDashboard() {
  const docId = state.user.doctor_id;
  const [data, medsData] = await Promise.all([
    api(`/api/doctor/${encodeURIComponent(docId)}/overview`),
    api('/api/medicines')
  ]);
  state.medicines = medsData.medicines;

  const w = data.workload;
  document.getElementById('doctorKpis').innerHTML = `
    <div class="kpi-card"><div class="kpi-label">Doctor ID</div><div class="kpi-value">${escapeHtml(w.doctor_id)}</div></div>
    <div class="kpi-card"><div class="kpi-label">In-Charge Patients</div><div class="kpi-value">${w.incharge_patients}</div></div>
    <div class="kpi-card"><div class="kpi-label">Total Appointments</div><div class="kpi-value">${w.total_appointments}</div></div>
    <div class="kpi-card"><div class="kpi-label">Completed Visits</div><div class="kpi-value">${w.completed_appointments || 0}</div></div>
  `;

  document.querySelector('#doctorPatientsTable tbody').innerHTML = data.inchargePatients.length
    ? data.inchargePatients
        .map(
          (p) => `<tr>
            <td><strong>${escapeHtml(p.patient_id)}</strong></td>
            <td>${escapeHtml(p.patient_name)}</td>
            <td>${escapeHtml(p.age)}</td>
            <td>${escapeHtml(p.phone)}</td>
            <td>${p.total_visits}</td>
          </tr>`
        )
        .join('')
    : '<tr><td colspan="5" class="muted">No patients assigned as in-charge yet.</td></tr>';

  document.getElementById('prescApptSelect').innerHTML = data.appointments
    .map((a) => `<option value="${a.appt_id}">#${a.appt_id} — ${escapeHtml(a.patient_name)} (${escapeHtml(a.appt_date)})</option>`)
    .join('');

  document.getElementById('prescMedSelect').innerHTML = state.medicines
    .map((m) => `<option value="${escapeHtml(m.medicine_id)}">${escapeHtml(m.med_name)} [Stock: ${m.stock_qty}] — ₹${Number(m.unit_price).toFixed(2)} (${escapeHtml(m.pharmacy_name)})</option>`)
    .join('');

  const apptTbody = document.querySelector('#doctorApptTable tbody');
  apptTbody.innerHTML = data.appointments.length
    ? data.appointments
        .map(
          (a) => `<tr>
            <td>#${a.appt_id}</td>
            <td>${escapeHtml(a.patient_name)} (${escapeHtml(a.patient_id)})</td>
            <td>${escapeHtml(a.appt_date)}</td>
            <td><input type="text" class="inline-input appt-diag-input" data-id="${a.appt_id}" value="${escapeHtml(a.diagnosis)}" /></td>
            <td>
              <select class="inline-input appt-status-select" data-id="${a.appt_id}">
                <option value="Scheduled" ${a.status === 'Scheduled' ? 'selected' : ''}>Scheduled</option>
                <option value="Completed" ${a.status === 'Completed' ? 'selected' : ''}>Completed</option>
                <option value="Cancelled" ${a.status === 'Cancelled' ? 'selected' : ''}>Cancelled</option>
              </select>
            </td>
            <td><button type="button" class="btn btn-secondary btn-sm save-appt-btn" data-id="${a.appt_id}">Save</button></td>
          </tr>`
        )
        .join('')
    : '<tr><td colspan="6" class="muted">No appointments scheduled.</td></tr>';

  apptTbody.querySelectorAll('.save-appt-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.id;
      const diagnosis = apptTbody.querySelector(`.appt-diag-input[data-id="${id}"]`).value;
      const status = apptTbody.querySelector(`.appt-status-select[data-id="${id}"]`).value;
      try {
        await api(`/api/appointments/${id}`, {
          method: 'PATCH',
          body: JSON.stringify({ diagnosis, status })
        });
        await loadDoctorDashboard();
        showToast(`Appointment #${id} updated!`);
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  });

  document.querySelector('#doctorPrescTable tbody').innerHTML = data.prescriptions.length
    ? data.prescriptions
        .map(
          (pr) => `<tr>
            <td>#${pr.presc_id}</td>
            <td>#${pr.appt_id}</td>
            <td>${escapeHtml(pr.patient_name)}</td>
            <td>${escapeHtml(pr.med_name)}</td>
            <td>${pr.quantity}</td>
            <td>${escapeHtml(pr.dosage)}</td>
            <td>₹${Number(pr.line_total).toFixed(2)}</td>
          </tr>`
        )
        .join('')
    : '<tr><td colspan="7" class="muted">No prescriptions issued yet.</td></tr>';
}

document.getElementById('issuePrescForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    const res = await api('/api/prescriptions', {
      method: 'POST',
      body: JSON.stringify({
        appt_id: Number(document.getElementById('prescApptSelect').value),
        medicine_id: document.getElementById('prescMedSelect').value,
        quantity: Number(document.getElementById('prescQtyInput').value),
        dosage: document.getElementById('prescDosageInput').value.trim()
      })
    });
    document.getElementById('prescDosageInput').value = '';
    await loadDoctorDashboard();
    showToast(res.message, 'success');
  } catch (err) {
    showToast(err.message, 'error');
  }
});

// ---------------------------------------------------------------------------
// PHARMACY DASHBOARD
// ---------------------------------------------------------------------------
async function loadPharmacyDashboard() {
  const phrId = state.user.pharmacy_id;
  const [data, nextMed] = await Promise.all([
    api(`/api/pharmacy/${encodeURIComponent(phrId)}/overview`),
    api('/api/next-id/medicine')
  ]);

  if (!document.getElementById('newMedId').value) {
    document.getElementById('newMedId').value = nextMed.suggestedId;
  }

  const s = data.summary;
  document.getElementById('pharmacyKpis').innerHTML = `
    <div class="kpi-card"><div class="kpi-label">Pharmacy ID</div><div class="kpi-value">${escapeHtml(s.pharmacy_id)}</div></div>
    <div class="kpi-card"><div class="kpi-label">Stocked Medicines</div><div class="kpi-value">${s.medicine_count}</div></div>
    <div class="kpi-card"><div class="kpi-label">Units Dispensed</div><div class="kpi-value">${s.units_dispensed}</div></div>
    <div class="kpi-card"><div class="kpi-label">Total Revenue</div><div class="kpi-value">₹${Number(s.total_revenue).toFixed(2)}</div></div>
  `;

  const lowStock = data.inventory.filter((m) => Number(m.stock_qty) <= 20);
  const banner = document.getElementById('lowStockBanner');
  if (lowStock.length > 0) {
    banner.textContent = `Low Stock Alert (<= 20 units): ${lowStock.map((m) => `${m.med_name} (${m.stock_qty} left)`).join(', ')}`;
    banner.classList.remove('hidden');
  } else {
    banner.classList.add('hidden');
  }

  const invTbody = document.querySelector('#pharmacyInvTable tbody');
  invTbody.innerHTML = data.inventory.length
    ? data.inventory
        .map(
          (m) => `<tr>
            <td><strong>${escapeHtml(m.medicine_id)}</strong></td>
            <td>${escapeHtml(m.med_name)} ${m.stock_qty <= 20 ? '<span class="badge badge-danger">Low</span>' : ''}</td>
            <td><input type="number" step="0.01" min="0" class="inline-input med-price-input" data-id="${escapeHtml(m.medicine_id)}" value="${Number(m.unit_price).toFixed(2)}" /></td>
            <td><input type="number" min="0" class="inline-input med-stock-input" data-id="${escapeHtml(m.medicine_id)}" value="${m.stock_qty}" /></td>
            <td><button type="button" class="btn btn-secondary btn-sm save-med-btn" data-id="${escapeHtml(m.medicine_id)}">Update</button></td>
          </tr>`
        )
        .join('')
    : '<tr><td colspan="5" class="muted">No medicines stocked yet.</td></tr>';

  invTbody.querySelectorAll('.save-med-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.id;
      const unit_price = invTbody.querySelector(`.med-price-input[data-id="${id}"]`).value;
      const stock_qty = invTbody.querySelector(`.med-stock-input[data-id="${id}"]`).value;
      try {
        const res = await api(`/api/medicines/${encodeURIComponent(id)}`, {
          method: 'PATCH',
          body: JSON.stringify({ unit_price: Number(unit_price), stock_qty: Number(stock_qty) })
        });
        await loadPharmacyDashboard();
        showToast(res.message);
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  });

  document.querySelector('#pharmacyDispensedTable tbody').innerHTML = data.dispensed.length
    ? data.dispensed
        .map(
          (d) => `<tr>
            <td>#${d.presc_id}</td>
            <td>${escapeHtml(d.appt_date)}</td>
            <td>${escapeHtml(d.patient_name)}</td>
            <td>${escapeHtml(d.doctor_name)}</td>
            <td>${escapeHtml(d.med_name)}</td>
            <td>${d.quantity}</td>
            <td>${escapeHtml(d.dosage)}</td>
            <td><strong>₹${Number(d.line_total).toFixed(2)}</strong></td>
          </tr>`
        )
        .join('')
    : '<tr><td colspan="8" class="muted">No prescriptions dispensed from this pharmacy yet.</td></tr>';
}

document.getElementById('addMedForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    const res = await api('/api/medicines', {
      method: 'POST',
      body: JSON.stringify({
        medicine_id: document.getElementById('newMedId').value.trim(),
        med_name: document.getElementById('newMedName').value.trim(),
        unit_price: Number(document.getElementById('newMedPrice').value),
        stock_qty: Number(document.getElementById('newMedStock').value),
        pharmacy_id: state.user.pharmacy_id
      })
    });
    document.getElementById('newMedId').value = '';
    document.getElementById('newMedName').value = '';
    document.getElementById('newMedPrice').value = '';
    document.getElementById('newMedStock').value = '';
    await loadPharmacyDashboard();
    showToast(res.message);
  } catch (err) {
    showToast(err.message, 'error');
  }
});

// ---------------------------------------------------------------------------
// MANAGER AUTH GATE & WEB SQL TERMINAL
// ---------------------------------------------------------------------------
function hideAllTopSections() {
  document.getElementById('authSection').classList.add('hidden');
  document.getElementById('workspaceSection').classList.add('hidden');
  document.getElementById('managerLoginSection').classList.add('hidden');
  document.getElementById('managerTerminalSection').classList.add('hidden');
}

function showManagerLoginGate() {
  hideAlert('managerAuthAlert');
  document.getElementById('managerPasswordInput').value = '';
  hideAllTopSections();
  document.getElementById('userChip').classList.add('hidden');
  document.getElementById('managerLoginSection').classList.remove('hidden');
  document.getElementById('managerPasswordInput').focus();
}

document.getElementById('openManagerGateBtn').addEventListener('click', async () => {
  if (state.managerToken) {
    try {
      await api('/api/manager/session');
      await enterManagerTerminal();
      return;
    } catch {
      state.managerToken = null;
      sessionStorage.removeItem('medcore_mgr_token');
    }
  }
  showManagerLoginGate();
});

document.getElementById('backFromManagerGateBtn').addEventListener('click', () => {
  hideAllTopSections();
  document.getElementById('authSection').classList.remove('hidden');
  if (window.location.pathname === '/manager') {
    window.history.replaceState({}, '', '/');
  }
});

document.getElementById('managerLoginForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  hideAlert('managerAuthAlert');
  const password = document.getElementById('managerPasswordInput').value;
  try {
    const data = await api('/api/manager/login', {
      method: 'POST',
      body: JSON.stringify({ password })
    });
    state.managerToken = data.token;
    sessionStorage.setItem('medcore_mgr_token', data.token);
    await enterManagerTerminal();
  } catch (err) {
    showAlert('managerAuthAlert', err.message, 'error');
  }
});

document.getElementById('managerLogoutBtn').addEventListener('click', async () => {
  try {
    await api('/api/manager/logout', { method: 'POST' });
  } catch {
    // ignore
  }
  state.managerToken = null;
  state.lastSqlResult = null;
  sessionStorage.removeItem('medcore_mgr_token');
  hideAllTopSections();
  document.getElementById('authSection').classList.remove('hidden');
  if (window.location.pathname === '/manager') {
    window.history.replaceState({}, '', '/');
  }
});

async function enterManagerTerminal() {
  hideAllTopSections();
  document.getElementById('userChip').classList.add('hidden');
  document.getElementById('managerTerminalSection').classList.remove('hidden');
  await Promise.all([loadManagerSchemaSidebar(), loadManagerPresets()]);
  await runManagerSqlQuery('SHOW TABLES;');
}

async function loadManagerSchemaSidebar() {
  try {
    const data = await api('/api/manager/tables');
    document.getElementById('termTableCount').textContent = data.tables.length;
    document.getElementById('termViewCount').textContent = data.views.length;

    const renderObjectRow = (item) => `
      <div class="term-obj-row">
        <button type="button" class="term-obj-btn" data-name="${escapeHtml(item.name)}" title="Run SELECT * FROM ${escapeHtml(item.name)}">
          <span>${escapeHtml(item.name)}</span>
          <span class="term-obj-rows">${item.rowCount}</span>
        </button>
        <button type="button" class="term-desc-btn" data-desc="${escapeHtml(item.name)}" title="DESCRIBE ${escapeHtml(item.name)}">DESC</button>
      </div>
    `;

    const tablesEl = document.getElementById('termTablesList');
    tablesEl.innerHTML = data.tables.map(renderObjectRow).join('');

    const viewsEl = document.getElementById('termViewsList');
    viewsEl.innerHTML = data.views.map(renderObjectRow).join('');

    document.querySelectorAll('.term-obj-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const sql = `SELECT * FROM ${btn.dataset.name};`;
        document.getElementById('sqlEditor').value = sql;
        runManagerSqlQuery(sql);
      });
    });

    document.querySelectorAll('.term-desc-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const sql = `DESCRIBE ${btn.dataset.desc};`;
        document.getElementById('sqlEditor').value = sql;
        runManagerSqlQuery(sql);
      });
    });

    const select = document.getElementById('exportTableSelect');
    const allObjs = [...data.tables, ...data.views];
    select.innerHTML = allObjs
      .map((o) => `<option value="${escapeHtml(o.name)}">${escapeHtml(o.name)} (${o.rowCount} rows)</option>`)
      .join('');
  } catch (err) {
    showTermError(err.message);
  }
}

async function loadManagerPresets() {
  try {
    const data = await api('/api/sql/presets');
    const bar = document.getElementById('termPresetsList');
    bar.innerHTML = data.presets
      .map((p, idx) => `<button type="button" class="term-preset-item" data-idx="${idx}" title="${escapeHtml(p.category)}">${escapeHtml(p.title)}</button>`)
      .join('');
    bar.querySelectorAll('.term-preset-item').forEach((btn) => {
      btn.addEventListener('click', () => {
        const preset = data.presets[Number(btn.dataset.idx)];
        document.getElementById('sqlEditor').value = preset.sql + ';';
        runManagerSqlQuery(preset.sql);
      });
    });
  } catch (err) {
    console.error(err);
  }
}

function showTermError(msg) {
  const box = document.getElementById('sqlErrorBox');
  box.textContent = `ERROR: ${msg}`;
  box.classList.remove('hidden');
}

function hideTermError() {
  document.getElementById('sqlErrorBox').classList.add('hidden');
}

function pushSqlHistory(sql) {
  const trimmed = sql.trim();
  if (!trimmed) return;
  if (state.sqlHistory[state.sqlHistory.length - 1] !== trimmed) {
    state.sqlHistory.push(trimmed);
    if (state.sqlHistory.length > 50) state.sqlHistory.shift();
    localStorage.setItem('medcore_sql_history', JSON.stringify(state.sqlHistory));
  }
  state.historyIndex = state.sqlHistory.length;
}

async function runManagerSqlQuery(overrideSql) {
  const editor = document.getElementById('sqlEditor');
  const sql = (overrideSql !== undefined ? overrideSql : editor.value).trim();
  hideTermError();

  if (!sql) {
    showTermError('SQL query cannot be empty.');
    return;
  }

  pushSqlHistory(sql);
  document.getElementById('termEchoLine').textContent = `sql> ${sql.replace(/\s+/g, ' ')}`;

  const thead = document.querySelector('#sqlResultTable thead');
  const tbody = document.querySelector('#sqlResultTable tbody');

  try {
    const res = await api('/api/manager/sql', {
      method: 'POST',
      body: JSON.stringify({ sql })
    });
    state.lastSqlResult = res;
    document.getElementById('sqlMeta').textContent = `${res.rowCount} row(s) · ${res.executionMs} ms · ${res.engine}`;
    document.getElementById('queryExportGroup').classList.toggle('hidden', res.rows.length === 0);

    if (res.columns.length === 0) {
      thead.innerHTML = '';
      tbody.innerHTML = '<tr><td class="term-null">Query executed successfully (0 rows returned).</td></tr>';
    } else {
      thead.innerHTML = `<tr>${res.columns.map((c) => `<th>${escapeHtml(c)}</th>`).join('')}</tr>`;
      tbody.innerHTML = res.rows
        .map(
          (row) =>
            `<tr>${res.columns
              .map((c) => `<td>${row[c] === null || row[c] === undefined ? '<span class="term-null">NULL</span>' : escapeHtml(row[c])}</td>`)
              .join('')}</tr>`
        )
        .join('');
    }

    // Refresh sidebar row counts if statement may have mutated data/schema
    if (/^(INSERT|UPDATE|DELETE|CREATE|DROP|ALTER|TRUNCATE)\b/i.test(sql)) {
      loadManagerSchemaSidebar();
    }
  } catch (err) {
    state.lastSqlResult = null;
    document.getElementById('sqlMeta').textContent = '';
    document.getElementById('queryExportGroup').classList.add('hidden');
    thead.innerHTML = '';
    tbody.innerHTML = '';
    if (/Unauthorized|Forbidden/i.test(err.message)) {
      state.managerToken = null;
      sessionStorage.removeItem('medcore_mgr_token');
      showManagerLoginGate();
      showAlert('managerAuthAlert', 'Session expired. Please sign in again.', 'error');
      return;
    }
    showTermError(err.message);
  }
}

document.getElementById('runSqlBtn').addEventListener('click', () => runManagerSqlQuery());
document.getElementById('refreshTablesBtn').addEventListener('click', loadManagerSchemaSidebar);
document.getElementById('clearOutputBtn').addEventListener('click', () => {
  state.lastSqlResult = null;
  document.querySelector('#sqlResultTable thead').innerHTML = '';
  document.querySelector('#sqlResultTable tbody').innerHTML = '';
  document.getElementById('sqlMeta').textContent = '';
  document.getElementById('termEchoLine').textContent = 'Output cleared.';
  document.getElementById('queryExportGroup').classList.add('hidden');
  hideTermError();
});

document.getElementById('sqlEditor').addEventListener('keydown', (e) => {
  const editor = e.target;
  if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
    e.preventDefault();
    runManagerSqlQuery();
    return;
  }

  if (e.key === 'ArrowUp' && state.sqlHistory.length > 0) {
    const beforeCursor = editor.value.slice(0, editor.selectionStart);
    if (!beforeCursor.includes('\n')) {
      e.preventDefault();
      if (state.historyIndex <= 0) state.historyIndex = 0;
      else state.historyIndex -= 1;
      editor.value = state.sqlHistory[state.historyIndex] || '';
    }
  } else if (e.key === 'ArrowDown' && state.sqlHistory.length > 0) {
    const afterCursor = editor.value.slice(editor.selectionEnd);
    if (!afterCursor.includes('\n')) {
      e.preventDefault();
      if (state.historyIndex < state.sqlHistory.length - 1) {
        state.historyIndex += 1;
        editor.value = state.sqlHistory[state.historyIndex];
      } else {
        state.historyIndex = state.sqlHistory.length;
        editor.value = '';
      }
    }
  }
});

// ---------------------------------------------------------------------------
// MANAGER EXPORT HANDLERS (CSV & EXCEL .XLSX & FULL DB)
// ---------------------------------------------------------------------------
async function downloadAuthenticatedFile(url, options = {}, defaultFilename = 'export.bin') {
  const statusEl = document.getElementById('exportPanelStatus');
  statusEl.textContent = 'Preparing export...';
  statusEl.classList.remove('hidden');

  const headers = { ...(options.headers || {}) };
  if (state.managerToken) {
    headers.Authorization = `Bearer ${state.managerToken}`;
  }

  const res = await fetch(url, {
    credentials: 'include',
    ...options,
    headers
  });

  if (!res.ok) {
    let errMsg = 'Export failed';
    try {
      const errData = await res.json();
      errMsg = errData.error || errMsg;
    } catch {
      // ignore
    }
    statusEl.classList.add('hidden');
    throw new Error(errMsg);
  }

  const disposition = res.headers.get('Content-Disposition') || '';
  const match = disposition.match(/filename="([^"]+)"/);
  const filename = match ? match[1] : defaultFilename;

  const blob = await res.blob();
  const link = document.createElement('a');
  link.href = URL.createObjectURL(blob);
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(link.href);

  statusEl.textContent = `Downloaded ${filename}`;
  setTimeout(() => statusEl.classList.add('hidden'), 3500);
}

document.getElementById('exportQueryCsvBtn').addEventListener('click', async () => {
  if (!state.lastSqlResult) return;
  try {
    await downloadAuthenticatedFile(
      '/api/manager/export/query',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          columns: state.lastSqlResult.columns,
          rows: state.lastSqlResult.rows,
          format: 'csv',
          filename: 'query_result'
        })
      },
      'query_result.csv'
    );
  } catch (err) {
    showTermError(err.message);
  }
});

document.getElementById('exportQueryXlsxBtn').addEventListener('click', async () => {
  if (!state.lastSqlResult) return;
  try {
    await downloadAuthenticatedFile(
      '/api/manager/export/query',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          columns: state.lastSqlResult.columns,
          rows: state.lastSqlResult.rows,
          format: 'xlsx',
          filename: 'query_result'
        })
      },
      'query_result.xlsx'
    );
  } catch (err) {
    showTermError(err.message);
  }
});

document.getElementById('exportSingleCsvBtn').addEventListener('click', async () => {
  const tableName = document.getElementById('exportTableSelect').value;
  if (!tableName) return;
  try {
    await downloadAuthenticatedFile(
      `/api/manager/export/table/${encodeURIComponent(tableName)}?format=csv`,
      {},
      `${tableName}.csv`
    );
  } catch (err) {
    showTermError(err.message);
  }
});

document.getElementById('exportSingleXlsxBtn').addEventListener('click', async () => {
  const tableName = document.getElementById('exportTableSelect').value;
  if (!tableName) return;
  try {
    await downloadAuthenticatedFile(
      `/api/manager/export/table/${encodeURIComponent(tableName)}?format=xlsx`,
      {},
      `${tableName}.xlsx`
    );
  } catch (err) {
    showTermError(err.message);
  }
});

document.getElementById('exportFullXlsxBtn').addEventListener('click', async () => {
  try {
    await downloadAuthenticatedFile(
      '/api/manager/export/full?format=xlsx',
      {},
      'hospital_dbms_full.xlsx'
    );
  } catch (err) {
    showTermError(err.message);
  }
});

document.getElementById('exportFullCsvZipBtn').addEventListener('click', async () => {
  try {
    await downloadAuthenticatedFile(
      '/api/manager/export/full?format=csv-zip',
      {},
      'hospital_dbms_csv_export.zip'
    );
  } catch (err) {
    showTermError(err.message);
  }
});

initApp();
