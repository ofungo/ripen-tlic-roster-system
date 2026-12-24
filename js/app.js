import {
  collection, doc, getDocs, getDoc, setDoc, deleteDoc,
  query, where, writeBatch, serverTimestamp
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";
import { db } from "./firebase-config.js";
import {
  loginWithGoogle, loginWithEmail, logoutUser,
  watchAuthState, adminCreateAuthAccount
} from "./auth.js";
import {
  esc, getMonthDates, loadMonthRosterAndAvailability, getUnavailableForDate, getCompOffBadgeInfo
} from "./roster.js";
import { renderSchedulePage } from "./schedule.js";
import {
  OP_SHIFT_META, getOperatorPolicy, getOperatorProfiles,
  getOperatorShiftCode, computeOperatorMonthStats
} from "./operators.js";
import {
  loadAllOtRecords, computeBalances, approveOrRejectRecord,
  detectUnloggedMyShifts, submitEarnedOtEntry,
  openLogOtDrawer, openTimeOffDrawer, renderOtPage
} from "./ot.js";
import { renderReportsPage } from "./reports.js";
import { renderMigrationAndAuditSection } from "./migration.js";
import {
  testSharedWebhook, syncSharedCalendarEvents, buildOtClaimEvent
} from "./gcal.js";
import {
  icon, avatarBadge, openDrawer, confirmModal, rejectModal
} from "./icons.js";

function getHKToday() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Hong_Kong" }).format(new Date());
}

function getHKGreeting() {
  const hr = Number(new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Hong_Kong", hour: "2-digit", hour12: false }).format(new Date()));
  if (hr < 12) return "Good morning";
  if (hr < 18) return "Good afternoon";
  return "Good evening";
}

function getHKFormattedClock() {
  return new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Hong_Kong",
    weekday: "short", month: "short", day: "numeric",
    hour: "2-digit", minute: "2-digit", hour12: false
  }).format(new Date());
}

const state = {
  user: null,
  currentPage: "home",
  selectedMonth: getHKToday().slice(0, 7),
  scheduleView: "combined",
  adminTab: "team",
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
    operatorPolicy: null,
    gcal: {
      webhookUrl: "",
      webhookToken: "",
      autoSyncShared: false,
      oauthClientId: ""
    }
  }
};

let toastTimer = null;
function showToast(msg, type = "info") {
  const el = document.getElementById("toast");
  const styles = {
    info: "bg-slate-900 text-white border-slate-700",
    success: "bg-emerald-600 text-white border-emerald-500",
    error: "bg-rose-600 text-white border-rose-500"
  };
  el.className = `fixed bottom-20 md:bottom-6 right-4 sm:right-6 z-[70] px-4 py-3 rounded-xl shadow-xl border text-xs sm:text-sm font-semibold flex items-center gap-2 max-w-md animate-toast ${styles[type] || styles.info}`;
  el.innerHTML = `${icon(type === "success" ? "checkCircle" : type === "error" ? "alert" : "sparkles", "w-4 h-4")}<span>${esc(msg)}</span>`;
  el.classList.remove("hidden");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add("hidden"), 4000);
}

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
      dayType: r.dayType || "FULL",
      hours: r.hours,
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

// --- Navigation Metadata (5 Consolidated Workspaces) ---
const NAV_ITEMS = [
  { id: "home", label: "Home", mobileLabel: "Home", icon: "home", title: "Operations Command Center", subtitle: "Today's shifts, 1-click OT logging & team balance health" },
  { id: "schedule", label: "Schedule & Roster", mobileLabel: "Schedule", icon: "calendar", title: "Schedule & Roster", subtitle: "Calendar, Bulk Roster Grid, Staff Matrix & Calendar Sync" },
  { id: "ot", label: "OT & Time Off", mobileLabel: "OT & Off", icon: "wallet", title: "OT & Time Off", subtitle: "Overtime wallet, comp-off claims, approvals & searchable ledger" },
  { id: "reports", label: "Reports & Analytics", mobileLabel: "Reports", icon: "chart", title: "Reports & Analytics", subtitle: "OT liability trends, shift fairness & Excel/PDF exports" },
  { id: "admin", label: "Team & Admin", mobileLabel: "Admin", icon: "settings", title: "Team & Administration", subtitle: "Directory, shift templates, policies, calendar sync & audit log" }
];

