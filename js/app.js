import {
  collection, doc, getDocs, getDoc, setDoc, deleteDoc, serverTimestamp
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";
import { db } from "./firebase-config.js";
import {
  loginWithGoogle, loginWithEmail, logoutUser,
  watchAuthState, adminCreateAuthAccount
} from "./auth.js";
import {
  esc, loadMonthRosterAndAvailability, renderRosterPage, getUnavailableForDate
} from "./roster.js";
import { renderCalendarPage } from "./calendar.js";

// --- Helpers ---
function getHKToday() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Hong_Kong" }).format(new Date());
}

// --- Global App State ---
const state = {
  user: null,
  currentPage: "dashboard",
  selectedMonth: getHKToday().slice(0, 7), // Auto-locked to current HKT month
  employees: [],
  shifts: [],
  holidays: {},
  holidayMeta: null,
  rosterMap: {},
  availabilityList: [],
  settings: {
    officeStart: "09:00",
    officeEnd: "18:00",
    fullDayHours: 9.0,
    halfDayHours: 4.0,
    highBalanceAlertHrs: 45,
    customSpecialDays: {}
  }
};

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

async function loadSelectedMonthData(yearMonth = state.selectedMonth) {
  state.selectedMonth = yearMonth;
  const { rosterMap, availabilityList } = await loadMonthRosterAndAvailability(yearMonth);
  state.rosterMap = rosterMap;
  state.availabilityList = availabilityList;
}

// --- Seed Default Rules & Shifts ---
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

// --- Page Router ---
async function renderPage(page) {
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

  if (page === "dashboard") return renderDashboard(main);
  if (page === "roster") {
    return renderRosterPage(main, {
      state, showToast, getHKToday,
      onDataChanged: async (nextMonth) => {
        await loadSelectedMonthData(nextMonth);
        renderPage("roster");
      }
    });
  }
  if (page === "calendar") {
    return renderCalendarPage(main, {
      state, getHKToday,
      onMonthChange: async (nextMonth) => {
        await loadSelectedMonthData(nextMonth);
        renderPage("calendar");
      },
      onJumpToRoster: () => renderPage("roster")
    });
  }
  if (page === "employees") return renderEmployees(main);
  if (page === "shifts") return renderShifts(main);
  if (page === "settings") return renderSettings(main);

  main.innerHTML = `
    <div class="bg-white rounded-xl border border-slate-200 p-8 text-center">
      <div class="inline-flex items-center px-3 py-1 rounded-full bg-indigo-50 text-indigo-700 text-xs font-semibold mb-3">Coming in Phase 3 / 4</div>
      <h2 class="text-lg font-bold text-slate-800">${titleMap[page]} Module</h2>
      <p class="text-slate-500 text-sm mt-1">Roster & Calendar are live! Next up: OT Logging, Comp-Off Claims & Manager Approvals.</p>
    </div>
  `;
}

