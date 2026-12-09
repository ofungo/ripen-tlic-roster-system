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
import {
  loadAllOtRecords, computeBalances, approveOrRejectRecord, renderOtPage
} from "./ot.js";
import { renderReportsPage } from "./reports.js";
import { renderMigrationAndAuditSection } from "./migration.js";
import {
  testSharedWebhook, syncSharedCalendarEvents, buildOtClaimEvent
} from "./gcal.js";

function getHKToday() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Hong_Kong" }).format(new Date());
}

const state = {
  user: null,
  currentPage: "dashboard",
  selectedMonth: getHKToday().slice(0, 7),
  employees: [],
  shifts: [],
  holidays: {},
  holidayMeta: null,
  rosterMap: {},
  rawAvailabilityList: [],
  availabilityList: [],
  otRecords: [],
  settings: {
    officeStart: "09:00",
    officeEnd: "18:00",
    fullDayHours: 9.0,
    halfDayHours: 4.0,
    highBalanceAlertHrs: 45,
    customSpecialDays: {},
    gcal: {
      webhookUrl: "",
      webhookToken: "",
      autoSyncShared: false,
      oauthClientId: ""
    }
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
  setTimeout(() => el.classList.add("hidden"), 4000);
}

// Helper: auto-syncs events to Shared Google Calendar if enabled in Settings
async function tryAutoSyncShared(events) {
  const gcal = state.settings.gcal || {};
  if (!gcal.autoSyncShared || !gcal.webhookUrl || !gcal.webhookToken) return;
  try {
    await syncSharedCalendarEvents(events, gcal);
  } catch (err) {
    console.warn("Shared Calendar auto-sync warning:", err.message);
    showToast(`Saved to DB, but Shared Cal sync note: ${err.message}`, "info");
  }
}

function syncMergedAvailability() {
  const approvedClaims = state.otRecords
    .filter(r => r.type === "CLAIM" && r.status === "APPROVED" && r.month === state.selectedMonth)
    .map(r => ({
      id: `ot_claim_${r.id}`,
      isOtClaim: true,
      userEmail: r.userEmail,
      userName: r.userName,
      startDate: r.date,
      endDate: r.date,
      type: "OT Comp-Off",
      note: `${r.hours}h`
    }));
  state.availabilityList = [...state.rawAvailabilityList, ...approvedClaims]
    .sort((a, b) => a.startDate.localeCompare(b.startDate));
}

function updateSidebarBadges() {
  const pendingCount = state.otRecords.filter(r => r.status === "PENDING").length;
  const otNav = document.querySelector('[data-nav="ot"]');
  if (otNav) {
    otNav.innerHTML = pendingCount > 0
      ? `<span class="flex-1 text-left">OT & Claims</span><span class="px-1.5 py-0.5 rounded-full text-[10px] font-bold bg-rose-500 text-white">${pendingCount}</span>`
      : `OT & Claims`;
  }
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
    const raw = setSnap.data();
    state.settings = {
      ...state.settings,
      ...raw,
      gcal: { ...state.settings.gcal, ...(raw.gcal || {}) }
    };
  }
}

async function loadSelectedMonthData(yearMonth = state.selectedMonth) {
  state.selectedMonth = yearMonth;
  const { rosterMap, availabilityList } = await loadMonthRosterAndAvailability(yearMonth);
  state.rosterMap = rosterMap;
  state.rawAvailabilityList = availabilityList;
  syncMergedAvailability();
}

async function refreshOtData() {
  state.otRecords = await loadAllOtRecords();
  syncMergedAvailability();
  updateSidebarBadges();
}

// --- Seed Defaults ---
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
  for (const s of defaultShifts) await setDoc(doc(db, "shifts", s.id), s, { merge: true });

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
  updateSidebarBadges();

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
      state, showToast, getHKToday, tryAutoSyncShared,
      onDataChanged: async (nextMonth) => {
        await loadSelectedMonthData(nextMonth);
        renderPage("roster");
      }
    });
  }
  if (page === "calendar") {
    return renderCalendarPage(main, {
      state, showToast, getHKToday, tryAutoSyncShared,
      onMonthChange: async (nextMonth) => {
        await loadSelectedMonthData(nextMonth);
        renderPage("calendar");
      },
      onJumpToRoster: () => renderPage("roster"),
      onLogOtForDate: (dateStr) => {
        state.otUi = { ...(state.otUi || {}), activeTab: "earn", prefillDate: dateStr };
        renderPage("ot");
      }
    });
  }
  if (page === "ot") {
    return renderOtPage(main, {
      state, showToast, getHKToday, tryAutoSyncShared,
      onOtChanged: async () => {
        await refreshOtData();
        renderPage("ot");
      }
    });
  }
  if (page === "reports") {
    return renderReportsPage(main, { state, showToast, getHKToday });
  }
  if (page === "employees") return renderEmployees(main);
  if (page === "shifts") return renderShifts(main);
  if (page === "settings") return renderSettings(main);
}

