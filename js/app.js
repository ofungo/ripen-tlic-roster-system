import {
  collection, doc, getDocs, getDoc, setDoc, deleteDoc, serverTimestamp
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";
import { db } from "./firebase-config.js";
import {
  loginWithGoogle, loginWithEmail, logoutUser,
  watchAuthState, adminCreateAuthAccount
} from "./auth.js";

// --- Global App State ---
const state = {
  user: null,
  currentPage: "dashboard",
  employees: [],
  shifts: [],
  holidays: {},
  holidayMeta: null,
  settings: {
    officeStart: "09:00",
    officeEnd: "18:00",
    fullDayHours: 9.0,
    halfDayHours: 4.0,
    highBalanceAlertHrs: 45,
    customSpecialDays: {}
  }
};

// --- Helpers ---
function getHKToday() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Hong_Kong" }).format(new Date());
}

function showToast(msg, type = "info") {
  const el = document.getElementById("toast");
  const colors = {
    info: "bg-slate-800 text-white",
    success: "bg-emerald-600 text-white",
    error: "bg-rose-600 text-white"
  };
  el.className = `fixed bottom-5 right-5 z-50 px-4 py-3 rounded-lg shadow-lg text-sm font-medium transition-all ${colors[type] || colors.info}`;
  el.textContent = msg;
  el.classList.remove("hidden");
  setTimeout(() => el.classList.add("hidden"), 3500);
}

// --- Data Loaders ---
async function loadHKHolidays() {
  try {
    const res = await fetch(`./data/hk-holidays.json?v=${Date.now()}`);
    if (!res.ok) throw new Error("Holiday JSON not found yet");
    const json = await res.json();
    state.holidays = json.holidays || {};
    state.holidayMeta = { source: json.source, updatedAt: json.updatedAt, count: Object.keys(state.holidays).length };
  } catch (err) {
    console.warn("HK Holidays not loaded yet:", err.message);
    state.holidays = {};
    state.holidayMeta = { source: "Not synced yet (Run GitHub Action)", updatedAt: "-", count: 0 };
  }
}

async function loadMasterData() {
  const [empSnap, shiftSnap, setSnap] = await Promise.all([
    getDocs(collection(db, "users")),
    getDocs(collection(db, "shifts")),
    getDoc(doc(db, "settings", "global"))
  ]);

  state.employees = empSnap.docs.map(d => ({ id: d.id, ...d.data() }))
    .sort((a, b) => (a.name || "").localeCompare(b.name || ""));
  state.shifts = shiftSnap.docs.map(d => ({ id: d.id, ...d.data() }))
    .sort((a, b) => (a.code || "").localeCompare(b.code || ""));
  if (setSnap.exists()) {
    state.settings = { ...state.settings, ...setSnap.data() };
  }
}

// --- Seed Default Rules & Shifts (1-Click for Admin) ---
async function seedDefaults() {
  if (state.user.role !== "admin") return;
  await setDoc(doc(db, "settings", "global"), {
    officeStart: "09:00",
    officeEnd: "18:00",
    fullDayHours: 9.0,
    halfDayHours: 4.0,
    highBalanceAlertHrs: 45,
    customSpecialDays: {
      "2026-12-22": { nameEn: "Winter Solstice (UAT starts 12:30)", nameTc: "冬至" }
    },
    updatedAt: serverTimestamp()
  }, { merge: true });

  const defaultShifts = [
    { id: "UAT", code: "UAT", name: "TWS UAT Batch", startTime: "16:30", endTime: "22:00", defaultOtHrs: 2.5, weekdays: [1,2,3,4,5], color: "#2563eb" },
    { id: "PRD_WKD", code: "PRD-WKD", name: "TWS UAT + PROD (Mon-Fri)", startTime: "16:30", endTime: "04:00", defaultOtHrs: 3.0, weekdays: [1,2,3,4,5], color: "#4f46e5" },
    { id: "PRD_SAT", code: "PRD-SAT", name: "TWS PROD Batch (Saturday)", startTime: "20:00", endTime: "04:00", defaultOtHrs: 8.0, weekdays: [6], color: "#7c3aed" },
    { id: "MONTH_END", code: "ME", name: "Month-End Extended Batch", startTime: "20:00", endTime: "07:00", defaultOtHrs: 11.0, weekdays: [1,2,3,4,5,6], color: "#d97706" }
  ];

  for (const s of defaultShifts) {
    await setDoc(doc(db, "shifts", s.id), s, { merge: true });
  }
  await loadMasterData();
  showToast("Default shifts & OT rules initialized!", "success");
  renderPage(state.currentPage);
}