function updateNavigationUI() {
  const pendingCount = state.otRecords.filter(r => r.status === "PENDING").length;
  const isApprover = ["admin", "approver"].includes(state.user?.role);

  // Desktop Sidebar Buttons
  document.querySelectorAll("#desktop-nav [data-nav]").forEach(btn => {
    const item = NAV_ITEMS.find(n => n.id === btn.dataset.nav);
    if (!item) return;
    const active = item.id === state.currentPage;
    const displayLabel = item.id === "admin" && state.user?.role === "staff" ? "Team & Policies" : item.label;
    btn.className = active
      ? "w-full flex items-center gap-3 px-3 py-2.5 rounded-xl bg-indigo-600 text-white font-semibold text-xs sm:text-sm shadow-sm shadow-indigo-950/30 transition-all"
      : "w-full flex items-center gap-3 px-3 py-2.5 rounded-xl text-slate-300 hover:bg-white/10 hover:text-white font-medium text-xs sm:text-sm transition-all";
    btn.innerHTML = `
      ${icon(item.icon, `w-4 h-4 ${active ? "text-white" : "text-slate-400"}`)}
      <span class="flex-1 text-left truncate">${displayLabel}</span>
      ${item.id === "ot" && pendingCount > 0 ? `<span class="px-1.5 py-0.5 rounded-full text-[10px] font-bold bg-rose-500 text-white">${pendingCount}</span>` : ""}
    `;
  });

  // Mobile Bottom Nav Buttons
  document.querySelectorAll("#mobile-nav [data-nav]").forEach(btn => {
    const item = NAV_ITEMS.find(n => n.id === btn.dataset.nav);
    if (!item) return;
    const active = item.id === state.currentPage;
    const label = item.id === "admin" && state.user?.role === "staff" ? "Team" : item.mobileLabel;
    btn.className = `relative flex flex-col items-center justify-center gap-0.5 py-1 rounded-xl text-[10px] font-semibold transition-colors ${active ? "text-indigo-600 bg-indigo-50/80" : "text-slate-500"}`;
    btn.innerHTML = `
      ${icon(item.icon, "w-4 h-4")}
      <span>${label}</span>
      ${item.id === "ot" && pendingCount > 0 ? `<span class="absolute top-0.5 right-3 min-w-[15px] h-[15px] px-1 rounded-full bg-rose-500 text-white text-[9px] font-bold flex items-center justify-center">${pendingCount}</span>` : ""}
    `;
  });

  // Header pending notification bell
  const bell = document.getElementById("btn-header-pending");
  const bellCount = document.getElementById("header-pending-count");
  if (bell && bellCount) {
    if (isApprover && pendingCount > 0) {
      bell.classList.remove("hidden");
      bellCount.textContent = String(pendingCount);
    } else {
      bell.classList.add("hidden");
    }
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
  } catch (_) {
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
      customSpecialDays: raw.customSpecialDays || {},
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
  updateNavigationUI();
}

// Shared context passed to drawers & sub-modules
function buildAppCtx() {
  return {
    state,
    showToast,
    getHKToday,
    tryAutoSyncShared,
    onDataChanged: async (nextMonth) => {
      await loadSelectedMonthData(nextMonth || state.selectedMonth);
      renderPage(state.currentPage);
    },
    onOtChanged: async () => {
      await refreshOtData();
      renderPage(state.currentPage);
    },
    onAvailabilityChanged: async () => {
      await loadSelectedMonthData(state.selectedMonth);
      renderPage(state.currentPage);
    },
    onOpenLogOt: (opts) => openLogOtDrawer(buildAppCtx(), opts),
    onOpenTimeOff: (opts) => openTimeOffDrawer(buildAppCtx(), opts)
  };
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
    { id: "UAT", code: "UAT", name: "TWS UAT Batch", startTime: "16:30", endTime: "22:00", defaultOtHrs: 2.5, weekdays: [1,2,3,4,5], color: "#0284c7" },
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
  // Normalize legacy route names if ever called
  const routeAlias = { dashboard: "home", calendar: "schedule", roster: "schedule", employees: "admin", shifts: "admin", settings: "admin" };
  const target = routeAlias[page] || page;
  state.currentPage = target;

  updateNavigationUI();

  const meta = NAV_ITEMS.find(n => n.id === target) || NAV_ITEMS[0];
  document.getElementById("page-title").textContent = target === "admin" && state.user?.role === "staff" ? "Team & Policies" : meta.title;
  const subEl = document.getElementById("page-subtitle");
  if (subEl) subEl.textContent = meta.subtitle;

  const main = document.getElementById("main-content");
  const ctx = buildAppCtx();

  if (target === "home") return renderHome(main, ctx);
  if (target === "schedule") return renderSchedulePage(main, ctx);
  if (target === "ot") return renderOtPage(main, ctx);
  if (target === "reports") return renderReportsPage(main, ctx);
  if (target === "admin") return renderAdminHub(main, ctx);
}

// =========================================================================
// WORKSPACE 1: Home (Executive Hero Banner + 1-Click Shift OT + Today + Approvals)
// =========================================================================
function findMyNextShift(todayStr) {
  const myName = state.user?.name;
  const upcoming = Object.entries(state.rosterMap || {})
    .filter(([d]) => d >= todayStr)
    .sort(([a], [b]) => a.localeCompare(b));
  for (const [dateStr, row] of upcoming) {
    const roles = [];
    if (row.uatPrimary === myName) roles.push("UAT Primary");
    if (row.uatBackup === myName) roles.push("UAT Backup");
    if (row.prdPrimary === myName) roles.push("PROD Primary");
    if (row.prdBackup === myName) roles.push("PROD Backup");
    if (roles.length) return { dateStr, roles };
  }
  return null;
}

function renderHome(container, ctx) {
  const today = getHKToday();
  const isApprover = ["admin", "approver"].includes(state.user.role);
  const fullDayHrs = Number(state.settings.fullDayHours || 9.0);
  const alertHrs = Number(state.settings.highBalanceAlertHrs || 45);

  const todayRoster = state.rosterMap[today] || {};
  const todayPh = state.holidays[today];
  const todaySpecial = state.settings.customSpecialDays?.[today];
  const todayOff = getUnavailableForDate(today, state.availabilityList);

  const balances = computeBalances(state.employees, state.otRecords, fullDayHrs);
  const myBal = balances.get(state.user.email) || { balance: 0, equivDays: 0, earnedPending: 0, claimedPending: 0, availableToClaim: 0 };
  const pendingList = state.otRecords.filter(r => r.status === "PENDING");
  const unloggedShifts = detectUnloggedMyShifts(state, today);
  const nextShift = findMyNextShift(today);

  const teamBalances = [...balances.values()]
    .filter(b => b.active || b.balance !== 0)
    .sort((a, b) => b.balance - a.balance);

  const upcomingHolidays = Object.values(state.holidays).filter(h => h.date >= today).slice(0, 5);

  const myBalPct = Math.min(100, Math.max(0, Math.round((myBal.balance / Math.max(alertHrs * 1.4, 60)) * 100)));

  // Today's active Shift Operators + Monthly Weekly OT check (>54h)
  const operators = getOperatorProfiles(state);
  const opPolicy = getOperatorPolicy(state.settings);
  const todayOpCodes = operators
    .map(op => ({ name: op.name, code: getOperatorShiftCode(todayRoster, op.name, today) }))
    .filter(x => x.code && x.code !== "OFF");
  const opMonthStats = computeOperatorMonthStats(getMonthDates(state.selectedMonth), state.rosterMap, operators, opPolicy, state.holidays);
  const opOtAlerts = opMonthStats.opStats.filter(o => !o.isSubstitute && o.totalWeeklyOt > 0);

  const todayUatOp = todayOpCodes.find(x => x.code === "D1");
  const todayPrdOp = todayOpCodes.find(x => ["D2", "S4", "S3", "S5"].includes(x.code));

  container.innerHTML = `
    <!-- Executive Hero Operations Banner -->
    <section class="hero-banner rounded-3xl p-6 sm:p-7 text-white mb-6">
      <div class="relative z-10 flex flex-col lg:flex-row lg:items-center justify-between gap-6">
        <div class="space-y-2.5 max-w-2xl">
          <div class="flex flex-wrap items-center gap-2 text-xs">
            <span class="px-2.5 py-1 rounded-full bg-white/10 border border-white/15 font-mono text-indigo-100">${today} · HKT</span>
            ${todayPh ? `<span class="px-2.5 py-1 rounded-full bg-rose-500/25 border border-rose-300/30 text-rose-100 font-semibold">HK Public Holiday: ${esc(todayPh.nameEn)}</span>` : ""}
            ${todaySpecial ? `<span class="px-2.5 py-1 rounded-full bg-amber-500/25 border border-amber-300/30 text-amber-100 font-semibold">★ ${esc(todaySpecial.nameEn)}</span>` : ""}
            ${opOtAlerts.length ? `<span class="px-2.5 py-1 rounded-full bg-amber-500/25 border border-amber-300/30 text-amber-100 font-semibold font-mono">${opOtAlerts.map(o => `${esc(o.name)} OT +${o.totalWeeklyOt}h`).join(" · ")}</span>` : ""}
          </div>
          <h2 class="text-2xl sm:text-3xl font-extrabold tracking-tight text-white">
            ${getHKGreeting()}, ${esc(state.user.name)}.
          </h2>
          <p class="text-xs sm:text-sm text-slate-300 leading-relaxed">
            ${nextShift
              ? `Your next rostered duty is <b class="text-white font-mono">${nextShift.dateStr}</b> (<b class="text-indigo-200">${esc(nextShift.roles.join(" + "))}</b>).`
              : `You have no upcoming UAT/PROD shifts assigned in ${state.selectedMonth}.`}
            ${unloggedShifts.length > 0 ? ` You have <b class="text-amber-300">${unloggedShifts.length} recent shift${unloggedShifts.length > 1 ? "s" : ""}</b> ready for 1-click OT logging.` : ""}
          </p>
        </div>

        <div class="flex flex-wrap items-center gap-2.5 shrink-0">
          <button id="hero-log-ot" class="hero-cta-primary inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-white text-slate-900 hover:bg-indigo-50 text-xs sm:text-sm font-bold shadow-lg transition-all">
            ${icon("plus", "w-4 h-4 text-indigo-600")}<span>Log Earned OT</span>
          </button>
          <button id="hero-time-off" class="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-white/10 hover:bg-white/20 border border-white/20 text-white text-xs sm:text-sm font-semibold backdrop-blur-sm transition-all">
            ${icon("palmTree", "w-4 h-4 text-emerald-300")}<span>Request Time Off</span>
          </button>
          <button id="hero-open-schedule" class="inline-flex items-center gap-1.5 px-3.5 py-2.5 rounded-xl bg-white/5 hover:bg-white/15 border border-white/10 text-indigo-100 text-xs font-semibold transition-all">
            ${icon("calendar", "w-4 h-4")}<span>Open Schedule</span>
          </button>
        </div>
      </div>
    </section>

    <!-- Smart 1-Click Roster-to-OT Card (Only shown when unlogged shifts exist) -->
    ${unloggedShifts.length > 0 ? `
      <section class="app-card banner-accent-surface p-5 mb-6">
        <div class="flex flex-wrap items-center justify-between gap-2 mb-3.5">
          <div class="flex items-center gap-2.5">
            <span class="w-8 h-8 rounded-xl bg-gradient-to-br from-indigo-600 to-sky-500 text-white flex items-center justify-center shadow-sm">${icon("bolt", "w-4 h-4")}</span>
            <div>
              <h3 class="font-extrabold text-slate-900 text-sm">Quick-Log Your Recent Rostered Shifts</h3>
              <p class="text-xs text-slate-600">Detected ${unloggedShifts.length} completed shift${unloggedShifts.length > 1 ? "s" : ""} this month with no OT logged yet</p>
            </div>
          </div>
          ${unloggedShifts.length > 1 ? `<button id="home-batch-log-drawer" class="text-xs font-bold text-indigo-600 hover:text-indigo-800">Batch Log All →</button>` : ""}
        </div>
        <div class="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-2.5">
          ${unloggedShifts.slice(0, 6).map((s, i) => `
            <div class="bg-white rounded-xl border border-slate-200/90 p-3 flex items-center justify-between gap-3 shadow-xs">
              <div class="min-w-0">
                <div class="flex items-center gap-1.5">
                  <span class="font-mono font-bold text-xs text-slate-900">${esc(s.date)}</span>
                  <span class="px-1.5 py-0.5 rounded bg-indigo-50 text-indigo-700 font-mono font-bold text-[10px]">${esc(s.shiftCode)}</span>
                </div>
                <div class="text-[11px] text-slate-500 truncate mt-0.5">${esc(s.startTime)}–${esc(s.endTime)} · ${esc(s.shiftName)}</div>
              </div>
              <div class="flex items-center gap-1.5 shrink-0">
                <button data-quick-log-idx="${i}" class="px-2.5 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-bold font-mono transition-colors">+${s.hours}h</button>
                <button data-edit-log-idx="${i}" class="p-1.5 rounded-lg border border-slate-200 hover:bg-slate-50 text-slate-500" title="Edit details before logging">${icon("edit", "w-3.5 h-3.5")}</button>
              </div>
            </div>
          `).join("")}
        </div>
      </section>
    ` : ""}

    <!-- Today's Operational Snapshot (4 KPI Cards) -->
    <section class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 mb-6">
      <div class="app-card app-card-interactive kpi-accent-indigo p-5">
        <div class="flex items-center justify-between text-[11px] font-bold uppercase tracking-wider text-indigo-600">
          <span>My OT Balance</span>
          <span class="w-7 h-7 rounded-lg bg-indigo-50 text-indigo-600 flex items-center justify-center">${icon("wallet", "w-4 h-4")}</span>
        </div>
        <div class="mt-2 flex items-baseline gap-2">
          <span class="text-2xl font-extrabold font-mono text-slate-900">${myBal.balance}h</span>
          <span class="text-xs font-semibold text-slate-500">(${myBal.equivDays} days)</span>
        </div>
        <div class="w-full bg-slate-200/80 rounded-full h-1.5 mt-2.5 overflow-hidden">
          <div class="${myBal.balance >= alertHrs ? "bg-amber-500" : "bg-indigo-600"} h-1.5 rounded-full" style="width:${myBalPct}%"></div>
        </div>
        <div class="text-[11px] text-slate-500 mt-2 flex items-center justify-between">
          <span>Pending: +${myBal.earnedPending}h / -${myBal.claimedPending}h</span>
          <button id="dash-open-wallet" class="text-indigo-600 font-semibold hover:underline">Ledger →</button>
        </div>
      </div>

      <div class="app-card app-card-interactive kpi-accent-sky p-5">
        <div class="flex items-center justify-between text-[11px] font-bold uppercase tracking-wider text-sky-700">
          <span>Today's UAT (16:30)</span>
          ${todayUatOp ? `<span class="px-1.5 py-0.5 rounded bg-sky-600 text-white font-mono text-[10px] font-bold">${esc(todayUatOp.code)} · 1500–2300</span>` : `<span class="w-7 h-7 rounded-lg bg-sky-50 text-sky-600 flex items-center justify-center">${icon("sun", "w-4 h-4")}</span>`}
        </div>
        <div class="mt-2.5 flex items-center gap-2.5">
          ${todayRoster.uatPrimary ? avatarBadge(todayRoster.uatPrimary, "md") : `<span class="w-9 h-9 rounded-full bg-slate-100 text-slate-400 flex items-center justify-center text-xs font-bold">—</span>`}
          <div class="min-w-0">
            <div class="text-base font-extrabold text-slate-900 truncate">${esc(todayRoster.uatPrimary || (todayPh ? "Public Holiday" : "Unassigned"))}</div>
            <div class="text-xs text-slate-500 truncate">Engineer Backup: <b class="text-slate-700">${esc(todayRoster.uatBackup || "—")}</b></div>
          </div>
        </div>
      </div>

      <div class="app-card app-card-interactive kpi-accent-violet p-5">
        <div class="flex items-center justify-between text-[11px] font-bold uppercase tracking-wider text-indigo-700">
          <span>Today's PROD (20:00)</span>
          ${todayPrdOp ? `<span class="px-1.5 py-0.5 rounded ${OP_SHIFT_META[todayPrdOp.code]?.badgeCls || "bg-indigo-600 text-white"} font-mono text-[10px] font-bold">${esc(todayPrdOp.code)} · ${esc(OP_SHIFT_META[todayPrdOp.code]?.window || "")}</span>` : `<span class="w-7 h-7 rounded-lg bg-indigo-50 text-indigo-600 flex items-center justify-center">${icon("moon", "w-4 h-4")}</span>`}
        </div>
        <div class="mt-2.5 flex items-center gap-2.5">
          ${todayRoster.prdPrimary ? avatarBadge(todayRoster.prdPrimary, "md") : `<span class="w-9 h-9 rounded-full bg-slate-100 text-slate-400 flex items-center justify-center text-xs font-bold">—</span>`}
          <div class="min-w-0">
            <div class="text-base font-extrabold text-slate-900 truncate">${esc(todayRoster.prdPrimary || (todayPh ? "Public Holiday" : "Unassigned"))}</div>
            <div class="text-xs text-slate-500 truncate">Engineer Backup: <b class="text-slate-700">${esc(todayRoster.prdBackup || "—")}</b></div>
          </div>
        </div>
      </div>

      <div class="app-card app-card-interactive kpi-accent-amber p-5">
        <div class="flex items-center justify-between text-[11px] font-bold uppercase tracking-wider text-amber-700">
          <span>Office &amp; Off Today</span>
          <span class="w-7 h-7 rounded-lg bg-amber-50 text-amber-600 flex items-center justify-center">${icon("briefcase", "w-4 h-4")}</span>
        </div>
        <div class="text-sm font-extrabold text-slate-900 mt-2 truncate">
          ${todayOff.length ? todayOff.map(o => `${esc(o.userName)} (${esc(getCompOffBadgeInfo(o).shortCode)})`).join(", ") : "Full Team Available"}
        </div>
        <div class="text-xs ${todayPh ? "text-rose-600 font-semibold" : "text-slate-500"} mt-1 truncate">
          ${todayPh ? `HK PH · ${esc(todayPh.nameEn)}` : (todayRoster.officeDuty ? `Office: ${esc(todayRoster.officeDuty)}` : "Normal office day (09:00–18:00)")}
        </div>
      </div>
    </section>

    <!-- Approver Action Queue -->
    ${isApprover && pendingList.length > 0 ? `
      <section class="app-card p-5 mb-6 border-amber-300/80 bg-amber-50/40">
        <div class="flex flex-wrap items-center justify-between gap-2 mb-3.5">
          <div class="flex items-center gap-2">
            <span class="w-7 h-7 rounded-lg bg-amber-100 text-amber-700 flex items-center justify-center">${icon("bell", "w-4 h-4")}</span>
            <h3 class="font-bold text-slate-900 text-sm">Pending OT Approvals</h3>
            <span class="px-2 py-0.5 rounded-full bg-amber-200/80 text-amber-900 text-xs font-bold">${pendingList.length}</span>
          </div>
          <div class="flex items-center gap-2.5">
            ${pendingList.length > 1 ? `<button id="dash-approve-all" class="px-3 py-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold shadow-xs transition-colors">Approve All (${pendingList.length})</button>` : ""}
            <button id="dash-open-ledger" class="text-xs font-bold text-amber-900 hover:underline">Open Full Ledger →</button>
          </div>
        </div>
        <div class="space-y-2">
          ${pendingList.slice(0, 6).map(r => `
            <div class="bg-white rounded-xl border border-amber-200/80 px-4 py-3 flex flex-wrap items-center justify-between gap-3 text-xs">
              <div class="flex items-center gap-2.5 min-w-0">
                ${avatarBadge(r.userName, "sm")}
                <div class="min-w-0">
                  <div class="flex flex-wrap items-center gap-1.5">
                    <span class="font-bold text-slate-900">${esc(r.userName)}</span>
                    <span class="font-mono font-extrabold ${r.type === "EARN" ? "text-emerald-700" : "text-rose-600"}">${r.type === "EARN" ? `+${r.hours}h` : `-${r.hours}h`}</span>
                    <span class="font-mono text-slate-500">${esc(r.date)}</span>
                  </div>
                  <div class="text-slate-600 truncate">${esc(r.category || r.dayType)}${r.reason ? ` — ${esc(r.reason)}` : ""}</div>
                </div>
              </div>
              <div class="flex items-center gap-1.5 shrink-0">
                <button data-dash-approve="${r.id}" class="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white font-semibold transition-colors">Approve</button>
                <button data-dash-reject="${r.id}" class="px-3 py-1.5 rounded-lg bg-rose-50 hover:bg-rose-100 border border-rose-200 text-rose-700 font-semibold transition-colors">Reject</button>
              </div>
            </div>
          `).join("")}
        </div>
      </section>
    ` : ""}

    <!-- Bottom Grid: Team OT Balance Health + Upcoming HK Public Holidays -->
    <section class="grid grid-cols-1 lg:grid-cols-12 gap-6">
      <div class="app-card p-5 lg:col-span-7">
        <div class="flex items-center justify-between mb-4">
          <div>
            <h3 class="font-bold text-slate-900 text-sm">Team OT Balance Health</h3>
            <p class="text-[11px] text-slate-400">Live approved hours across active staff</p>
          </div>
          <span class="px-2.5 py-1 rounded-full bg-slate-100 text-slate-600 text-[11px] font-semibold">Alert ≥ ${alertHrs}h</span>
        </div>
        <div class="space-y-3.5">
          ${teamBalances.map(b => {
            const pct = Math.min(100, Math.max(0, Math.round((b.balance / Math.max(alertHrs * 1.6, 72)) * 100)));
            const barColor = b.balance >= alertHrs * 1.6 ? "bg-rose-500" : b.balance >= alertHrs ? "bg-amber-500" : "bg-indigo-500";
            return `
              <div>
                <div class="flex items-center justify-between text-xs mb-1.5">
                  <div class="flex items-center gap-2 min-w-0">
                    ${avatarBadge(b.name, "xs")}
                    <span class="font-semibold text-slate-800 truncate">${esc(b.name)}</span>
                    <span class="text-[11px] text-slate-400">${esc(b.team || "Staff")}</span>
                  </div>
                  <span class="font-mono font-bold ${b.balance >= alertHrs ? "text-rose-600" : "text-slate-700"}">${b.balance}h <span class="text-slate-400 font-normal">(${b.equivDays}d)</span></span>
                </div>
                <div class="w-full bg-slate-100 rounded-full h-2 overflow-hidden">
                  <div class="${barColor} h-2 rounded-full transition-all" style="width:${pct}%"></div>
                </div>
              </div>`;
          }).join("") || `<p class="text-xs text-slate-400">No active staff found.</p>`}
        </div>
      </div>

      <div class="app-card p-5 lg:col-span-5">
        <div class="flex items-center justify-between mb-4">
          <div>
            <h3 class="font-bold text-slate-900 text-sm">Upcoming HK Public Holidays</h3>
            <p class="text-[11px] text-slate-400">Synced automatically from HK Gov calendar</p>
          </div>
          ${state.user.role === "admin" && state.shifts.length === 0
            ? `<button id="btn-quick-seed" class="px-3 py-1.5 bg-indigo-600 text-white text-xs font-semibold rounded-xl">Initialize Defaults</button>`
            : `<button id="dash-go-cal" class="text-xs text-indigo-600 font-bold hover:underline">Schedule →</button>`}
        </div>
        <div class="divide-y divide-slate-100">
          ${upcomingHolidays.map(h => `
            <div class="py-2.5 flex items-center justify-between gap-3 text-xs">
              <span class="px-2 py-1 rounded-lg bg-rose-50 text-rose-700 font-mono font-bold whitespace-nowrap">${h.date}</span>
              <span class="text-slate-700 font-medium text-right">${esc(h.nameEn)} ${h.nameTc ? `<span class="text-slate-400">(${esc(h.nameTc)})</span>` : ""}</span>
            </div>
          `).join("") || `<p class="text-xs text-amber-600">No upcoming HK holidays loaded yet.</p>`}
        </div>
      </div>
    </section>
  `;

  // Wire Hero & Quick Actions
  document.getElementById("hero-log-ot")?.addEventListener("click", () => openLogOtDrawer(ctx));
  document.getElementById("hero-time-off")?.addEventListener("click", () => openTimeOffDrawer(ctx));
  document.getElementById("hero-open-schedule")?.addEventListener("click", () => renderPage("schedule"));
  document.getElementById("home-batch-log-drawer")?.addEventListener("click", () => openLogOtDrawer(ctx, { mode: "roster" }));
  document.getElementById("dash-open-wallet")?.addEventListener("click", () => { state.otUi = { ...(state.otUi || {}), viewScope: "mine" }; renderPage("ot"); });
  document.getElementById("dash-open-ledger")?.addEventListener("click", () => { state.otUi = { ...(state.otUi || {}), viewScope: "pending" }; renderPage("ot"); });
  document.getElementById("dash-go-cal")?.addEventListener("click", () => renderPage("schedule"));
  document.getElementById("btn-quick-seed")?.addEventListener("click", seedDefaults);

  // 1-Click Log OT from Recent Shifts
  container.querySelectorAll("[data-quick-log-idx]").forEach(btn => {
    btn.addEventListener("click", async () => {
      const item = unloggedShifts[Number(btn.dataset.quickLogIdx)];
      if (!item) return;
      btn.disabled = true;
      btn.textContent = "...";
      try {
        const res = await submitEarnedOtEntry({
          userEmail: state.user.email,
          userName: state.user.name,
          date: item.date,
          category: "TWS Batch",
          startTime: item.startTime,
          endTime: item.endTime,
          hours: item.hours,
          reason: item.reason,
          autoApprove: isApprover
        }, ctx);
        showToast(`Logged +${item.hours}h for ${item.date} (${res.status})!`, "success");
        await refreshOtData();
        renderHome(container, ctx);
      } catch (err) {
        showToast(`Failed: ${err.message}`, "error");
        btn.disabled = false;
        btn.textContent = `+${item.hours}h`;
      }
    });
  });

  container.querySelectorAll("[data-edit-log-idx]").forEach(btn => {
    btn.addEventListener("click", () => {
      const item = unloggedShifts[Number(btn.dataset.editLogIdx)];
      if (!item) return;
      openLogOtDrawer(ctx, {
        mode: "manual",
        prefillDate: item.date,
        preset: { startTime: item.startTime, endTime: item.endTime, hours: item.hours, reason: item.reason }
      });
    });
  });

  // Approver Queue Actions
  document.getElementById("dash-approve-all")?.addEventListener("click", async () => {
    const ok = await confirmModal({
      title: `Approve All ${pendingList.length} Pending Requests?`,
      message: "All pending OT earn and comp-off requests will be approved immediately and synced to the Audit Log.",
      confirmText: `Approve All (${pendingList.length})`,
      tone: "emerald"
    });
    if (!ok) return;
    try {
      const gcalEvents = [];
      for (const rec of pendingList) {
        await approveOrRejectRecord(rec, "APPROVED", state.user);
        if (rec.type === "CLAIM") gcalEvents.push(buildOtClaimEvent({ ...rec, status: "APPROVED" }));
      }
      if (gcalEvents.length) await tryAutoSyncShared(gcalEvents);
      showToast(`Approved all ${pendingList.length} pending requests!`, "success");
      await refreshOtData();
      renderHome(container, ctx);
    } catch (err) {
      showToast(`Batch approve failed: ${err.message}`, "error");
    }
  });

  container.querySelectorAll("[data-dash-approve]").forEach(btn => {
    btn.addEventListener("click", async () => {
      const rec = state.otRecords.find(r => r.id === btn.dataset.dashApprove);
      if (!rec) return;
      await approveOrRejectRecord(rec, "APPROVED", state.user);
      if (rec.type === "CLAIM") await tryAutoSyncShared([buildOtClaimEvent({ ...rec, status: "APPROVED" })]);
      showToast(`Approved ${rec.userName}'s ${rec.hours}h ${rec.type}!`, "success");
      await refreshOtData();
      renderHome(container, ctx);
    });
  });

  container.querySelectorAll("[data-dash-reject]").forEach(btn => {
    btn.addEventListener("click", async () => {
      const rec = state.otRecords.find(r => r.id === btn.dataset.dashReject);
      if (!rec) return;
      const reason = await rejectModal({
        title: `Reject ${rec.userName}'s Request`,
        subtitle: `${rec.type === "EARN" ? `+${rec.hours}h` : `-${rec.hours}h`} on ${rec.date}`
      });
      if (reason === null) return;
      await approveOrRejectRecord(rec, "REJECTED", state.user, reason);
      if (rec.type === "CLAIM") await tryAutoSyncShared([buildOtClaimEvent(rec, true)]);
      showToast(`Rejected ${rec.userName}'s entry.`, "info");
      await refreshOtData();
      renderHome(container, ctx);
    });
  });
}

// =========================================================================
// WORKSPACE 5: Consolidated Team & Admin Hub (Team | Shifts | Policies & GCal | Audit & Migration)
// =========================================================================
function renderAdminHub(container, ctx) {
  const isAdmin = state.user.role === "admin";
  const isApprover = ["admin", "approver"].includes(state.user.role);

  const tabs = [
    { id: "team", label: "Team Directory", icon: "users" },
    { id: "shifts", label: "Shift Templates", icon: "clock" },
    { id: "policies", label: "Policies & Sync", icon: "settings" }
  ];
  if (isApprover) {
    tabs.push({ id: "audit", label: isAdmin ? "Audit & Migration" : "Audit Log", icon: "shield" });
  }
  if (!tabs.some(t => t.id === state.adminTab)) state.adminTab = "team";

  container.innerHTML = `
    <div class="mb-5 flex flex-wrap items-center justify-between gap-3">
      <div class="segmented-control overflow-x-auto max-w-full">
        ${tabs.map(t => `
          <button type="button" data-admin-tab="${t.id}" class="segmented-btn ${state.adminTab === t.id ? "is-active" : ""}">
            ${icon(t.icon, "w-3.5 h-3.5")}<span>${t.label}</span>
          </button>
        `).join("")}
      </div>
      <div id="admin-tab-actions"></div>
    </div>
    <div id="admin-tab-body"></div>
  `;

  container.querySelectorAll("[data-admin-tab]").forEach(btn => {
    btn.addEventListener("click", () => {
      state.adminTab = btn.dataset.adminTab;
      renderAdminHub(container, ctx);
    });
  });

  const body = document.getElementById("admin-tab-body");
  const actionsEl = document.getElementById("admin-tab-actions");

  if (state.adminTab === "team") renderAdminTeamTab(body, actionsEl, container, ctx);
  else if (state.adminTab === "shifts") renderAdminShiftsTab(body, actionsEl, container, ctx);
  else if (state.adminTab === "policies") renderAdminPoliciesTab(body, actionsEl, container, ctx);
  else if (state.adminTab === "audit") {
    renderMigrationAndAuditSection(body, {
      state,
      showToast,
      onMigrationComplete: async () => {
        await Promise.all([loadMasterData(), loadSelectedMonthData(), refreshOtData()]);
        renderPage("reports");
      }
    });
  }
}

// --- Admin Tab 1: Team Members (Supports Email-less Profiles + Seamless Email Linking) ---
function isPendingEmail(email) {
  return String(email || "").toLowerCase().endsWith("@unassigned.local");
}

function makePendingEmail(name) {
  const slug = String(name || "staff").toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "") || "staff";
  return `pending_${slug}@unassigned.local`;
}