// --- Dashboard ---
function renderDashboard(container) {
  const today = getHKToday();
  const isApprover = ["admin", "approver"].includes(state.user.role);
  const fullDayHrs = Number(state.settings.fullDayHours || 9.0);
  const alertHrs = Number(state.settings.highBalanceAlertHrs || 45);

  const todayRoster = state.rosterMap[today] || {};
  const todayPh = state.holidays[today];
  const todayOff = getUnavailableForDate(today, state.availabilityList);

  const balances = computeBalances(state.employees, state.otRecords, fullDayHrs);
  const myBal = balances.get(state.user.email) || { balance: 0, equivDays: 0, earnedPending: 0, claimedPending: 0 };
  const pendingList = state.otRecords.filter(r => r.status === "PENDING");
  const teamBalances = [...balances.values()]
    .filter(b => b.active || b.balance !== 0)
    .sort((a, b) => b.balance - a.balance);

  const upcomingHolidays = Object.values(state.holidays).filter(h => h.date >= today).slice(0, 4);

  container.innerHTML = `
    <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 mb-6">
      <div class="bg-white p-5 rounded-xl border border-indigo-200">
        <div class="text-xs font-semibold text-indigo-600 uppercase">My OT Balance</div>
        <div class="text-2xl font-bold text-slate-800 mt-1">${myBal.balance}h <span class="text-sm font-medium text-slate-500">(${myBal.equivDays}d)</span></div>
        <div class="text-xs text-slate-500 mt-1 flex items-center justify-between">
          <span>Pending: +${myBal.earnedPending}h / -${myBal.claimedPending}h</span>
          <button id="dash-log-ot" class="text-indigo-600 font-semibold hover:underline">+ Log OT</button>
        </div>
      </div>

      <div class="bg-white p-5 rounded-xl border border-blue-200">
        <div class="text-xs font-semibold text-blue-600 uppercase">Today's UAT (16:30)</div>
        <div class="text-xl font-bold text-slate-800 mt-1">${esc(todayRoster.uatPrimary || (todayPh ? "Public Holiday" : "Unassigned"))}</div>
        <div class="text-xs text-slate-500 mt-1">Backup: <b>${esc(todayRoster.uatBackup || "—")}</b></div>
      </div>

      <div class="bg-white p-5 rounded-xl border border-purple-200">
        <div class="text-xs font-semibold text-purple-600 uppercase">Today's PROD (20:00)</div>
        <div class="text-xl font-bold text-slate-800 mt-1">${esc(todayRoster.prdPrimary || (todayPh ? "Public Holiday" : "Unassigned"))}</div>
        <div class="text-xs text-slate-500 mt-1">Backup: <b>${esc(todayRoster.prdBackup || "—")}</b></div>
      </div>

      <div class="bg-white p-5 rounded-xl border border-amber-200">
        <div class="text-xs font-semibold text-amber-700 uppercase">Off / Comp-Off Today (${today})</div>
        <div class="text-lg font-bold text-slate-800 mt-1 truncate">${todayOff.length ? todayOff.map(o => esc(o.userName)).join(", ") : "All On Duty"}</div>
        <div class="text-xs ${todayPh ? "text-rose-600 font-semibold" : "text-slate-500"} mt-1">
          ${todayPh ? `🇭🇰 ${esc(todayPh.nameEn)}` : (todayRoster.officeDuty ? `Office: ${esc(todayRoster.officeDuty)}` : "Normal working day")}
        </div>
      </div>
    </div>

    ${isApprover && pendingList.length > 0 ? `
      <div class="bg-amber-50/70 border border-amber-300 rounded-xl p-5 mb-6">
        <div class="flex items-center justify-between mb-3">
          <h3 class="font-bold text-amber-900 text-sm">⚡ Pending OT Approvals (${pendingList.length})</h3>
          <button id="dash-open-ledger" class="text-xs font-semibold text-amber-900 hover:underline">View Full Ledger →</button>
        </div>
        <div class="space-y-2">
          ${pendingList.slice(0, 5).map(r => `
            <div class="bg-white rounded-lg border border-amber-200 px-4 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs">
              <div>
                <span class="font-bold text-slate-800">${esc(r.userName)}</span>
                <span class="mx-1.5 font-mono font-bold ${r.type === "EARN" ? "text-emerald-700" : "text-rose-700"}">${r.type === "EARN" ? `+${r.hours}h` : `-${r.hours}h`}</span>
                <span class="font-mono text-slate-500">${esc(r.date)}</span>
                <span class="ml-1.5 text-slate-600">· ${esc(r.category || r.dayType)} ${r.reason ? `— ${esc(r.reason)}` : ""}</span>
              </div>
              <div class="flex items-center gap-1.5">
                <button data-dash-approve="${r.id}" class="px-2.5 py-1 rounded bg-emerald-600 hover:bg-emerald-700 text-white font-semibold">Approve</button>
                <button data-dash-reject="${r.id}" class="px-2.5 py-1 rounded bg-rose-600 hover:bg-rose-700 text-white font-semibold">Reject</button>
              </div>
            </div>
          `).join("")}
        </div>
      </div>
    ` : ""}

    <div class="grid grid-cols-1 lg:grid-cols-2 gap-6">
      <div class="bg-white rounded-xl border border-slate-200 p-5">
        <div class="flex items-center justify-between mb-3">
          <h3 class="font-bold text-slate-800">Team OT Balance Health</h3>
          <span class="text-[11px] text-slate-400">Alert ≥ ${alertHrs}h</span>
        </div>
        <div class="space-y-3">
          ${teamBalances.map(b => {
            const pct = Math.min(100, Math.max(0, Math.round((b.balance / Math.max(alertHrs * 1.6, 72)) * 100)));
            const barColor = b.balance >= alertHrs * 1.6 ? "bg-rose-500" : b.balance >= alertHrs ? "bg-amber-500" : "bg-indigo-500";
            return `
              <div>
                <div class="flex justify-between text-xs mb-1">
                  <span class="font-semibold text-slate-800">${esc(b.name)} <span class="text-slate-400 font-normal">(${esc(b.team || "Staff")})</span></span>
                  <span class="font-mono font-bold ${b.balance >= alertHrs ? "text-rose-700" : "text-slate-700"}">${b.balance}h <span class="text-slate-400 font-normal">(${b.equivDays}d)</span></span>
                </div>
                <div class="w-full bg-slate-100 rounded-full h-2 overflow-hidden">
                  <div class="${barColor} h-2 rounded-full" style="width:${pct}%"></div>
                </div>
              </div>`;
          }).join("") || `<p class="text-xs text-slate-400">No active staff found.</p>`}
        </div>
      </div>

      <div class="bg-white rounded-xl border border-slate-200 p-5">
        <div class="flex items-center justify-between mb-3">
          <h3 class="font-bold text-slate-800">Upcoming HK Public Holidays</h3>
          ${state.user.role === "admin" && state.shifts.length === 0
            ? `<button id="btn-quick-seed" class="px-3 py-1.5 bg-indigo-600 text-white text-xs font-medium rounded-lg">Initialize Defaults</button>`
            : `<button id="dash-go-cal" class="text-xs text-indigo-600 font-semibold hover:underline">Open Calendar →</button>`}
        </div>
        <div class="divide-y divide-slate-100">
          ${upcomingHolidays.map(h => `
            <div class="py-2.5 flex justify-between text-xs">
              <span class="font-mono font-bold text-slate-800">${h.date}</span>
              <span class="text-slate-600">${esc(h.nameEn)} ${h.nameTc ? `(${esc(h.nameTc)})` : ""}</span>
            </div>
          `).join("") || `<p class="text-xs text-amber-600">No HK holidays loaded yet.</p>`}
        </div>
      </div>
    </div>
  `;

  document.getElementById("btn-quick-seed")?.addEventListener("click", seedDefaults);
  document.getElementById("dash-go-cal")?.addEventListener("click", () => renderPage("calendar"));
  document.getElementById("dash-log-ot")?.addEventListener("click", () => {
    state.otUi = { ...(state.otUi || {}), activeTab: "earn", prefillDate: today };
    renderPage("ot");
  });
  document.getElementById("dash-open-ledger")?.addEventListener("click", () => {
    state.otUi = { ...(state.otUi || {}), activeTab: "ledger", filterStatus: "PENDING" };
    renderPage("ot");
  });

  container.querySelectorAll("[data-dash-approve]").forEach(btn => {
    btn.addEventListener("click", async () => {
      const rec = state.otRecords.find(r => r.id === btn.dataset.dashApprove);
      if (!rec) return;
      await approveOrRejectRecord(rec, "APPROVED", state.user);
      if (rec.type === "CLAIM") {
        await tryAutoSyncShared([buildOtClaimEvent({ ...rec, status: "APPROVED" })]);
      }
      showToast(`Approved ${rec.userName}'s ${rec.hours}h ${rec.type}!`, "success");
      await refreshOtData();
      renderDashboard(container);
    });
  });

  container.querySelectorAll("[data-dash-reject]").forEach(btn => {
    btn.addEventListener("click", async () => {
      const rec = state.otRecords.find(r => r.id === btn.dataset.dashReject);
      if (!rec) return;
      const reason = prompt("Reason for rejection (optional):") ?? "";
      await approveOrRejectRecord(rec, "REJECTED", state.user, reason.trim());
      if (rec.type === "CLAIM") {
        await tryAutoSyncShared([buildOtClaimEvent(rec, true)]);
      }
      showToast(`Rejected ${rec.userName}'s entry.`, "info");
      await refreshOtData();
      renderDashboard(container);
    });
  });
}