// --- Page Renderers ---
function renderPage(page) {
  state.currentPage = page;
  document.querySelectorAll("[data-nav]").forEach(btn => {
    const active = btn.dataset.nav === page;
    btn.className = active
      ? "w-full flex items-center gap-3 px-3 py-2.5 rounded-lg bg-indigo-600 text-white font-medium text-sm"
      : "w-full flex items-center gap-3 px-3 py-2.5 rounded-lg text-slate-300 hover:bg-slate-800 hover:text-white text-sm";
  });

  const main = document.getElementById("main-content");
  const titleMap = {
    dashboard: "Dashboard",
    calendar: "Calendar",
    roster: "Shift Roster",
    ot: "OT & Claims",
    employees: "Employees",
    shifts: "Shift Templates",
    reports: "Reports",
    settings: "Settings"
  };
  document.getElementById("page-title").textContent = titleMap[page] || "Dashboard";

  if (page === "employees") return renderEmployees(main);
  if (page === "shifts") return renderShifts(main);
  if (page === "settings") return renderSettings(main);
  if (page === "dashboard") return renderDashboardPlaceholder(main);

  main.innerHTML = `
    <div class="bg-white rounded-xl border border-slate-200 p-8 text-center">
      <div class="inline-flex items-center px-3 py-1 rounded-full bg-indigo-50 text-indigo-700 text-xs font-semibold mb-3">Coming in Next Phase</div>
      <h2 class="text-lg font-bold text-slate-800">${titleMap[page]} Module</h2>
      <p class="text-slate-500 text-sm mt-1">Phase 1 foundation is live. Once you verify Login, Employees, Shifts, Settings & HK Holidays, we will build this module next.</p>
    </div>
  `;
}

function renderDashboardPlaceholder(container) {
  const today = getHKToday();
  const currentMonth = today.slice(0, 7);
  const upcomingHolidays = Object.values(state.holidays)
    .filter(h => h.date >= today)
    .slice(0, 5);

  container.innerHTML = `
    <div class="grid grid-cols-1 md:grid-cols-4 gap-4 mb-6">
      <div class="bg-white p-5 rounded-xl border border-slate-200">
        <div class="text-xs font-semibold text-slate-500 uppercase">Today (HKT)</div>
        <div class="text-2xl font-bold text-slate-800 mt-1">${today}</div>
        <div class="text-xs text-emerald-600 mt-1">Auto-locked to ${currentMonth}</div>
      </div>
      <div class="bg-white p-5 rounded-xl border border-slate-200">
        <div class="text-xs font-semibold text-slate-500 uppercase">Active Team Members</div>
        <div class="text-2xl font-bold text-slate-800 mt-1">${state.employees.filter(e => e.active).length}</div>
        <div class="text-xs text-slate-500 mt-1">${state.employees.length} total registered</div>
      </div>
      <div class="bg-white p-5 rounded-xl border border-slate-200">
        <div class="text-xs font-semibold text-slate-500 uppercase">Shift Templates</div>
        <div class="text-2xl font-bold text-slate-800 mt-1">${state.shifts.length}</div>
        <div class="text-xs text-slate-500 mt-1">Full Day: ${state.settings.fullDayHours}h | Half: ${state.settings.halfDayHours}h</div>
      </div>
      <div class="bg-white p-5 rounded-xl border border-slate-200">
        <div class="text-xs font-semibold text-slate-500 uppercase">HK Public Holidays</div>
        <div class="text-2xl font-bold text-slate-800 mt-1">${state.holidayMeta?.count || 0}</div>
        <div class="text-xs text-slate-500 mt-1">Source: ${state.holidayMeta?.source || "-"}</div>
      </div>
    </div>

    <div class="bg-white rounded-xl border border-slate-200 p-5">
      <div class="flex items-center justify-between mb-3">
        <h3 class="font-bold text-slate-800">Upcoming Hong Kong Public Holidays</h3>
        ${state.user.role === "admin" && state.shifts.length === 0
          ? `<button id="btn-quick-seed" class="px-3 py-1.5 bg-indigo-600 text-white text-xs font-medium rounded-lg hover:bg-indigo-700">Initialize Default Shifts & Rules</button>`
          : ""}
      </div>
      ${upcomingHolidays.length === 0
        ? `<p class="text-sm text-amber-600">No HK holidays loaded yet. Run the <b>Update HK Public Holidays</b> GitHub Action in your repository.</p>`
        : `<div class="divide-y divide-slate-100">
            ${upcomingHolidays.map(h => `
              <div class="py-2.5 flex justify-between text-sm">
                <span class="font-medium text-slate-800">${h.date}</span>
                <span class="text-slate-600">${h.nameEn} ${h.nameTc ? `(${h.nameTc})` : ""}</span>
              </div>
            `).join("")}
          </div>`
      }
    </div>
  `;

  document.getElementById("btn-quick-seed")?.addEventListener("click", seedDefaults);
}