async function migrateUserEmailReferences(oldEmail, newEmail, displayName) {
  const [otSnap, availSnap] = await Promise.all([
    getDocs(query(collection(db, "ot_records"), where("userEmail", "==", oldEmail))),
    getDocs(query(collection(db, "availability"), where("userEmail", "==", oldEmail)))
  ]);
  const updates = [];
  otSnap.forEach(d => updates.push({ ref: d.ref, data: { userEmail: newEmail, userName: displayName } }));
  availSnap.forEach(d => updates.push({ ref: d.ref, data: { userEmail: newEmail, userName: displayName } }));

  const CHUNK = 400;
  for (let i = 0; i < updates.length; i += CHUNK) {
    const batch = writeBatch(db);
    for (const u of updates.slice(i, i + CHUNK)) {
      batch.set(u.ref, u.data, { merge: true });
    }
    await batch.commit();
  }
  return updates.length;
}

function openEmployeeDrawer(emp, rootContainer, ctx) {
  const isEdit = Boolean(emp);
  const wasPending = isEdit && (emp.emailPending || isPendingEmail(emp.email));
  const emailEditable = !isEdit || wasPending;

  const bodyHtml = `
    <form id="drawer-emp-form" class="space-y-4 text-xs">
      ${wasPending ? `
        <div class="p-3 rounded-xl bg-amber-50 border border-amber-200 text-amber-900 text-xs">
          <b>No email linked yet.</b> Enter this member's real Google / login email below — all existing OT records &amp; leave notices will automatically transfer to the linked email.
        </div>` : ""}
      <div>
        <label class="block font-semibold text-slate-600 mb-1">Unique Display Name *</label>
        <input name="name" required value="${esc(emp?.name || "")}" placeholder="e.g. Don" class="app-input text-xs py-2" />
      </div>
      <div>
        <label class="block font-semibold text-slate-600 mb-1">Email Address ${wasPending ? "(Supplement Real Email)" : "(Optional — can add later)"}</label>
        <input name="email" type="email" value="${esc(wasPending ? "" : (emp?.email || ""))}" ${!emailEditable ? "readonly" : ""} placeholder="Leave blank to add later, or enter name@company.com" class="app-input text-xs py-2 ${!emailEditable ? "bg-slate-50 text-slate-500" : ""}" />
      </div>
      <div class="grid grid-cols-2 gap-3">
        <div>
          <label class="block font-semibold text-slate-600 mb-1">Team</label>
          <select name="team" class="app-input text-xs py-2">
            <option value="Operator" ${(emp?.team || "Operator") === "Operator" ? "selected" : ""}>Shift Operator</option>
            <option value="Engineer" ${emp?.team === "Engineer" ? "selected" : ""}>System Engineer</option>
            <option value="Management" ${emp?.team === "Management" ? "selected" : ""}>Management / SDM</option>
          </select>
        </div>
        <div>
          <label class="block font-semibold text-slate-600 mb-1">Role</label>
          <select name="role" class="app-input text-xs py-2">
            <option value="staff" ${(emp?.role || "staff") === "staff" ? "selected" : ""}>Staff</option>
            <option value="approver" ${emp?.role === "approver" ? "selected" : ""}>Approver</option>
            <option value="admin" ${emp?.role === "admin" ? "selected" : ""}>Admin</option>
          </select>
        </div>
      </div>
      <div class="grid grid-cols-2 gap-3">
        <div>
          <label class="block font-semibold text-slate-600 mb-1">Opening OT Balance (hrs)</label>
          <input name="openingBalanceHrs" type="number" step="0.5" value="${emp?.openingBalanceHrs ?? 0}" class="app-input text-xs py-2 font-mono" />
        </div>
        <div>
          <label class="block font-semibold text-slate-600 mb-1">Temp Password (Optional)</label>
          <input name="tempPassword" type="password" minlength="6" placeholder="Requires real email" class="app-input text-xs py-2" />
        </div>
      </div>
      <label class="inline-flex items-center gap-2 text-xs font-semibold text-slate-700 cursor-pointer pt-1">
        <input type="checkbox" name="active" ${emp?.active !== false ? "checked" : ""} class="rounded text-indigo-600" /> Active profile (appears in roster &amp; reports)
      </label>
      <button type="submit" id="btn-save-emp" class="w-full py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white font-bold text-xs shadow-sm">
        ${wasPending ? "Save &amp; Link Email" : isEdit ? "Update Team Member" : "Add Team Member"}
      </button>
    </form>
  `;

  openDrawer({
    title: isEdit ? `Edit ${emp.name}` : "Add Team Member",
    subtitle: "Email is optional — you can create roster profiles first and link emails anytime",
    bodyHtml,
    maxWidth: "max-w-md",
    onMount: ({ close }) => {
      document.getElementById("drawer-emp-form")?.addEventListener("submit", async (e) => {
        e.preventDefault();
        const fd = new FormData(e.target);
        const name = fd.get("name").toString().trim();
        const rawEmail = fd.get("email").toString().trim().toLowerCase();
        const tempPassword = fd.get("tempPassword").toString();

        const oldEmail = emp?.email || "";
        const targetEmail = rawEmail || (isEdit ? oldEmail : makePendingEmail(name));
        const emailPending = isPendingEmail(targetEmail);

        const duplicate = state.employees.find(
          u => u.email !== oldEmail && u.email !== targetEmail && (u.name || "").trim().toLowerCase() === name.toLowerCase()
        );
        if (duplicate) {
          return showToast(`Display name "${name}" is already used. Please use a unique name.`, "error");
        }

        const btn = document.getElementById("btn-save-emp");
        if (btn) { btn.disabled = true; btn.textContent = "Saving..."; }

        try {
          await setDoc(doc(db, "users", targetEmail), {
            name,
            email: targetEmail,
            emailPending,
            team: fd.get("team"),
            role: fd.get("role"),
            openingBalanceHrs: parseFloat(fd.get("openingBalanceHrs") || "0"),
            active: fd.get("active") === "on",
            updatedAt: serverTimestamp()
          }, { merge: true });

          // If linking a real email to an existing pending-email profile, migrate all references & remove placeholder doc
          let migratedCount = 0;
          if (isEdit && oldEmail && oldEmail !== targetEmail) {
            migratedCount = await migrateUserEmailReferences(oldEmail, targetEmail, name);
            await deleteDoc(doc(db, "users", oldEmail));
          }

          if (tempPassword && !emailPending) {
            try {
              await adminCreateAuthAccount(targetEmail, tempPassword);
              showToast(`Saved ${name} + created Email/Password login!`, "success");
            } catch (authErr) {
              showToast(`Saved profile, but Auth note: ${authErr.code}`, "info");
            }
          } else if (migratedCount > 0) {
            showToast(`Linked ${targetEmail} for ${name} & transferred ${migratedCount} historical record(s)!`, "success");
          } else {
            showToast(emailPending ? `Saved ${name} (no email yet — link anytime).` : `Saved employee ${name}!`, "success");
          }

          close();
          await Promise.all([loadMasterData(), loadSelectedMonthData(), refreshOtData()]);
          renderAdminHub(rootContainer, ctx);
        } catch (err) {
          showToast(`Error: ${err.message}`, "error");
          if (btn) { btn.disabled = false; btn.textContent = "Save"; }
        }
      });
    }
  });
}