// --- Employees ---
function renderEmployees(container) {
  const isAdmin = state.user.role === "admin";
  container.innerHTML = `
    ${isAdmin ? `
    <div class="bg-white rounded-xl border border-slate-200 p-5 mb-6">
      <h3 class="font-bold text-slate-800 mb-3">Add / Update Team Member</h3>
      <form id="emp-form" class="grid grid-cols-1 md:grid-cols-3 gap-3">
        <input name="name" required placeholder="Unique Display Name (e.g. Don)" class="border rounded-lg px-3 py-2 text-sm" />
        <input name="email" type="email" required placeholder="Email (Google or Login Email)" class="border rounded-lg px-3 py-2 text-sm" />
        <select name="team" class="border rounded-lg px-3 py-2 text-sm">
          <option value="Operator">Shift Operator</option>
          <option value="Engineer">System Engineer</option>
          <option value="Management">Management / SDM</option>
        </select>
        <select name="role" class="border rounded-lg px-3 py-2 text-sm">
          <option value="staff">Staff (View + Edit Roster + Submit Own OT)</option>
          <option value="approver">Approver (Approve OT + Manage Team)</option>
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
            ${isAdmin ? `<th class="px-4 py-3 text-right">Actions</th>` : ""}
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
              ${isAdmin ? `
              <td class="px-4 py-3 text-right whitespace-nowrap space-x-2">
                <button data-edit-emp="${esc(e.email)}" class="text-xs text-indigo-600 font-semibold hover:underline">Edit</button>
                ${e.email !== state.user.email
                  ? `<button data-del-emp="${esc(e.email)}" class="text-xs text-rose-600 font-semibold hover:underline">Delete</button>`
                  : ""}
              </td>` : ""}
            </tr>
          `).join("")}
        </tbody>
      </table>
    </div>
  `;

  container.querySelectorAll("[data-edit-emp]").forEach(btn => {
    btn.addEventListener("click", () => {
      const emp = state.employees.find(u => u.email === btn.dataset.editEmp);
      const form = document.getElementById("emp-form");
      if (!emp || !form) return;
      form.elements.name.value = emp.name || "";
      form.elements.email.value = emp.email || "";
      form.elements.team.value = emp.team || "Operator";
      form.elements.role.value = emp.role || "staff";
      form.elements.openingBalanceHrs.value = emp.openingBalanceHrs ?? 0;
      form.elements.active.checked = emp.active !== false;
      form.elements.name.focus();
      showToast(`Editing ${emp.email}. Update fields and click Save Employee.`, "info");
    });
  });

  container.querySelectorAll("[data-del-emp]").forEach(btn => {
    btn.addEventListener("click", async () => {
      const email = btn.dataset.delEmp;
      if (!confirm(`Delete employee profile ${email}? (Historical OT records remain intact.)`)) return;
      try {
        await deleteDoc(doc(db, "users", email));
        showToast(`Deleted ${email}`, "info");
        await loadMasterData();
        renderEmployees(container);
      } catch (err) {
        showToast(`Delete failed: ${err.message}`, "error");
      }
    });
  });

  document.getElementById("emp-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const name = fd.get("name").toString().trim();
    const email = fd.get("email").toString().trim().toLowerCase();
    const tempPassword = fd.get("tempPassword").toString();

    const duplicate = state.employees.find(
      u => u.email !== email && (u.name || "").trim().toLowerCase() === name.toLowerCase()
    );
    if (duplicate) {
      return showToast(`Display name "${name}" is already used by ${duplicate.email}. Please use a unique name.`, "error");
    }

    try {
      await setDoc(doc(db, "users", email), {
        name,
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

// --- Shifts ---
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

// --- Settings + Google Calendar Sync Config + Migration + Audit Log ---
function renderSettings(container) {
  const isAdmin = state.user.role === "admin";
  const s = state.settings;
  const g = s.gcal || {};

  container.innerHTML = `
    <div class="grid grid-cols-1 lg:grid-cols-2 gap-6">
      <!-- OT & Office Hour Policy -->
      <div class="bg-white rounded-xl border border-slate-200 p-6">
        <h3 class="font-bold text-slate-800 mb-4">OT & Office Hour Policy</h3>
        <form id="settings-form" class="space-y-4">
          <div class="grid grid-cols-2 gap-4">
            <div>
              <label class="block text-xs font-semibold text-slate-600 mb-1">Office Start (HKT)</label>
              <input name="officeStart" type="time" value="${esc(s.officeStart)}" ${isAdmin ? "" : "disabled"} class="w-full border rounded-lg px-3 py-2 text-sm" />
            </div>
            <div>
              <label class="block text-xs font-semibold text-slate-600 mb-1">Office End (HKT)</label>
              <input name="officeEnd" type="time" value="${esc(s.officeEnd)}" ${isAdmin ? "" : "disabled"} class="w-full border rounded-lg px-3 py-2 text-sm" />
            </div>
            <div>
              <label class="block text-xs font-semibold text-slate-600 mb-1">Full Day OT Claim (hrs)</label>
              <input name="fullDayHours" type="number" step="0.5" value="${s.fullDayHours}" ${isAdmin ? "" : "disabled"} class="w-full border rounded-lg px-3 py-2 text-sm" />
            </div>
            <div>
              <label class="block text-xs font-semibold text-slate-600 mb-1">Half Day OT Claim (hrs)</label>
              <input name="halfDayHours" type="number" step="0.5" value="${s.halfDayHours}" ${isAdmin ? "" : "disabled"} class="w-full border rounded-lg px-3 py-2 text-sm" />
            </div>
            <div class="col-span-2">
              <label class="block text-xs font-semibold text-slate-600 mb-1">High Balance Alert Threshold (hrs)</label>
              <input name="highBalanceAlertHrs" type="number" step="1" value="${s.highBalanceAlertHrs}" ${isAdmin ? "" : "disabled"} class="w-full border rounded-lg px-3 py-2 text-sm" />
            </div>
          </div>
          ${isAdmin ? `<button type="submit" class="px-4 py-2 bg-indigo-600 text-white text-sm font-medium rounded-lg hover:bg-indigo-700">Save Policy</button>` : ""}
        </form>

        <hr class="my-5" />
        <div class="text-xs text-slate-600">
          <div class="font-bold text-slate-800 mb-1">HK Public Holiday Sync Status</div>
          <p>Source: <b>${esc(state.holidayMeta?.source || "-")}</b> · Loaded: <b>${state.holidayMeta?.count || 0}</b> dates · Last Sync: ${esc(state.holidayMeta?.updatedAt || "-")}</p>
        </div>
      </div>

      <!-- Google Calendar Sync Settings -->
      <div class="bg-white rounded-xl border border-slate-200 p-6">
        <div class="flex items-center justify-between mb-3">
          <h3 class="font-bold text-slate-800">Google Calendar Sync</h3>
          <span class="px-2 py-0.5 rounded bg-emerald-50 text-emerald-700 text-[11px] font-semibold">Shared + Personal + .ics</span>
        </div>
        <form id="gcal-form" class="space-y-3 text-sm">
          <div>
            <label class="block text-xs font-semibold text-slate-600 mb-1">Shared Calendar Apps Script Web App URL</label>
            <input name="webhookUrl" type="url" value="${esc(g.webhookUrl || "")}" ${isAdmin ? "" : "disabled"} placeholder="https://script.google.com/macros/s/.../exec" class="w-full border rounded-lg px-3 py-2 text-xs font-mono" />
          </div>
          <div>
            <label class="block text-xs font-semibold text-slate-600 mb-1">Shared Calendar Webhook Secret Token</label>
            <input name="webhookToken" type="password" value="${esc(g.webhookToken || "")}" ${isAdmin ? "" : "disabled"} placeholder="Matches SECRET_TOKEN in Apps Script" class="w-full border rounded-lg px-3 py-2 text-xs font-mono" />
          </div>
          <label class="flex items-center gap-2 text-xs text-slate-700 pt-1">
            <input type="checkbox" name="autoSyncShared" ${g.autoSyncShared ? "checked" : ""} ${isAdmin ? "" : "disabled"} class="rounded" />
            <span>Auto-push changes to Shared Calendar on Roster Save & OT Claim Approval</span>
          </label>
          <hr class="my-2" />
          <div>
            <label class="block text-xs font-semibold text-slate-600 mb-1">Personal Sync: Google OAuth Web Client ID (Optional)</label>
            <input name="oauthClientId" type="text" value="${esc(g.oauthClientId || "")}" ${isAdmin ? "" : "disabled"} placeholder="xxxxxxxx.apps.googleusercontent.com" class="w-full border rounded-lg px-3 py-2 text-xs font-mono" />
          </div>
          ${isAdmin ? `
          <div class="flex flex-wrap gap-2 pt-2">
            <button type="submit" class="px-4 py-2 bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-semibold rounded-lg">Save Calendar Config</button>
            <button type="button" id="btn-test-webhook" class="px-4 py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-semibold rounded-lg">Test Shared Webhook</button>
          </div>` : `<p class="text-xs text-slate-400">Managed by Admin. Use the Calendar page to sync your personal schedule or export .ics.</p>`}
        </form>
      </div>
    </div>

    <div id="settings-extra"></div>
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
    showToast("Policy settings saved!", "success");
  });

  document.getElementById("gcal-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    await setDoc(doc(db, "settings", "global"), {
      gcal: {
        webhookUrl: fd.get("webhookUrl").toString().trim(),
        webhookToken: fd.get("webhookToken").toString().trim(),
        autoSyncShared: fd.get("autoSyncShared") === "on",
        oauthClientId: fd.get("oauthClientId").toString().trim()
      },
      updatedAt: serverTimestamp()
    }, { merge: true });
    await loadMasterData();
    showToast("Google Calendar config saved!", "success");
  });

  document.getElementById("btn-test-webhook")?.addEventListener("click", async () => {
    const form = document.getElementById("gcal-form");
    const cfg = {
      webhookUrl: form.elements.webhookUrl.value.trim(),
      webhookToken: form.elements.webhookToken.value.trim()
    };
    try {
      showToast("Testing Shared Calendar connection...", "info");
      const res = await testSharedWebhook(cfg);
      showToast(`Connected to Shared Calendar: "${res.calendarName}"!`, "success");
    } catch (err) {
      showToast(`Webhook test failed: ${err.message}`, "error");
    }
  });

  renderMigrationAndAuditSection(document.getElementById("settings-extra"), {
    state,
    showToast,
    onMigrationComplete: async () => {
      await Promise.all([loadMasterData(), loadSelectedMonthData(), refreshOtData()]);
      renderPage("reports");
    }
  });
}

// --- PWA Install Prompt Handler ---
let deferredInstallPrompt = null;
window.addEventListener("beforeinstallprompt", (e) => {
  e.preventDefault();
  deferredInstallPrompt = e;
  document.getElementById("btn-install-pwa")?.classList.remove("hidden");
});

document.getElementById("btn-install-pwa")?.addEventListener("click", async () => {
  if (!deferredInstallPrompt) return;
  deferredInstallPrompt.prompt();
  await deferredInstallPrompt.userChoice;
  deferredInstallPrompt = null;
  document.getElementById("btn-install-pwa")?.classList.add("hidden");
});

// --- Auth & Navigation ---
document.getElementById("btn-google-login").addEventListener("click", async () => {
  document.getElementById("login-error").classList.add("hidden");
  try { await loginWithGoogle(); }
  catch (err) {
    const el = document.getElementById("login-error");
    el.textContent = err.message;
    el.classList.remove("hidden");
  }
});

document.getElementById("email-login-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  document.getElementById("login-error").classList.add("hidden");
  try {
    await loginWithEmail(document.getElementById("login-email").value, document.getElementById("login-password").value);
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
    await Promise.all([loadHKHolidays(), loadMasterData(), loadSelectedMonthData(), refreshOtData()]);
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