function renderEmployees(container) {
  const isAdmin = state.user.role === "admin";
  container.innerHTML = `
    ${isAdmin ? `
    <div class="bg-white rounded-xl border border-slate-200 p-5 mb-6">
      <h3 class="font-bold text-slate-800 mb-3">Add / Update Team Member</h3>
      <form id="emp-form" class="grid grid-cols-1 md:grid-cols-3 gap-3">
        <input name="name" required placeholder="Display Name (e.g. Don)" class="border rounded-lg px-3 py-2 text-sm" />
        <input name="email" type="email" required placeholder="Email (Google or Login Email)" class="border rounded-lg px-3 py-2 text-sm" />
        <select name="team" class="border rounded-lg px-3 py-2 text-sm">
          <option value="Operator">Shift Operator</option>
          <option value="Engineer">System Engineer</option>
          <option value="Management">Management / SDM</option>
        </select>
        <select name="role" class="border rounded-lg px-3 py-2 text-sm">
          <option value="staff">Staff (View + Submit Own OT)</option>
          <option value="approver">Approver (Manage Roster + Approve OT)</option>
          <option value="admin">Admin (Full Control)</option>
        </select>
        <input name="openingBalanceHrs" type="number" step="0.5" value="0" placeholder="Opening OT Balance (hrs)" class="border rounded-lg px-3 py-2 text-sm" />
        <input name="tempPassword" type="password" minlength="6" placeholder="Optional: Password (for non-Google login)" class="border rounded-lg px-3 py-2 text-sm" />
        <div class="md:col-span-3 flex items-center justify-between pt-1">
          <label class="flex items-center gap-2 text-sm text-slate-600">
            <input type="checkbox" name="active" checked class="rounded" /> Active account
          </label>
          <button type="submit" class="px-4 py-2 bg-indigo-600 text-white text-sm font-medium rounded-lg hover:bg-indigo-700">Save Employee</button>
        </div>
      </form>
    </div>` : ""}

    <div class="bg-white rounded-xl border border-slate-200 overflow-hidden">
      <table class="w-full text-sm text-left">
        <thead class="bg-slate-50 text-slate-600 border-b">
          <tr>
            <th class="px-4 py-3">Name</th>
            <th class="px-4 py-3">Email</th>
            <th class="px-4 py-3">Team</th>
            <th class="px-4 py-3">Role</th>
            <th class="px-4 py-3">Opening Bal (h)</th>
            <th class="px-4 py-3">Status</th>
          </tr>
        </thead>
        <tbody class="divide-y divide-slate-100">
          ${state.employees.map(e => `
            <tr>
              <td class="px-4 py-3 font-medium text-slate-800">${e.name}</td>
              <td class="px-4 py-3 text-slate-600">${e.email}</td>
              <td class="px-4 py-3">${e.team || "-"}</td>
              <td class="px-4 py-3 uppercase text-xs font-semibold">${e.role}</td>
              <td class="px-4 py-3">${e.openingBalanceHrs ?? 0}h</td>
              <td class="px-4 py-3">
                <span class="px-2 py-0.5 rounded-full text-xs font-medium ${e.active ? "bg-emerald-100 text-emerald-700" : "bg-slate-200 text-slate-600"}">
                  ${e.active ? "Active" : "Inactive"}
                </span>
              </td>
            </tr>
          `).join("")}
        </tbody>
      </table>
    </div>
  `;

  document.getElementById("emp-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const email = fd.get("email").toString().trim().toLowerCase();
    const tempPassword = fd.get("tempPassword").toString();

    try {
      await setDoc(doc(db, "users", email), {
        name: fd.get("name").toString().trim(),
        email,
        team: fd.get("team"),
        role: fd.get("role"),
        openingBalanceHrs: parseFloat(fd.get("openingBalanceHrs") || "0"),
        active: fd.get("active") === "on",
        updatedAt: serverTimestamp()
      }, { merge: true });

      if (tempPassword) {
        try {
          await adminCreateAuthAccount(email, tempPassword);
          showToast(`Saved ${email} + created Email/Password login!`, "success");
        } catch (authErr) {
          showToast(`Saved profile, but Auth note: ${authErr.code}`, "info");
        }
      } else {
        showToast(`Saved employee ${email}!`, "success");
      }
      await loadMasterData();
      renderEmployees(container);
    } catch (err) {
      showToast(`Error: ${err.message}`, "error");
    }
  });
}