function renderAdminTeamTab(body, actionsEl, rootContainer, ctx) {
  const isAdmin = state.user.role === "admin";
  const fullDayHrs = Number(state.settings.fullDayHours || 9.0);
  const balances = computeBalances(state.employees, state.otRecords, fullDayHrs);

  actionsEl.innerHTML = isAdmin
    ? `<button id="btn-add-emp" class="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-semibold shadow-sm">${icon("plus", "w-3.5 h-3.5")}<span>Add Member</span></button>`
    : "";

  body.innerHTML = `
    <div class="app-card overflow-hidden">
      <div class="px-4 py-3 border-b border-slate-100 flex flex-wrap items-center justify-between gap-2">
        <div class="relative flex-1 max-w-xs">
          <span class="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400">${icon("search", "w-3.5 h-3.5")}</span>
          <input id="emp-search" type="text" placeholder="Search team members..." class="w-full border border-slate-200 rounded-xl pl-8 pr-3 py-1.5 text-xs focus:outline-none focus:border-indigo-500" />
        </div>
        <span class="text-xs text-slate-400 font-mono">${state.employees.length} member(s)</span>
      </div>
      <div class="overflow-x-auto">
        <table class="w-full text-xs text-left min-w-[720px]">
          <thead class="bg-slate-50/90 text-slate-500 border-b border-slate-200">
            <tr>
              <th class="px-4 py-3 font-bold">Member</th>
              <th class="px-4 py-3 font-bold">Team</th>
              <th class="px-4 py-3 font-bold">Role</th>
              <th class="px-4 py-3 text-right font-bold">Live OT Balance</th>
              <th class="px-4 py-3 font-bold">Status</th>
              ${isAdmin ? `<th class="px-4 py-3 text-right font-bold">Actions</th>` : ""}
            </tr>
          </thead>
          <tbody id="emp-tbody" class="divide-y divide-slate-100"></tbody>
        </table>
      </div>
    </div>
  `;

  function drawRows(q = "") {
    const queryTxt = q.trim().toLowerCase();
    const list = queryTxt
      ? state.employees.filter(e => `${e.name} ${e.email} ${e.team} ${e.role}`.toLowerCase().includes(queryTxt))
      : state.employees;

    document.getElementById("emp-tbody").innerHTML = list.map(e => {
      const bal = balances.get(e.email)?.balance ?? 0;
      const pending = e.emailPending || isPendingEmail(e.email);
      const roleColor = e.role === "admin" ? "bg-indigo-50 text-indigo-700" : e.role === "approver" ? "bg-amber-50 text-amber-800" : "bg-slate-100 text-slate-600";
      return `
        <tr class="hover:bg-slate-50/80 transition-colors">
          <td class="px-4 py-3">
            <div class="flex items-center gap-2.5">
              ${avatarBadge(e.name, "sm")}
              <div>
                <div class="font-bold text-slate-900">${esc(e.name)}</div>
                ${pending
                  ? `<span class="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-amber-50 border border-amber-200 text-amber-800 text-[10px] font-semibold mt-0.5">No email linked yet</span>`
                  : `<div class="text-[11px] text-slate-500">${esc(e.email)}</div>`}
              </div>
            </div>
          </td>
          <td class="px-4 py-3 text-slate-600">${esc(e.team || "-")}</td>
          <td class="px-4 py-3"><span class="px-2 py-0.5 rounded-full uppercase text-[10px] font-bold ${roleColor}">${esc(e.role)}</span></td>
          <td class="px-4 py-3 text-right font-mono font-bold text-slate-800">${bal}h <span class="text-[10px] font-normal text-slate-400">(open ${e.openingBalanceHrs ?? 0}h)</span></td>
          <td class="px-4 py-3">
            <span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold ${e.active ? "bg-emerald-50 text-emerald-700" : "bg-slate-100 text-slate-500"}">
              <span class="w-1.5 h-1.5 rounded-full ${e.active ? "bg-emerald-500" : "bg-slate-400"}"></span>${e.active ? "Active" : "Inactive"}
            </span>
          </td>
          ${isAdmin ? `
          <td class="px-4 py-3 text-right whitespace-nowrap space-x-2">
            <button data-edit-emp="${esc(e.email)}" class="px-2.5 py-1 rounded-lg border ${pending ? "border-amber-300 bg-amber-50 text-amber-800 hover:bg-amber-100" : "border-slate-200 hover:bg-indigo-50 hover:text-indigo-700"} font-semibold transition-colors">${pending ? "Link Email" : "Edit"}</button>
            ${e.email !== state.user.email ? `<button data-del-emp="${esc(e.email)}" class="p-1.5 rounded-lg text-slate-400 hover:text-rose-600 hover:bg-rose-50 transition-colors" title="Delete">${icon("trash", "w-3.5 h-3.5")}</button>` : ""}
          </td>` : ""}
        </tr>`;
    }).join("");

    body.querySelectorAll("[data-edit-emp]").forEach(btn => {
      btn.addEventListener("click", () => {
        const emp = state.employees.find(u => u.email === btn.dataset.editEmp);
        if (emp) openEmployeeDrawer(emp, rootContainer, ctx);
      });
    });

    body.querySelectorAll("[data-del-emp]").forEach(btn => {
      btn.addEventListener("click", async () => {
        const email = btn.dataset.delEmp;
        const ok = await confirmModal({
          title: "Delete Employee Profile",
          message: `Remove profile for ${email}? Historical OT records remain intact.`,
          confirmText: "Delete Profile",
          tone: "danger"
        });
        if (!ok) return;
        try {
          await deleteDoc(doc(db, "users", email));
          showToast(`Deleted ${email}`, "info");
          await loadMasterData();
          renderAdminHub(rootContainer, ctx);
        } catch (err) {
          showToast(`Delete failed: ${err.message}`, "error");
        }
      });
    });
  }

  drawRows();
  document.getElementById("emp-search")?.addEventListener("input", (e) => drawRows(e.target.value));
  document.getElementById("btn-add-emp")?.addEventListener("click", () => openEmployeeDrawer(null, rootContainer, ctx));
}