// --- Dashboard (Now with Live Today's Coverage!) ---
function renderDashboard(container) {
  const today = getHKToday();
  const todayRoster = state.rosterMap[today] || {};
  const todayPh = state.holidays[today];
  const todayOff = getUnavailableForDate(today, state.availabilityList);

  const upcomingHolidays = Object.values(state.holidays)
    .filter(h => h.date >= today)
    .slice(0, 5);

  // Upcoming 7 days shifts & remarks in current loaded month
  const upcomingEvents = Object.values(state.rosterMap)
    .filter(r => r.date >= today && (r.remarks || r.uatPrimary || r.prdPrimary))
    .sort((a, b) => a.date.localeCompare(b.date))
    .slice(0, 7);

  container.innerHTML = `
    <div class="grid grid-cols-1 md:grid-cols-4 gap-4 mb-6">
      <div class="bg-white p-5 rounded-xl border border-slate-200">
        <div class="text-xs font-semibold text-slate-500 uppercase">Today (HKT)</div>
        <div class="text-2xl font-bold text-slate-800 mt-1">${today}</div>
        <div class="text-xs ${todayPh ? "text-rose-600 font-semibold" : "text-emerald-600"} mt-1">
          ${todayPh ? `🇭🇰 ${esc(todayPh.nameEn)}` : `Active Month: ${state.selectedMonth}`}
        </div>
      </div>

      <div class="bg-white p-5 rounded-xl border border-blue-200">
        <div class="text-xs font-semibold text-blue-600 uppercase">Today's UAT (16:30)</div>
        <div class="text-xl font-bold text-slate-800 mt-1">${esc(todayRoster.uatPrimary || "Unassigned")}</div>
        <div class="text-xs text-slate-500 mt-1">Backup: <b>${esc(todayRoster.uatBackup || "—")}</b></div>
      </div>

      <div class="bg-white p-5 rounded-xl border border-indigo-200">
        <div class="text-xs font-semibold text-indigo-600 uppercase">Today's PROD (20:00)</div>
        <div class="text-xl font-bold text-slate-800 mt-1">${esc(todayRoster.prdPrimary || "Unassigned")}</div>
        <div class="text-xs text-slate-500 mt-1">Backup: <b>${esc(todayRoster.prdBackup || "—")}</b></div>
      </div>

      <div class="bg-white p-5 rounded-xl border border-amber-200">
        <div class="text-xs font-semibold text-amber-700 uppercase">On Leave / Off Today</div>
        <div class="text-xl font-bold text-slate-800 mt-1">${todayOff.length ? todayOff.map(o => esc(o.userName)).join(", ") : "None"}</div>
        <div class="text-xs text-slate-500 mt-1">${todayRoster.officeDuty ? `Office: ${esc(todayRoster.officeDuty)}` : `${state.employees.filter(e => e.active).length} active staff`}</div>
      </div>
    </div>

    <div class="grid grid-cols-1 lg:grid-cols-2 gap-6">
      <div class="bg-white rounded-xl border border-slate-200 p-5">
        <div class="flex items-center justify-between mb-3">
          <h3 class="font-bold text-slate-800">Upcoming Schedule (${state.selectedMonth})</h3>
          <button id="dash-go-roster" class="text-xs text-indigo-600 font-semibold hover:underline">Edit Roster →</button>
        </div>
        ${upcomingEvents.length === 0
          ? `<p class="text-sm text-slate-500">No shifts scheduled yet for ${state.selectedMonth}. Open <b>Roster</b> to plan shifts.</p>`
          : `<div class="divide-y divide-slate-100 text-xs">
              ${upcomingEvents.map(r => `
                <div class="py-2.5 flex items-start justify-between gap-2">
                  <div>
                    <span class="font-mono font-bold text-slate-800">${r.date}</span>
                    ${r.remarks ? `<div class="text-orange-700 mt-0.5">🛠 ${esc(r.remarks)}</div>` : ""}
                  </div>
                  <div class="text-right shrink-0">
                    <div><span class="text-blue-700 font-semibold">UAT:</span> ${esc(r.uatPrimary || "—")}</div>
                    <div><span class="text-indigo-700 font-semibold">PRD:</span> ${esc(r.prdPrimary || "—")}</div>
                  </div>
                </div>
              `).join("")}
            </div>`}
      </div>

      <div class="bg-white rounded-xl border border-slate-200 p-5">
        <div class="flex items-center justify-between mb-3">
          <h3 class="font-bold text-slate-800">Upcoming HK Public Holidays</h3>
          ${state.user.role === "admin" && state.shifts.length === 0
            ? `<button id="btn-quick-seed" class="px-3 py-1.5 bg-indigo-600 text-white text-xs font-medium rounded-lg hover:bg-indigo-700">Initialize Defaults</button>`
            : `<button id="dash-go-cal" class="text-xs text-indigo-600 font-semibold hover:underline">Open Calendar →</button>`}
        </div>
        ${upcomingHolidays.length === 0
          ? `<p class="text-sm text-amber-600">No HK holidays loaded yet.</p>`
          : `<div class="divide-y divide-slate-100">
              ${upcomingHolidays.map(h => `
                <div class="py-2.5 flex justify-between text-xs">
                  <span class="font-mono font-bold text-slate-800">${h.date}</span>
                  <span class="text-slate-600">${esc(h.nameEn)} ${h.nameTc ? `(${esc(h.nameTc)})` : ""}</span>
                </div>
              `).join("")}
            </div>`}
      </div>
    </div>
  `;

  document.getElementById("btn-quick-seed")?.addEventListener("click", seedDefaults);
  document.getElementById("dash-go-roster")?.addEventListener("click", () => renderPage("roster"));
  document.getElementById("dash-go-cal")?.addEventListener("click", () => renderPage("calendar"));
}

// --- Employees, Shifts, Settings (Phase 1) ---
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

    <div class="bg-white rounded-xl border border-slate-200 overflow-x-auto">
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
              <td class="px-4 py-3 font-medium text-slate-800">${esc(e.name)}</td>
              <td class="px-4 py-3 text-slate-600">${esc(e.email)}</td>
              <td class="px-4 py-3">${esc(e.team || "-")}</td>
              <td class="px-4 py-3 uppercase text-xs font-semibold">${esc(e.role)}</td>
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
              <div class="font-bold text-slate-800">${esc(s.name)} <span class="text-xs font-mono bg-slate-100 px-1.5 py-0.5 rounded">${esc(s.code)}</span></div>
              <div class="text-xs text-slate-500 mt-0.5">${esc(s.startTime)} – ${esc(s.endTime)} · Default OT: <b>${s.defaultOtHrs} hrs</b></div>
            </div>
          </div>
          ${isAdmin ? `<button data-del-shift="${esc(s.id)}" class="text-xs text-rose-600 hover:underline">Delete</button>` : ""}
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
        <p>Source: <b>${esc(state.holidayMeta?.source || "-")}</b> · Loaded: <b>${state.holidayMeta?.count || 0}</b> dates · Last Sync: ${esc(state.holidayMeta?.updatedAt || "-")}</p>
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
    await Promise.all([loadHKHolidays(), loadMasterData(), loadSelectedMonthData()]);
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