function renderShifts(container) {
  const isAdmin = state.user.role === "admin";
  container.innerHTML = `
    ${isAdmin ? `
    <div class="bg-white rounded-xl border border-slate-200 p-5 mb-6">
      <div class="flex justify-between items-center mb-3">
        <h3 class="font-bold text-slate-800">Add / Edit Shift Template</h3>
        <button id="btn-seed-shifts" class="px-3 py-1.5 bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-medium rounded-lg">Load TWS Defaults</button>
      </div>
      <form id="shift-form" class="grid grid-cols-1 md:grid-cols-5 gap-3">
        <input name="code" required placeholder="Code (e.g. UAT)" class="border rounded-lg px-3 py-2 text-sm" />
        <input name="name" required placeholder="Shift Name" class="border rounded-lg px-3 py-2 text-sm md:col-span-2" />
        <input name="startTime" type="time" required value="16:30" class="border rounded-lg px-3 py-2 text-sm" />
        <input name="endTime" type="time" required value="22:00" class="border rounded-lg px-3 py-2 text-sm" />
        <input name="defaultOtHrs" type="number" step="0.5" required value="2.5" placeholder="Default OT (hrs)" class="border rounded-lg px-3 py-2 text-sm" />
        <input name="color" type="color" value="#2563eb" class="border rounded-lg h-10 w-full px-1" />
        <button type="submit" class="md:col-span-3 px-4 py-2 bg-indigo-600 text-white text-sm font-medium rounded-lg hover:bg-indigo-700">Save Shift Template</button>
      </form>
    </div>` : ""}

    <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
      ${state.shifts.map(s => `
        <div class="bg-white rounded-xl border border-slate-200 p-4 flex items-center justify-between">
          <div class="flex items-center gap-3">
            <span class="w-3 h-10 rounded-full" style="background:${s.color || "#2563eb"}"></span>
            <div>
              <div class="font-bold text-slate-800">${s.name} <span class="text-xs font-mono bg-slate-100 px-1.5 py-0.5 rounded">${s.code}</span></div>
              <div class="text-xs text-slate-500 mt-0.5">${s.startTime} – ${s.endTime} · Default OT: <b>${s.defaultOtHrs} hrs</b></div>
            </div>
          </div>
          ${isAdmin ? `<button data-del-shift="${s.id}" class="text-xs text-rose-600 hover:underline">Delete</button>` : ""}
        </div>
      `).join("") || `<p class="text-sm text-slate-500">No shift templates yet. Click "Load TWS Defaults" above.</p>`}
    </div>
  `;

  document.getElementById("btn-seed-shifts")?.addEventListener("click", seedDefaults);
  document.getElementById("shift-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const code = fd.get("code").toString().trim().toUpperCase();
    await setDoc(doc(db, "shifts", code), {
      code,
      name: fd.get("name").toString().trim(),
      startTime: fd.get("startTime"),
      endTime: fd.get("endTime"),
      defaultOtHrs: parseFloat(fd.get("defaultOtHrs")),
      color: fd.get("color")
    }, { merge: true });
    showToast(`Saved shift ${code}`, "success");
    await loadMasterData();
    renderShifts(container);
  });

  container.querySelectorAll("[data-del-shift]").forEach(btn => {
    btn.addEventListener("click", async () => {
      await deleteDoc(doc(db, "shifts", btn.dataset.delShift));
      showToast("Shift deleted", "info");
      await loadMasterData();
      renderShifts(container);
    });
  });
}