// --- Admin Tab 2: Shift Templates (with Edit Drawer!) ---
function openShiftDrawer(shift, rootContainer, ctx) {
  const isEdit = Boolean(shift);
  const bodyHtml = `
    <form id="drawer-shift-form" class="space-y-4 text-xs">
      <div class="grid grid-cols-2 gap-3">
        <div>
          <label class="block font-semibold text-slate-600 mb-1">Shift Code *</label>
          <input name="code" required value="${esc(shift?.code || "")}" placeholder="e.g. UAT" class="app-input text-xs py-2 font-mono uppercase" />
        </div>
        <div>
          <label class="block font-semibold text-slate-600 mb-1">Badge Color</label>
          <input name="color" type="color" value="${esc(shift?.color || "#4f46e5")}" class="w-full h-9 border border-slate-200 rounded-xl px-1 cursor-pointer" />
        </div>
      </div>
      <div>
        <label class="block font-semibold text-slate-600 mb-1">Shift Name *</label>
        <input name="name" required value="${esc(shift?.name || "")}" placeholder="e.g. TWS UAT + PROD (Mon-Fri)" class="app-input text-xs py-2" />
      </div>
      <div class="grid grid-cols-3 gap-3">
        <div>
          <label class="block font-semibold text-slate-600 mb-1">Start Time *</label>
          <input name="startTime" type="time" required value="${esc(shift?.startTime || "16:30")}" class="app-input text-xs py-2 font-mono" />
        </div>
        <div>
          <label class="block font-semibold text-slate-600 mb-1">End Time *</label>
          <input name="endTime" type="time" required value="${esc(shift?.endTime || "22:00")}" class="app-input text-xs py-2 font-mono" />
        </div>
        <div>
          <label class="block font-semibold text-indigo-700 mb-1">Default OT (h) *</label>
          <input name="defaultOtHrs" type="number" step="0.5" required value="${shift?.defaultOtHrs ?? 2.5}" class="app-input text-xs py-2 font-mono font-bold text-indigo-700" />
        </div>
      </div>
      <button type="submit" class="w-full py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white font-bold text-xs shadow-sm">
        ${isEdit ? "Update Shift Template" : "Save Shift Template"}
      </button>
    </form>
  `;

  openDrawer({
    title: isEdit ? `Edit Shift: ${shift.code}` : "New Shift Template",
    subtitle: "Templates appear as 1-click presets in the Log OT drawer",
    bodyHtml,
    maxWidth: "max-w-md",
    onMount: ({ close }) => {
      document.getElementById("drawer-shift-form")?.addEventListener("submit", async (e) => {
        e.preventDefault();
        const fd = new FormData(e.target);
        const code = fd.get("code").toString().trim().toUpperCase();
        const docId = shift?.id || code;
        await setDoc(doc(db, "shifts", docId), {
          code,
          name: fd.get("name").toString().trim(),
          startTime: fd.get("startTime"),
          endTime: fd.get("endTime"),
          defaultOtHrs: parseFloat(fd.get("defaultOtHrs")),
          color: fd.get("color")
        }, { merge: true });
        close();
        showToast(`Saved shift ${code}!`, "success");
        await loadMasterData();
        renderAdminHub(rootContainer, ctx);
      });
    }
  });
}

function renderAdminShiftsTab(body, actionsEl, rootContainer, ctx) {
  const isAdmin = state.user.role === "admin";
  actionsEl.innerHTML = isAdmin ? `
    <div class="flex items-center gap-2">
      <button id="btn-seed-shifts" class="px-3 py-2 rounded-xl bg-white hover:bg-slate-50 border border-slate-200 text-slate-700 text-xs font-semibold">Load TWS Defaults</button>
      <button id="btn-add-shift" class="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-semibold shadow-sm">${icon("plus", "w-3.5 h-3.5")}<span>New Template</span></button>
    </div>` : "";

  body.innerHTML = `
    <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
      ${state.shifts.map(s => `
        <div class="app-card p-5 flex items-center justify-between gap-4">
          <div class="flex items-center gap-3.5 min-w-0">
            <span class="w-2.5 h-12 rounded-full shrink-0" style="background:${esc(s.color || "#4f46e5")}"></span>
            <div class="min-w-0">
              <div class="flex items-center gap-2 flex-wrap">
                <span class="font-bold text-slate-900 text-sm truncate">${esc(s.name)}</span>
                <span class="px-2 py-0.5 rounded-md bg-slate-100 font-mono text-[11px] font-bold text-slate-700">${esc(s.code)}</span>
              </div>
              <div class="text-xs text-slate-500 mt-1 font-mono">
                ${esc(s.startTime)} – ${esc(s.endTime)} · Default OT: <b class="text-indigo-700">+${s.defaultOtHrs}h</b>
              </div>
            </div>
          </div>
          ${isAdmin ? `
            <div class="flex items-center gap-1.5 shrink-0">
              <button data-edit-shift="${esc(s.id)}" class="px-2.5 py-1.5 rounded-lg border border-slate-200 hover:bg-indigo-50 hover:text-indigo-700 text-xs font-semibold">Edit</button>
              <button data-del-shift="${esc(s.id)}" class="p-1.5 rounded-lg text-slate-400 hover:text-rose-600 hover:bg-rose-50" title="Delete">${icon("trash", "w-4 h-4")}</button>
            </div>` : ""}
        </div>
      `).join("") || `<div class="app-card p-8 col-span-2 text-center text-xs text-slate-500">No shift templates configured yet. Click "Load TWS Defaults" to initialize.</div>`}
    </div>
  `;

  document.getElementById("btn-seed-shifts")?.addEventListener("click", seedDefaults);
  document.getElementById("btn-add-shift")?.addEventListener("click", () => openShiftDrawer(null, rootContainer, ctx));

  body.querySelectorAll("[data-edit-shift]").forEach(btn => {
    btn.addEventListener("click", () => {
      const sh = state.shifts.find(s => s.id === btn.dataset.editShift);
      if (sh) openShiftDrawer(sh, rootContainer, ctx);
    });
  });

  body.querySelectorAll("[data-del-shift]").forEach(btn => {
    btn.addEventListener("click", async () => {
      const ok = await confirmModal({
        title: "Delete Shift Template",
        message: `Remove shift template "${btn.dataset.delShift}"?`,
        confirmText: "Delete",
        tone: "danger"
      });
      if (!ok) return;
      await deleteDoc(doc(db, "shifts", btn.dataset.delShift));
      showToast("Shift template deleted", "info");
      await loadMasterData();
      renderAdminHub(rootContainer, ctx);
    });
  });
}