function renderSettings(container) {
  const isAdmin = state.user.role === "admin";
  const s = state.settings;
  container.innerHTML = `
    <div class="bg-white rounded-xl border border-slate-200 p-6 max-w-2xl">
      <h3 class="font-bold text-slate-800 mb-4">OT & Office Hour Policy</h3>
      <form id="settings-form" class="space-y-4">
        <div class="grid grid-cols-2 gap-4">
          <div>
            <label class="block text-xs font-semibold text-slate-600 mb-1">Office Start (HKT)</label>
            <input name="officeStart" type="time" value="${s.officeStart}" ${isAdmin ? "" : "disabled"} class="w-full border rounded-lg px-3 py-2 text-sm" />
          </div>
          <div>
            <label class="block text-xs font-semibold text-slate-600 mb-1">Office End (HKT)</label>
            <input name="officeEnd" type="time" value="${s.officeEnd}" ${isAdmin ? "" : "disabled"} class="w-full border rounded-lg px-3 py-2 text-sm" />
          </div>
          <div>
            <label class="block text-xs font-semibold text-slate-600 mb-1">Full Day OT Claim (hrs)</label>
            <input name="fullDayHours" type="number" step="0.5" value="${s.fullDayHours}" ${isAdmin ? "" : "disabled"} class="w-full border rounded-lg px-3 py-2 text-sm" />
          </div>
          <div>
            <label class="block text-xs font-semibold text-slate-600 mb-1">Half Day OT Claim (hrs)</label>
            <input name="halfDayHours" type="number" step="0.5" value="${s.halfDayHours}" ${isAdmin ? "" : "disabled"} class="w-full border rounded-lg px-3 py-2 text-sm" />
          </div>
          <div>
            <label class="block text-xs font-semibold text-slate-600 mb-1">High Balance Alert Threshold (hrs)</label>
            <input name="highBalanceAlertHrs" type="number" step="1" value="${s.highBalanceAlertHrs}" ${isAdmin ? "" : "disabled"} class="w-full border rounded-lg px-3 py-2 text-sm" />
          </div>
        </div>
        ${isAdmin ? `<button type="submit" class="px-4 py-2 bg-indigo-600 text-white text-sm font-medium rounded-lg hover:bg-indigo-700">Save Settings</button>` : ""}
      </form>

      <hr class="my-6" />
      <div class="text-sm text-slate-600">
        <div class="font-bold text-slate-800 mb-1">HK Public Holiday Sync Status</div>
        <p>Source: <b>${state.holidayMeta?.source || "-"}</b> · Loaded: <b>${state.holidayMeta?.count || 0}</b> dates · Last Sync: ${state.holidayMeta?.updatedAt || "-"}</p>
      </div>
    </div>
  `;

  document.getElementById("settings-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    await setDoc(doc(db, "settings", "global"), {
      officeStart: fd.get("officeStart"),
      officeEnd: fd.get("officeEnd"),
      fullDayHours: parseFloat(fd.get("fullDayHours")),
      halfDayHours: parseFloat(fd.get("halfDayHours")),
      highBalanceAlertHrs: parseFloat(fd.get("highBalanceAlertHrs")),
      updatedAt: serverTimestamp()
    }, { merge: true });
    await loadMasterData();
    showToast("Settings saved!", "success");
  });
}

// --- Wire Up Auth & Navigation ---
document.getElementById("btn-google-login").addEventListener("click", async () => {
  document.getElementById("login-error").classList.add("hidden");
  try {
    await loginWithGoogle();
  } catch (err) {
    const el = document.getElementById("login-error");
    el.textContent = err.message;
    el.classList.remove("hidden");
  }
});

document.getElementById("email-login-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  document.getElementById("login-error").classList.add("hidden");
  const email = document.getElementById("login-email").value;
  const pwd = document.getElementById("login-password").value;
  try {
    await loginWithEmail(email, pwd);
  } catch (err) {
    const el = document.getElementById("login-error");
    el.textContent = "Invalid email or password.";
    el.classList.remove("hidden");
  }
});

document.getElementById("btn-logout").addEventListener("click", logoutUser);

document.querySelectorAll("[data-nav]").forEach(btn => {
  btn.addEventListener("click", () => renderPage(btn.dataset.nav));
});

watchAuthState(
  async (userProfile) => {
    state.user = userProfile;
    document.getElementById("login-screen").classList.add("hidden");
    document.getElementById("app-shell").classList.remove("hidden");
    document.getElementById("user-badge").textContent = `${userProfile.name} (${userProfile.role})`;
    await Promise.all([loadHKHolidays(), loadMasterData()]);
    renderPage("dashboard");
  },
  (reason) => {
    document.getElementById("app-shell").classList.add("hidden");
    document.getElementById("login-screen").classList.remove("hidden");
    const el = document.getElementById("login-error");
    el.textContent = reason;
    el.classList.remove("hidden");
  },
  () => {
    document.getElementById("app-shell").classList.add("hidden");
    document.getElementById("login-screen").classList.remove("hidden");
  }
);