// --- Admin Tab 3: Policies, Custom Special Days & Google Calendar Sync ---
function renderAdminPoliciesTab(body, actionsEl, rootContainer, ctx) {
  actionsEl.innerHTML = "";
  const isAdmin = state.user.role === "admin";
  const s = state.settings;
  const g = s.gcal || {};
  const specialEntries = Object.entries(s.customSpecialDays || {}).sort(([a], [b]) => a.localeCompare(b));

  body.innerHTML = `
    <div class="grid grid-cols-1 lg:grid-cols-2 gap-6">
      <!-- OT & Office Hour Policy -->
      <div class="app-card p-6 space-y-5">
        <div>
          <h3 class="font-bold text-slate-900 text-sm">OT &amp; Office Hour Policy</h3>
          <p class="text-xs text-slate-500 mt-0.5">Used by the Non-Office Calculator and Comp-Off rules</p>
        </div>
        <form id="settings-form" class="space-y-4">
          <div class="grid grid-cols-2 gap-3.5">
            <div>
              <label class="block text-xs font-semibold text-slate-600 mb-1">Office Start (HKT)</label>
              <input name="officeStart" type="time" value="${esc(s.officeStart)}" ${isAdmin ? "" : "disabled"} class="app-input text-xs py-2 font-mono" />
            </div>
            <div>
              <label class="block text-xs font-semibold text-slate-600 mb-1">Office End (HKT)</label>
              <input name="officeEnd" type="time" value="${esc(s.officeEnd)}" ${isAdmin ? "" : "disabled"} class="app-input text-xs py-2 font-mono" />
            </div>
            <div>
              <label class="block text-xs font-semibold text-slate-600 mb-1">Full Day Claim (hrs)</label>
              <input name="fullDayHours" type="number" step="0.5" value="${s.fullDayHours}" ${isAdmin ? "" : "disabled"} class="app-input text-xs py-2 font-mono" />
            </div>
            <div>
              <label class="block text-xs font-semibold text-slate-600 mb-1">Half Day Claim (hrs)</label>
              <input name="halfDayHours" type="number" step="0.5" value="${s.halfDayHours}" ${isAdmin ? "" : "disabled"} class="app-input text-xs py-2 font-mono" />
            </div>
            <div class="col-span-2">
              <label class="block text-xs font-semibold text-slate-600 mb-1">High Balance Alert Threshold (hrs)</label>
              <input name="highBalanceAlertHrs" type="number" step="1" value="${s.highBalanceAlertHrs}" ${isAdmin ? "" : "disabled"} class="app-input text-xs py-2 font-mono" />
            </div>
          </div>
          ${isAdmin ? `<button type="submit" class="px-4 py-2 bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-bold rounded-xl shadow-sm">Save Policy</button>` : ""}
        </form>

        <div class="pt-4 border-t border-slate-100 text-xs text-slate-600">
          <div class="font-bold text-slate-800 mb-1">HK Public Holiday Sync Status</div>
          <p>Source: <b>${esc(state.holidayMeta?.source || "-")}</b> · Loaded: <b>${state.holidayMeta?.count || 0}</b> dates · Last Sync: <span class="font-mono">${esc(state.holidayMeta?.updatedAt || "-")}</span></p>
        </div>

        <!-- Custom Special Days Manager -->
        <div class="pt-4 border-t border-slate-100 space-y-2.5">
          <div class="font-bold text-slate-800 text-xs">Custom Special Days (e.g. Winter Solstice / Early Release)</div>
          <div class="space-y-1.5">
            ${specialEntries.map(([d, info]) => `
              <div class="flex items-center justify-between gap-2 px-3 py-2 rounded-xl bg-amber-50/70 border border-amber-200/80 text-xs">
                <div><span class="font-mono font-bold text-amber-900 mr-2">${esc(d)}</span><span class="text-slate-700">${esc(info.nameEn || "")} ${info.nameTc ? `(${esc(info.nameTc)})` : ""}</span></div>
                ${isAdmin ? `<button type="button" data-del-special="${esc(d)}" class="text-rose-600 hover:bg-rose-100 p-1 rounded">${icon("x", "w-3.5 h-3.5")}</button>` : ""}
              </div>
            `).join("") || `<p class="text-xs text-slate-400">No custom special days added.</p>`}
          </div>
          ${isAdmin ? `
            <form id="special-day-form" class="grid grid-cols-1 sm:grid-cols-12 gap-2 pt-1">
              <input name="date" type="date" required class="sm:col-span-4 app-input text-xs py-1.5 font-mono" />
              <input name="nameEn" type="text" required placeholder="Label (e.g. Winter Solstice)" class="sm:col-span-5 app-input text-xs py-1.5" />
              <button type="submit" class="sm:col-span-3 py-1.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-white text-xs font-semibold">+ Add Day</button>
            </form>` : ""}
        </div>
      </div>

      <!-- Google Calendar Sync Settings -->
      <div class="app-card p-6 space-y-4">
        <div class="flex items-center justify-between">
          <div>
            <h3 class="font-bold text-slate-900 text-sm">Google Calendar Sync</h3>
            <p class="text-xs text-slate-500 mt-0.5">Shared Apps Script bridge + Personal OAuth + .ics</p>
          </div>
          <span class="px-2.5 py-0.5 rounded-full bg-emerald-50 text-emerald-700 text-[11px] font-semibold">Live</span>
        </div>

        <form id="gcal-form" class="space-y-3.5 text-xs">
          <div>
            <label class="block font-semibold text-slate-600 mb-1">Shared Calendar Apps Script Web App URL</label>
            <input name="webhookUrl" type="url" value="${esc(g.webhookUrl || "")}" ${isAdmin ? "" : "disabled"} placeholder="https://script.google.com/macros/s/.../exec" class="app-input text-xs py-2 font-mono" />
          </div>
          <div>
            <label class="block font-semibold text-slate-600 mb-1">Shared Calendar Webhook Secret Token</label>
            <div class="relative">
              <input id="gcal-token-inp" name="webhookToken" type="password" value="${esc(g.webhookToken || "")}" ${isAdmin ? "" : "disabled"} placeholder="Matches SECRET_TOKEN in Apps Script" class="app-input text-xs py-2 pr-10 font-mono" />
              ${isAdmin ? `<button type="button" id="btn-toggle-token" class="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700" title="Show/Hide token">${icon("eye", "w-4 h-4")}</button>` : ""}
            </div>
          </div>
          <label class="flex items-center gap-2 text-xs text-slate-700 pt-1 cursor-pointer">
            <input type="checkbox" name="autoSyncShared" ${g.autoSyncShared ? "checked" : ""} ${isAdmin ? "" : "disabled"} class="rounded text-indigo-600" />
            <span>Auto-push changes to Shared Calendar on Roster Save &amp; OT Claim Approval</span>
          </label>
          <div class="pt-3 border-t border-slate-100">
            <label class="block font-semibold text-slate-600 mb-1">Personal Sync: Google OAuth Web Client ID (Optional)</label>
            <input name="oauthClientId" type="text" value="${esc(g.oauthClientId || "")}" ${isAdmin ? "" : "disabled"} placeholder="xxxxxxxx.apps.googleusercontent.com" class="app-input text-xs py-2 font-mono" />
          </div>
          ${isAdmin ? `
          <div class="flex flex-wrap gap-2 pt-2">
            <button type="submit" class="px-4 py-2 bg-indigo-600 hover:bg-indigo-700 text-white font-bold rounded-xl shadow-sm">Save Calendar Config</button>
            <button type="button" id="btn-test-webhook" class="px-4 py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 font-semibold rounded-xl">Test Shared Webhook</button>
          </div>` : `<p class="text-xs text-slate-400">Managed by Admin. Use the Calendar Sync menu on the Schedule page to sync your personal shifts or export .ics.</p>`}
        </form>
      </div>
      <!-- Operator Shift Policy (OP1 / OP2 / OP3) -->
      <div class="app-card p-6 space-y-4 lg:col-span-2">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 class="font-bold text-slate-900 text-sm">Operator Shift Policy &amp; Hour Lookup (OP1 / OP2 / OP3)</h3>
            <p class="text-xs text-slate-500 mt-0.5">Single source of truth for Operator Shift Board &amp; Workload Reports (mirrors Settings tab in Operator_Roster_2027_v2)</p>
          </div>
        </div>
        ${(() => {
          const op = getOperatorPolicy(s);
          return `
          <form id="op-policy-form" class="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-8 gap-3 text-xs">
            <div>
              <label class="block font-semibold text-slate-600 mb-1">Weekly Target (h)</label>
              <input name="weeklyTargetHrs" type="number" step="1" value="${op.weeklyTargetHrs}" ${isAdmin ? "" : "disabled"} class="app-input text-xs py-1.5 font-mono font-bold" />
            </div>
            <div>
              <label class="block font-semibold text-slate-600 mb-1">Monthly Target (h)</label>
              <input name="monthlyTargetHrs" type="number" step="1" value="${op.monthlyTargetHrs}" ${isAdmin ? "" : "disabled"} class="app-input text-xs py-1.5 font-mono font-bold" />
            </div>
            <div>
              <label class="block font-semibold text-rose-700 mb-1">PH Credit (h)</label>
              <input name="phCreditHrs" type="number" step="0.5" value="${op.phCreditHrs}" ${isAdmin ? "" : "disabled"} class="app-input text-xs py-1.5 font-mono" />
            </div>
            <div>
              <label class="block font-semibold text-sky-700 mb-1">D1 Hrs</label>
              <input name="h_D1" type="number" step="0.5" value="${op.hours.D1}" ${isAdmin ? "" : "disabled"} class="app-input text-xs py-1.5 font-mono" />
            </div>
            <div>
              <label class="block font-semibold text-indigo-700 mb-1">D2 Hrs</label>
              <input name="h_D2" type="number" step="0.5" value="${op.hours.D2}" ${isAdmin ? "" : "disabled"} class="app-input text-xs py-1.5 font-mono" />
            </div>
            <div>
              <label class="block font-semibold text-violet-700 mb-1">S3 Hrs</label>
              <input name="h_S3" type="number" step="0.5" value="${op.hours.S3}" ${isAdmin ? "" : "disabled"} class="app-input text-xs py-1.5 font-mono" />
            </div>
            <div>
              <label class="block font-semibold text-purple-700 mb-1">S4 Hrs</label>
              <input name="h_S4" type="number" step="0.5" value="${op.hours.S4}" ${isAdmin ? "" : "disabled"} class="app-input text-xs py-1.5 font-mono" />
            </div>
            <div>
              <label class="block font-semibold text-fuchsia-700 mb-1">S5 Hrs</label>
              <input name="h_S5" type="number" step="0.5" value="${op.hours.S5}" ${isAdmin ? "" : "disabled"} class="app-input text-xs py-1.5 font-mono" />
            </div>
            ${isAdmin ? `<div class="col-span-2 sm:col-span-4 lg:col-span-8 pt-1"><button type="submit" class="px-4 py-2 bg-indigo-600 hover:bg-indigo-700 text-white font-bold rounded-xl shadow-sm">Save Operator Policy</button></div>` : ""}
          </form>`;
        })()}
      </div>
    </div>
  `;

  document.getElementById("op-policy-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const phHrs = parseFloat(fd.get("phCreditHrs")) || 9;
    await setDoc(doc(db, "settings", "global"), {
      operatorPolicy: {
        weeklyTargetHrs: parseFloat(fd.get("weeklyTargetHrs")) || 54,
        monthlyTargetHrs: parseFloat(fd.get("monthlyTargetHrs")) || 243,
        phCreditHrs: phHrs,
        hours: {
          D1: parseFloat(fd.get("h_D1")) || 8,
          D2: parseFloat(fd.get("h_D2")) || 10,
          S3: parseFloat(fd.get("h_S3")) || 8,
          S4: parseFloat(fd.get("h_S4")) || 11,
          S5: parseFloat(fd.get("h_S5")) || 12,
          PH: phHrs, OFF: 0, AL: 0, SL: 0
        }
      },
      updatedAt: serverTimestamp()
    }, { merge: true });
    await loadMasterData();
    showToast("Operator shift policy saved!", "success");
  });

  document.getElementById("btn-toggle-token")?.addEventListener("click", () => {
    const inp = document.getElementById("gcal-token-inp");
    if (inp) inp.type = inp.type === "password" ? "text" : "password";
  });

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

  document.getElementById("special-day-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const d = fd.get("date");
    const nameEn = fd.get("nameEn").toString().trim();
    const nextMap = { ...(state.settings.customSpecialDays || {}), [d]: { nameEn, nameTc: "" } };
    await setDoc(doc(db, "settings", "global"), { customSpecialDays: nextMap, updatedAt: serverTimestamp() }, { merge: true });
    await loadMasterData();
    showToast(`Added special day ${d}`, "success");
    renderAdminHub(rootContainer, ctx);
  });

  body.querySelectorAll("[data-del-special]").forEach(btn => {
    btn.addEventListener("click", async () => {
      const nextMap = { ...(state.settings.customSpecialDays || {}) };
      delete nextMap[btn.dataset.delSpecial];
      await setDoc(doc(db, "settings", "global"), { customSpecialDays: nextMap, updatedAt: serverTimestamp() }, { merge: true });
      await loadMasterData();
      showToast(`Removed special day ${btn.dataset.delSpecial}`, "info");
      renderAdminHub(rootContainer, ctx);
    });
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
}

// =========================================================================
// Auth, Dark Mode Toggle, Global Quick-Actions, Live HKT Clock & Navigation
// =========================================================================
function updateThemeToggleIcon() {
  const wrap = document.getElementById("theme-toggle-icon");
  if (!wrap) return;
  const isDark = document.documentElement.classList.contains("dark");
  wrap.innerHTML = isDark ? icon("sun", "w-4 h-4 text-amber-400") : icon("moon", "w-4 h-4 text-slate-600");
}
updateThemeToggleIcon();

document.getElementById("btn-theme-toggle")?.addEventListener("click", () => {
  const nextDark = !document.documentElement.classList.contains("dark");
  document.documentElement.classList.toggle("dark", nextDark);
  try { localStorage.setItem("rt_theme", nextDark ? "dark" : "light"); } catch (_) {}
  updateThemeToggleIcon();
  // Re-render Reports charts so axes/gridlines match the active theme immediately
  if (state.user && state.currentPage === "reports") {
    renderPage("reports");
  }
});

function startHktClock() {
  const el = document.getElementById("header-hkt-text");
  if (!el) return;
  const tick = () => { el.textContent = `${getHKFormattedClock()} HKT`; };
  tick();
  setInterval(tick, 30000);
}
startHktClock();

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
  } catch (_) {
    const el = document.getElementById("login-error");
    el.textContent = "Invalid email or password.";
    el.classList.remove("hidden");
  }
});

document.getElementById("btn-logout").addEventListener("click", logoutUser);
document.getElementById("btn-mobile-logout")?.addEventListener("click", logoutUser);

document.getElementById("btn-global-log-ot")?.addEventListener("click", () => {
  if (state.user) openLogOtDrawer(buildAppCtx());
});
document.getElementById("btn-global-time-off")?.addEventListener("click", () => {
  if (state.user) openTimeOffDrawer(buildAppCtx());
});
document.getElementById("btn-header-pending")?.addEventListener("click", () => {
  if (!state.user) return;
  state.otUi = { ...(state.otUi || {}), viewScope: "pending" };
  renderPage("ot");
});

document.querySelectorAll("[data-nav]").forEach(btn => {
  btn.addEventListener("click", () => renderPage(btn.dataset.nav));
});

watchAuthState(
  async (userProfile) => {
    state.user = userProfile;
    document.getElementById("login-screen").classList.add("hidden");
    document.getElementById("app-shell").classList.remove("hidden");
    document.getElementById("user-badge").textContent = userProfile.name;
    const roleEl = document.getElementById("user-role-badge");
    if (roleEl) roleEl.textContent = userProfile.role;
    const avEl = document.getElementById("sidebar-user-avatar");
    if (avEl) avEl.innerHTML = avatarBadge(userProfile.name, "sm");

    await Promise.all([loadHKHolidays(), loadMasterData(), loadSelectedMonthData(), refreshOtData()]);
    renderPage("home");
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
