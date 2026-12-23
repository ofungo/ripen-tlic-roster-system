import {
  collection, doc, getDocs, addDoc, updateDoc, deleteDoc, serverTimestamp
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";
import { db } from "./firebase-config.js";
import { esc } from "./roster.js";
import { buildOtClaimEvent, buildAvailabilityEvent } from "./gcal.js";
import { icon, avatarBadge, openDrawer, confirmModal, rejectModal } from "./icons.js";

export const OT_CATEGORIES = [
  "TWS Batch",
  "CHG",
  "Incident",
  "DR Drill",
  "Windows Patching",
  "System Reboot",
  "Healthcheck",
  "Training / Observe",
  "Other"
];

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function parseMinutes(hhmm) {
  if (!hhmm || !hhmm.includes(":")) return null;
  const [h, m] = hhmm.split(":").map(Number);
  return h * 60 + m;
}

function addDays(dateStr, days) {
  const [y, m, d] = dateStr.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return dt.toISOString().slice(0, 10);
}

function isRegularWorkday(dateStr, holidays) {
  const [y, m, d] = dateStr.split("-").map(Number);
  const dow = new Date(y, m - 1, d).getDay();
  return dow >= 1 && dow <= 5 && !holidays[dateStr];
}

function overlapMinutes(aStart, aEnd, bStart, bEnd) {
  return Math.max(0, Math.min(aEnd, bEnd) - Math.max(aStart, bStart));
}

export function calculateNonOfficeHours(dateStr, startTime, endTime, settings, holidays) {
  const s = parseMinutes(startTime);
  let e = parseMinutes(endTime);
  if (s === null || e === null || !dateStr) return null;

  let crossesMidnight = false;
  if (e <= s) {
    e += 1440;
    crossesMidnight = true;
  }

  const offStart = parseMinutes(settings.officeStart || "09:00");
  const offEnd = parseMinutes(settings.officeEnd || "18:00");

  let officeOverlap = 0;
  if (isRegularWorkday(dateStr, holidays)) {
    officeOverlap += overlapMinutes(s, e, offStart, offEnd);
  }
  if (crossesMidnight) {
    const nextDate = addDays(dateStr, 1);
    if (isRegularWorkday(nextDate, holidays)) {
      officeOverlap += overlapMinutes(s, e, 1440 + offStart, 1440 + offEnd);
    }
  }

  const totalMins = e - s;
  const nonOfficeMins = Math.max(0, totalMins - officeOverlap);
  return {
    totalHrs: round2(totalMins / 60),
    officeOverlapHrs: round2(officeOverlap / 60),
    nonOfficeHrs: round2(nonOfficeMins / 60),
    crossesMidnight
  };
}

export async function loadAllOtRecords() {
  const snap = await getDocs(collection(db, "ot_records"));
  const list = snap.docs.map(d => ({ id: d.id, ...d.data() }));
  list.sort((a, b) => {
    const cmp = (b.date || "").localeCompare(a.date || "");
    if (cmp !== 0) return cmp;
    return (b.createdAt?.seconds || 0) - (a.createdAt?.seconds || 0);
  });
  return list;
}

export function computeBalances(employees, otRecords, fullDayHours = 9.0) {
  const byEmail = new Map();
  for (const emp of employees) {
    byEmail.set(emp.email, {
      email: emp.email,
      name: emp.name,
      team: emp.team || "",
      active: emp.active !== false,
      opening: round2(emp.openingBalanceHrs || 0),
      earnedApproved: 0,
      earnedPending: 0,
      claimedApproved: 0,
      claimedPending: 0,
      balance: 0,
      availableToClaim: 0,
      equivDays: 0
    });
  }

  for (const r of otRecords) {
    if (!byEmail.has(r.userEmail)) {
      byEmail.set(r.userEmail, {
        email: r.userEmail,
        name: r.userName || r.userEmail,
        team: "",
        active: false,
        opening: 0,
        earnedApproved: 0,
        earnedPending: 0,
        claimedApproved: 0,
        claimedPending: 0,
        balance: 0,
        availableToClaim: 0,
        equivDays: 0
      });
    }
    const b = byEmail.get(r.userEmail);
    const hrs = Number(r.hours) || 0;
    if (r.type === "EARN") {
      if (r.status === "APPROVED") b.earnedApproved = round2(b.earnedApproved + hrs);
      else if (r.status === "PENDING") b.earnedPending = round2(b.earnedPending + hrs);
    } else if (r.type === "CLAIM") {
      if (r.status === "APPROVED") b.claimedApproved = round2(b.claimedApproved + hrs);
      else if (r.status === "PENDING") b.claimedPending = round2(b.claimedPending + hrs);
    }
  }

  for (const b of byEmail.values()) {
    b.balance = round2(b.opening + b.earnedApproved - b.claimedApproved);
    b.availableToClaim = round2(b.balance - b.claimedPending);
    b.equivDays = fullDayHours > 0 ? round2(b.balance / fullDayHours) : 0;
  }

  return byEmail;
}

export async function approveOrRejectRecord(record, decision, currentUser, rejectReason = "") {
  await updateDoc(doc(db, "ot_records", record.id), {
    status: decision,
    approvedBy: currentUser.email,
    approvedByName: currentUser.name,
    approvedAt: serverTimestamp(),
    rejectReason: decision === "REJECTED" ? rejectReason : ""
  });

  await addDoc(collection(db, "audit_logs"), {
    actorEmail: currentUser.email,
    actorName: currentUser.name,
    action: `OT_${decision}`,
    targetCollection: "ot_records",
    targetId: record.id,
    details: `${decision} ${record.type} (${record.hours}h on ${record.date}) for ${record.userName}${rejectReason ? ` — Reason: ${rejectReason}` : ""}`,
    timestamp: serverTimestamp()
  });
}

/**
 * Smart 1-Click Shift-to-OT Detector:
 * Finds recent rostered primary shifts (date <= today) for the logged-in user
 * that do not yet have a non-rejected EARN record in ot_records.
 */
export function detectUnloggedMyShifts(state, todayStr) {
  const myName = state.user?.name;
  const myEmail = state.user?.email;
  if (!myName || !myEmail) return [];

  const loggedDates = new Set(
    (state.otRecords || [])
      .filter(r => r.userEmail === myEmail && r.type === "EARN" && r.status !== "REJECTED")
      .map(r => r.date)
  );

  const shiftByCode = new Map((state.shifts || []).map(s => [s.code, s]));
  const getTpl = (code, fallback) => shiftByCode.get(code) || fallback;

  const results = [];
  for (const [dateStr, row] of Object.entries(state.rosterMap || {})) {
    if (dateStr > todayStr) continue;
    if (loggedDates.has(dateStr)) continue;

    const isPrd = row.prdPrimary === myName;
    const isUat = row.uatPrimary === myName;
    if (!isPrd && !isUat) continue;

    const [y, m, d] = dateStr.split("-").map(Number);
    const dow = new Date(y, m - 1, d).getDay();
    const isMonthEnd = /monthend|month\s*end/i.test(row.remarks || "");

    let tpl;
    if (isPrd && isMonthEnd) {
      tpl = getTpl("ME", { code: "ME", name: "Month-End Extended Batch", startTime: "20:00", endTime: "07:00", defaultOtHrs: 11.0 });
    } else if (isPrd && dow === 6) {
      tpl = getTpl("PRD-SAT", { code: "PRD-SAT", name: "TWS PROD Batch (Saturday)", startTime: "20:00", endTime: "04:00", defaultOtHrs: 8.0 });
    } else if (isPrd) {
      tpl = getTpl("PRD-WKD", { code: "PRD-WKD", name: "TWS UAT + PROD (Mon-Fri)", startTime: "16:30", endTime: "04:00", defaultOtHrs: 3.0 });
    } else {
      tpl = getTpl("UAT", { code: "UAT", name: "TWS UAT Batch", startTime: "16:30", endTime: "22:00", defaultOtHrs: 2.5 });
    }

    results.push({
      date: dateStr,
      shiftCode: tpl.code,
      shiftName: tpl.name,
      startTime: tpl.startTime,
      endTime: tpl.endTime,
      hours: Number(tpl.defaultOtHrs) || 2.5,
      reason: `${tpl.name} (${tpl.code})${row.remarks ? ` · ${row.remarks}` : ""}`
    });
  }

  return results.sort((a, b) => b.date.localeCompare(a.date));
}

/**
 * Shared Firestore writer for Earned OT (used by 1-click Home widget & Log OT Drawer).
 */
export async function submitEarnedOtEntry({ userEmail, userName, date, category, ticketRef = "", startTime = "", endTime = "", hours, reason, autoApprove = false }, ctx) {
  const { state } = ctx;
  const isApprover = ["admin", "approver"].includes(state.user.role);
  const status = isApprover && autoApprove ? "APPROVED" : "PENDING";

  const docRef = await addDoc(collection(db, "ot_records"), {
    userEmail,
    userName,
    date,
    month: date.slice(0, 7),
    type: "EARN",
    category: category || "TWS Batch",
    ticketRef: String(ticketRef || "").trim(),
    startTime: startTime || "",
    endTime: endTime || "",
    hours: round2(hours),
    reason: String(reason || "").trim(),
    status,
    submittedBy: state.user.email,
    approvedBy: status === "APPROVED" ? state.user.email : "",
    approvedByName: status === "APPROVED" ? state.user.name : "",
    approvedAt: status === "APPROVED" ? serverTimestamp() : null,
    rejectReason: "",
    createdAt: serverTimestamp()
  });

  await addDoc(collection(db, "audit_logs"), {
    actorEmail: state.user.email,
    actorName: state.user.name,
    action: "OT_EARN_SUBMIT",
    targetCollection: "ot_records",
    targetId: docRef.id,
    details: `Logged +${round2(hours)}h (${category || "TWS Batch"}) on ${date} for ${userName} [${status}]`,
    timestamp: serverTimestamp()
  });

  return { id: docRef.id, status };
}

function getClaimDatesInRange(startDate, endDate, holidays) {
  if (!startDate) return [];
  if (!endDate || endDate <= startDate) return [startDate];
  const dates = [];
  let cur = startDate;
  let guard = 0;
  while (cur <= endDate && guard < 31) {
    if (isRegularWorkday(cur, holidays)) {
      dates.push(cur);
    }
    cur = addDays(cur, 1);
    guard++;
  }
  return dates;
}

// =========================================================================
// Global Slide-Over Drawer 1: Log Earned OT (From My Roster OR Manual/Multi-Date)
// =========================================================================
export function openLogOtDrawer(ctx, opts = {}) {
  const { state, showToast, getHKToday, onOtChanged } = ctx;
  const isApprover = ["admin", "approver"].includes(state.user.role);
  const todayStr = getHKToday();
  const activeStaff = state.employees.filter(e => e.active);
  const unlogged = detectUnloggedMyShifts(state, todayStr);

  let mode = opts.mode || (!opts.prefillDate && !opts.preset && unlogged.length > 0 ? "roster" : "manual");
  const extraDates = [];

  const presetButtons = state.shifts.length
    ? state.shifts
    : [
        { code: "UAT", name: "TWS UAT Batch", startTime: "16:30", endTime: "22:00", defaultOtHrs: 2.5, color: "#0284c7" },
        { code: "PRD-WKD", name: "TWS UAT + PROD (Mon-Fri)", startTime: "16:30", endTime: "04:00", defaultOtHrs: 3.0, color: "#4f46e5" },
        { code: "PRD-SAT", name: "TWS PROD Batch (Saturday)", startTime: "20:00", endTime: "04:00", defaultOtHrs: 8.0, color: "#7c3aed" },
        { code: "ME", name: "Month-End Extended Batch", startTime: "20:00", endTime: "07:00", defaultOtHrs: 11.0, color: "#d97706" }
      ];

  const bodyHtml = `
    <div class="space-y-5">
      <!-- Mode Switcher -->
      <div class="segmented-control w-full grid grid-cols-2">
        <button type="button" data-ot-drawer-mode="roster" class="segmented-btn justify-center ${mode === "roster" ? "is-active" : ""}">
          ${icon("bolt", "w-3.5 h-3.5 text-indigo-600")}
          <span>From My Roster</span>
          ${unlogged.length ? `<span class="px-1.5 py-0.5 rounded-full bg-indigo-100 text-indigo-700 text-[10px] font-bold">${unlogged.length}</span>` : ""}
        </button>
        <button type="button" data-ot-drawer-mode="manual" class="segmented-btn justify-center ${mode === "manual" ? "is-active" : ""}">
          ${icon("clock", "w-3.5 h-3.5 text-slate-600")}
          <span>Manual / Presets</span>
        </button>
      </div>

      <!-- Panel A: Batch Log from Roster -->
      <div id="ot-drawer-roster-panel" class="${mode === "roster" ? "" : "hidden"} space-y-4">
        ${unlogged.length === 0 ? `
          <div class="p-6 rounded-2xl bg-slate-50 border border-slate-200 text-center space-y-2">
            <div class="w-10 h-10 rounded-full bg-emerald-100 text-emerald-600 flex items-center justify-center mx-auto">${icon("checkCircle", "w-5 h-5")}</div>
            <div class="text-sm font-bold text-slate-800">All caught up!</div>
            <p class="text-xs text-slate-500">Every rostered shift you worked this month already has an OT record.</p>
            <button type="button" id="btn-switch-manual" class="mt-2 px-3.5 py-1.5 rounded-xl bg-indigo-600 text-white text-xs font-semibold">Log Ad-hoc / CHG OT Instead</button>
          </div>
        ` : `
          <div class="p-3.5 rounded-xl bg-indigo-50/70 border border-indigo-200/80 text-xs text-indigo-900">
            Select your completed rostered shifts below and log them all in <b>one click</b>. You can adjust hours inline before submitting.
          </div>
          <form id="batch-roster-ot-form" class="space-y-2.5">
            ${unlogged.map((item, idx) => `
              <label class="flex items-start gap-3 p-3 rounded-xl border border-slate-200 hover:border-indigo-300 bg-white cursor-pointer transition-colors">
                <input type="checkbox" name="pick_${idx}" checked class="mt-1 rounded text-indigo-600" />
                <div class="flex-1 min-w-0">
                  <div class="flex items-center justify-between gap-2">
                    <div class="flex items-center gap-2">
                      <span class="font-mono font-bold text-xs text-slate-900">${esc(item.date)}</span>
                      <span class="px-1.5 py-0.5 rounded-md bg-indigo-50 text-indigo-700 font-mono font-bold text-[10px]">${esc(item.shiftCode)}</span>
                    </div>
                    <div class="flex items-center gap-1">
                      <input type="number" step="0.5" min="0.5" max="24" name="hrs_${idx}" value="${item.hours}" class="w-16 border border-indigo-200 rounded-lg px-2 py-1 text-xs font-mono font-bold text-indigo-700 text-right" />
                      <span class="text-[11px] text-slate-500 font-semibold">h</span>
                    </div>
                  </div>
                  <div class="text-[11px] text-slate-500 mt-0.5 truncate">${esc(item.startTime)}–${esc(item.endTime)} · ${esc(item.reason)}</div>
                </div>
              </label>
            `).join("")}

            ${isApprover ? `
              <label class="inline-flex items-center gap-2 text-xs font-semibold text-emerald-700 cursor-pointer pt-1">
                <input type="checkbox" name="autoApprove" checked class="rounded" /> Approve immediately (Approver privilege)
              </label>` : ""}

            <div class="pt-2">
              <button type="submit" id="btn-submit-batch-ot" class="w-full py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-bold shadow-sm transition-colors">
                Submit Selected Shifts
              </button>
            </div>
          </form>
        `}
      </div>

      <!-- Panel B: Manual / Preset / Multi-Date Entry -->
      <div id="ot-drawer-manual-panel" class="${mode === "manual" ? "" : "hidden"} space-y-4">
        <div>
          <div class="text-[11px] font-bold uppercase tracking-wider text-slate-400 mb-2">1-Click Shift Presets</div>
          <div class="grid grid-cols-2 gap-2">
            ${presetButtons.map(p => `
              <button type="button" data-preset-code="${esc(p.code)}" data-preset-start="${esc(p.startTime)}" data-preset-end="${esc(p.endTime)}" data-preset-hrs="${p.defaultOtHrs}" data-preset-name="${esc(p.name)}"
                class="text-left p-2.5 rounded-xl border border-slate-200 hover:border-indigo-400 hover:bg-indigo-50/50 transition-all group">
                <div class="flex items-center justify-between gap-1">
                  <span class="font-bold text-xs text-slate-800 group-hover:text-indigo-700">${esc(p.code)}</span>
                  <span class="font-mono font-bold text-xs text-indigo-600">+${p.defaultOtHrs}h</span>
                </div>
                <div class="text-[10px] font-mono text-slate-500 mt-0.5">${esc(p.startTime)}–${esc(p.endTime)}</div>
              </button>
            `).join("")}
          </div>
        </div>

        <form id="manual-ot-form" class="space-y-3.5 text-xs">
          <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label class="block font-semibold text-slate-600 mb-1">Staff Member</label>
              ${isApprover
                ? `<select name="userEmail" class="app-input text-xs py-2">
                    ${activeStaff.map(e => `<option value="${esc(e.email)}" ${e.email === state.user.email ? "selected" : ""}>${esc(e.name)}</option>`).join("")}
                  </select>`
                : `<input type="hidden" name="userEmail" value="${esc(state.user.email)}" />
                   <input type="text" disabled value="${esc(state.user.name)}" class="app-input text-xs py-2" />`}
            </div>
            <div>
              <label class="block font-semibold text-slate-600 mb-1">Category</label>
              <select id="d-earn-cat" name="category" class="app-input text-xs py-2">
                ${OT_CATEGORIES.map(c => `<option value="${esc(c)}">${esc(c)}</option>`).join("")}
              </select>
            </div>
          </div>

          <!-- Primary Date + Multi-Date Chip Adder -->
          <div>
            <div class="flex items-center justify-between mb-1">
              <label class="font-semibold text-slate-600">Date(s) Worked *</label>
              <button type="button" id="btn-add-extra-date" class="text-[11px] font-semibold text-indigo-600 hover:underline">+ Add another date</button>
            </div>
            <input id="d-earn-date" name="date" type="date" required value="${esc(opts.prefillDate || todayStr)}" class="app-input text-xs py-2 font-mono" />
            <div id="extra-dates-wrap" class="flex flex-wrap gap-1.5 mt-2"></div>
          </div>

          <!-- Live Non-Office Hour Calculator -->
          <div class="p-3.5 rounded-2xl bg-slate-50 border border-slate-200/90 space-y-2.5">
            <div class="flex items-center justify-between gap-2">
              <span class="font-bold text-slate-700 text-[11px]">Non-Office Calculator (${esc(state.settings.officeStart)}–${esc(state.settings.officeEnd)})</span>
              <span id="d-calc-hint" class="text-[11px] font-medium text-indigo-600 truncate">Auto-calculates on time change</span>
            </div>
            <div class="grid grid-cols-3 gap-2.5">
              <div>
                <label class="block text-[10px] font-semibold text-slate-500 mb-1">Start</label>
                <input id="d-earn-start" name="startTime" type="time" value="${esc(opts.preset?.startTime || "")}" class="app-input text-xs py-1.5 font-mono" />
              </div>
              <div>
                <label class="block text-[10px] font-semibold text-slate-500 mb-1">End (+1d ok)</label>
                <input id="d-earn-end" name="endTime" type="time" value="${esc(opts.preset?.endTime || "")}" class="app-input text-xs py-1.5 font-mono" />
              </div>
              <div>
                <label class="block text-[10px] font-semibold text-indigo-700 mb-1">OT Hours *</label>
                <input id="d-earn-hours" name="hours" type="number" step="0.5" min="0.5" max="24" required value="${opts.preset?.hours || ""}" placeholder="3.0" class="app-input text-xs py-1.5 font-mono font-bold text-indigo-700 border-indigo-300" />
              </div>
            </div>
          </div>

          <div class="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div>
              <label class="block font-semibold text-slate-600 mb-1">Ticket / CHG Ref</label>
              <input name="ticketRef" type="text" placeholder="CHG-100..." class="app-input text-xs py-2 font-mono" />
            </div>
            <div class="sm:col-span-2">
              <label class="block font-semibold text-slate-600 mb-1">Task Description / Remarks *</label>
              <input id="d-earn-reason" name="reason" type="text" required value="${esc(opts.preset?.reason || "")}" placeholder="e.g. TWS PROD batch / Patching" class="app-input text-xs py-2" />
            </div>
          </div>

          ${isApprover
            ? `<label class="inline-flex items-center gap-2 text-xs font-semibold text-emerald-700 cursor-pointer pt-1">
                <input type="checkbox" name="autoApprove" checked class="rounded" /> Approve immediately (Approver privilege)
              </label>`
            : `<p class="text-[11px] text-slate-500">Submitted OT requires Approver sign-off before adding to your Claimable Balance.</p>`}

          <button type="submit" id="btn-submit-manual-ot" class="w-full py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-bold shadow-sm transition-colors">
            Submit Earned OT
          </button>
        </form>
      </div>
    </div>
  `;

  openDrawer({
    title: "Log Earned Overtime",
    subtitle: "Quick-log from your rostered shifts or enter custom hours",
    bodyHtml,
    maxWidth: "max-w-lg",
    onMount: ({ bodyEl, close }) => {
      const rosterPanel = document.getElementById("ot-drawer-roster-panel");
      const manualPanel = document.getElementById("ot-drawer-manual-panel");

      function setMode(next) {
        mode = next;
        rosterPanel.classList.toggle("hidden", next !== "roster");
        manualPanel.classList.toggle("hidden", next !== "manual");
        bodyEl.querySelectorAll("[data-ot-drawer-mode]").forEach(b => {
          b.classList.toggle("is-active", b.dataset.otDrawerMode === next);
        });
      }

      bodyEl.querySelectorAll("[data-ot-drawer-mode]").forEach(b => {
        b.addEventListener("click", () => setMode(b.dataset.otDrawerMode));
      });
      document.getElementById("btn-switch-manual")?.addEventListener("click", () => setMode("manual"));

      // Panel A: Batch Roster Submit
      document.getElementById("batch-roster-ot-form")?.addEventListener("submit", async (e) => {
        e.preventDefault();
        const fd = new FormData(e.target);
        const autoApprove = fd.get("autoApprove") === "on";
        const selected = [];
        unlogged.forEach((item, idx) => {
          if (fd.get(`pick_${idx}`) === "on") {
            const hrs = parseFloat(fd.get(`hrs_${idx}`));
            if (hrs > 0) selected.push({ ...item, hours: hrs });
          }
        });
        if (selected.length === 0) return showToast("Select at least one shift to log.", "error");

        const btn = document.getElementById("btn-submit-batch-ot");
        btn.disabled = true;
        btn.textContent = `Submitting ${selected.length} shift(s)...`;
        try {
          for (const s of selected) {
            await submitEarnedOtEntry({
              userEmail: state.user.email,
              userName: state.user.name,
              date: s.date,
              category: "TWS Batch",
              startTime: s.startTime,
              endTime: s.endTime,
              hours: s.hours,
              reason: s.reason,
              autoApprove
            }, ctx);
          }
          close();
          showToast(`Logged ${selected.length} shift(s) successfully!`, "success");
          await onOtChanged?.();
        } catch (err) {
          showToast(`Submit failed: ${err.message}`, "error");
          btn.disabled = false;
          btn.textContent = "Submit Selected Shifts";
        }
      });

      // Panel B: Manual / Preset / Multi-date
      const dateEl = document.getElementById("d-earn-date");
      const startEl = document.getElementById("d-earn-start");
      const endEl = document.getElementById("d-earn-end");
      const hrsEl = document.getElementById("d-earn-hours");
      const catEl = document.getElementById("d-earn-cat");
      const reasonEl = document.getElementById("d-earn-reason");
      const hintEl = document.getElementById("d-calc-hint");
      const extraWrap = document.getElementById("extra-dates-wrap");

      function renderExtraDates() {
        extraWrap.innerHTML = extraDates.map((d, i) => `
          <span class="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-indigo-50 border border-indigo-200 text-indigo-800 font-mono text-[11px]">
            <input type="date" data-extra-idx="${i}" value="${esc(d)}" class="bg-transparent focus:outline-none text-[11px]" />
            <button type="button" data-rm-extra="${i}" class="text-indigo-500 hover:text-rose-600">${icon("x", "w-3 h-3")}</button>
          </span>
        `).join("");
        extraWrap.querySelectorAll("[data-extra-idx]").forEach(inp => {
          inp.addEventListener("change", () => { extraDates[Number(inp.dataset.extraIdx)] = inp.value; });
        });
        extraWrap.querySelectorAll("[data-rm-extra]").forEach(btn => {
          btn.addEventListener("click", () => { extraDates.splice(Number(btn.dataset.rmExtra), 1); renderExtraDates(); });
        });
      }

      document.getElementById("btn-add-extra-date")?.addEventListener("click", () => {
        const last = extraDates.length ? extraDates[extraDates.length - 1] : dateEl.value || todayStr;
        extraDates.push(addDays(last, 1));
        renderExtraDates();
      });

      function runCalc() {
        const res = calculateNonOfficeHours(dateEl.value, startEl.value, endEl.value, state.settings, state.holidays);
        if (!res) return;
        hrsEl.value = res.nonOfficeHrs;
        const ph = state.holidays[dateEl.value];
        hintEl.textContent = `${res.crossesMidnight ? "Overnight · " : ""}${res.totalHrs}h − ${res.officeOverlapHrs}h office = ${res.nonOfficeHrs}h${ph ? " (HK PH)" : ""}`;
      }

      startEl?.addEventListener("change", () => { if (endEl.value) runCalc(); });
      endEl?.addEventListener("change", () => { if (startEl.value) runCalc(); });
      dateEl?.addEventListener("change", () => { if (startEl.value && endEl.value) runCalc(); });

      bodyEl.querySelectorAll("[data-preset-code]").forEach(btn => {
        btn.addEventListener("click", () => {
          catEl.value = "TWS Batch";
          startEl.value = btn.dataset.presetStart;
          endEl.value = btn.dataset.presetEnd;
          hrsEl.value = btn.dataset.presetHrs;
          if (!reasonEl.value) reasonEl.value = `${btn.dataset.presetName} (${btn.dataset.presetCode})`;
          hintEl.textContent = `Preset ${btn.dataset.presetCode}: +${btn.dataset.presetHrs}h OT`;
        });
      });

      document.getElementById("manual-ot-form")?.addEventListener("submit", async (e) => {
        e.preventDefault();
        const fd = new FormData(e.target);
        const targetEmail = fd.get("userEmail");
        const targetUser = state.employees.find(u => u.email === targetEmail) || state.user;
        const hours = round2(parseFloat(fd.get("hours")));
        if (!hours || hours <= 0) return showToast("Please enter valid OT hours > 0.", "error");

        const allDates = [...new Set([fd.get("date"), ...extraDates].filter(Boolean))].sort();
        const btn = document.getElementById("btn-submit-manual-ot");
        btn.disabled = true;
        btn.textContent = "Submitting...";
        try {
          for (const dStr of allDates) {
            await submitEarnedOtEntry({
              userEmail: targetEmail,
              userName: targetUser.name,
              date: dStr,
              category: fd.get("category"),
              ticketRef: fd.get("ticketRef"),
              startTime: fd.get("startTime"),
              endTime: fd.get("endTime"),
              hours,
              reason: fd.get("reason"),
              autoApprove: fd.get("autoApprove") === "on"
            }, ctx);
          }
          close();
          showToast(`Logged +${hours}h OT across ${allDates.length} day(s) for ${targetUser.name}!`, "success");
          await onOtChanged?.();
        } catch (err) {
          showToast(`Submit failed: ${err.message}`, "error");
          btn.disabled = false;
          btn.textContent = "Submit Earned OT";
        }
      });
    }
  });
}

// =========================================================================
// Global Slide-Over Drawer 2: Unified Time Off (OT Comp-Off Range OR Leave)
// =========================================================================
export function openTimeOffDrawer(ctx, opts = {}) {
  const { state, showToast, getHKToday, tryAutoSyncShared, onOtChanged, onAvailabilityChanged } = ctx;
  const isApprover = ["admin", "approver"].includes(state.user.role);
  const fullDayHrs = Number(state.settings.fullDayHours || 9.0);
  const halfDayHrs = Number(state.settings.halfDayHours || 4.0);
  const todayStr = getHKToday();
  const activeStaff = state.employees.filter(e => e.active);
  const balances = computeBalances(state.employees, state.otRecords, fullDayHrs);
  const myBal = balances.get(state.user.email) || { availableToClaim: 0, balance: 0 };

  let mode = opts.mode || "compoff"; // "compoff" | "leave"
  const initDate = opts.date || todayStr;

  const dayTypeLabel = (dt) => ({
    FULL: `Full Day (${fullDayHrs}h)`,
    HALF_AM: `Half Day AM (${halfDayHrs}h)`,
    HALF_PM: `Half Day PM (${halfDayHrs}h)`,
    CUSTOM: "Custom Hours"
  }[dt] || dt || "Claim");

  const bodyHtml = `
    <div class="space-y-5">
      <!-- Mode Cards -->
      <div class="grid grid-cols-2 gap-2.5">
        <button type="button" data-to-mode="compoff" class="text-left p-3 rounded-2xl border-2 transition-all ${mode === "compoff" ? "border-emerald-500 bg-emerald-50/70" : "border-slate-200 bg-white hover:border-slate-300"}">
          <div class="flex items-center gap-2 font-bold text-xs text-slate-900">
            <span class="w-6 h-6 rounded-lg bg-emerald-100 text-emerald-700 flex items-center justify-center">${icon("wallet", "w-3.5 h-3.5")}</span>
            <span>OT Comp-Off</span>
          </div>
          <p class="text-[11px] text-slate-500 mt-1">Deduct from OT balance</p>
        </button>
        <button type="button" data-to-mode="leave" class="text-left p-3 rounded-2xl border-2 transition-all ${mode === "leave" ? "border-amber-500 bg-amber-50/70" : "border-slate-200 bg-white hover:border-slate-300"}">
          <div class="flex items-center gap-2 font-bold text-xs text-slate-900">
            <span class="w-6 h-6 rounded-lg bg-amber-100 text-amber-700 flex items-center justify-center">${icon("palmTree", "w-3.5 h-3.5")}</span>
            <span>Leave / Unavail</span>
          </div>
          <p class="text-[11px] text-slate-500 mt-1">Annual, Sick, Restriction</p>
        </button>
      </div>

      <!-- Mode A: OT Comp-Off Claim (Supports Date Range!) -->
      <form id="drawer-compoff-form" class="${mode === "compoff" ? "" : "hidden"} space-y-4 text-xs">
        <div>
          <label class="block font-semibold text-slate-600 mb-1">Staff Member</label>
          ${isApprover
            ? `<select id="co-user" name="userEmail" class="app-input text-xs py-2">
                ${activeStaff.map(e => {
                  const b = balances.get(e.email)?.availableToClaim ?? 0;
                  return `<option value="${esc(e.email)}" ${e.email === state.user.email ? "selected" : ""}>${esc(e.name)} (Claimable: ${b}h)</option>`;
                }).join("")}
              </select>`
            : `<input id="co-user" type="hidden" name="userEmail" value="${esc(state.user.email)}" />
               <input type="text" disabled value="${esc(state.user.name)} (Claimable: ${myBal.availableToClaim}h)" class="app-input text-xs py-2" />`}
        </div>

        <div class="grid grid-cols-2 gap-3">
          <div>
            <label class="block font-semibold text-slate-600 mb-1">Start Date *</label>
            <input id="co-start" name="startDate" type="date" required value="${esc(initDate)}" class="app-input text-xs py-2 font-mono" />
          </div>
          <div>
            <label class="block font-semibold text-slate-600 mb-1">End Date (Multi-day optional)</label>
            <input id="co-end" name="endDate" type="date" value="${esc(initDate)}" class="app-input text-xs py-2 font-mono" />
          </div>
        </div>

        <div>
          <label class="block font-semibold text-slate-600 mb-1.5">Comp-Off Duration (Full / AM / PM)</label>
          <input type="hidden" id="co-daytype" name="dayType" value="FULL" />
          <div class="grid grid-cols-2 sm:grid-cols-4 gap-2">
            <button type="button" data-co-pick="FULL" class="co-pick-btn p-2 rounded-xl border-2 border-emerald-500 bg-emerald-50/80 text-center transition-all">
              <div class="font-bold text-xs text-emerald-800">Full Day</div>
              <div class="font-mono text-[10px] text-emerald-700">${fullDayHrs}h</div>
            </button>
            <button type="button" data-co-pick="HALF_AM" class="co-pick-btn p-2 rounded-xl border border-slate-200 bg-white hover:border-teal-300 text-center transition-all">
              <div class="font-bold text-xs text-teal-800">Half AM</div>
              <div class="font-mono text-[10px] text-teal-700">${halfDayHrs}h</div>
            </button>
            <button type="button" data-co-pick="HALF_PM" class="co-pick-btn p-2 rounded-xl border border-slate-200 bg-white hover:border-cyan-300 text-center transition-all">
              <div class="font-bold text-xs text-cyan-800">Half PM</div>
              <div class="font-mono text-[10px] text-cyan-700">${halfDayHrs}h</div>
            </button>
            <button type="button" data-co-pick="CUSTOM" class="co-pick-btn p-2 rounded-xl border border-slate-200 bg-white hover:border-slate-300 text-center transition-all">
              <div class="font-bold text-xs text-slate-700">Custom</div>
              <div class="font-mono text-[10px] text-slate-500">Manual h</div>
            </button>
          </div>
        </div>

        <div>
          <label class="block font-semibold text-emerald-700 mb-1">Hours / Day *</label>
          <input id="co-hours" name="hours" type="number" step="0.5" min="0.5" max="24" required value="${fullDayHrs}" class="app-input text-xs py-2 font-mono font-bold text-emerald-700 border-emerald-300" />
        </div>

        <div id="co-preview" class="p-3.5 rounded-xl bg-slate-50 border border-slate-200 text-xs space-y-1.5"></div>

        <div>
          <label class="block font-semibold text-slate-600 mb-1">Remarks (Optional)</label>
          <input name="reason" type="text" placeholder="e.g. Comp-off after Saturday PROD" class="app-input text-xs py-2" />
        </div>

        ${isApprover
          ? `<label class="inline-flex items-center gap-2 text-xs font-semibold text-emerald-700 cursor-pointer">
              <input type="checkbox" name="autoApprove" checked class="rounded" /> Approve immediately &amp; sync to Team Calendar
            </label>`
          : `<p class="text-[11px] text-slate-500">Once approved, claimed dates appear automatically on the Schedule &amp; Calendar.</p>`}

        <button type="submit" id="btn-submit-co" class="w-full py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold shadow-sm transition-colors">
          Submit Comp-Off Claim
        </button>
      </form>

      <!-- Mode B: Annual Leave / Sick Leave / Shift Unavailable -->
      <form id="drawer-leave-form" class="${mode === "leave" ? "" : "hidden"} space-y-4 text-xs">
        <div>
          <label class="block font-semibold text-slate-600 mb-1">Staff Member</label>
          ${isApprover
            ? `<select name="userEmail" class="app-input text-xs py-2">
                ${activeStaff.map(e => `<option value="${esc(e.email)}" ${e.email === state.user.email ? "selected" : ""}>${esc(e.name)}${e.emailPending || String(e.email).endsWith("@unassigned.local") ? " (No email yet)" : ` (${esc(e.email)})`}</option>`).join("")}
              </select>`
            : `<input type="hidden" name="userEmail" value="${esc(state.user.email)}" />
               <input type="text" disabled value="${esc(state.user.name)}" class="app-input text-xs py-2" />`}
        </div>

        <div class="grid grid-cols-2 gap-3">
          <div>
            <label class="block font-semibold text-slate-600 mb-1">Start Date *</label>
            <input name="startDate" type="date" required value="${esc(initDate)}" class="app-input text-xs py-2 font-mono" />
          </div>
          <div>
            <label class="block font-semibold text-slate-600 mb-1">End Date *</label>
            <input name="endDate" type="date" required value="${esc(initDate)}" class="app-input text-xs py-2 font-mono" />
          </div>
        </div>

        <div>
          <label class="block font-semibold text-slate-600 mb-1">Leave / Availability Type</label>
          <select name="type" class="app-input text-xs py-2">
            <option value="Annual Leave">Annual Leave</option>
            <option value="Sick Leave">Sick Leave</option>
            <option value="Unavailable">Unavailable (Shift Restriction)</option>
            <option value="OT Comp-Off (Full)">OT Comp-Off (Full Day · Planned)</option>
            <option value="OT Comp-Off (AM)">OT Comp-Off (Half Day AM · Planned)</option>
            <option value="OT Comp-Off (PM)">OT Comp-Off (Half Day PM · Planned)</option>
          </select>
        </div>

        <div>
          <label class="block font-semibold text-slate-600 mb-1">Note (Optional)</label>
          <input name="note" type="text" placeholder="e.g. Afternoon only / Overseas" class="app-input text-xs py-2" />
        </div>

        <button type="submit" id="btn-submit-leave" class="w-full py-2.5 rounded-xl bg-amber-600 hover:bg-amber-700 text-white text-xs font-bold shadow-sm transition-colors">
          Save Leave / Availability Notice
        </button>
      </form>
    </div>
  `;

  openDrawer({
    title: "Request Time Off",
    subtitle: "Claim OT Comp-Off or mark Annual Leave / Unavailable dates",
    bodyHtml,
    maxWidth: "max-w-lg",
    onMount: ({ bodyEl, close }) => {
      const coForm = document.getElementById("drawer-compoff-form");
      const lvForm = document.getElementById("drawer-leave-form");

      function setMode(next) {
        mode = next;
        coForm.classList.toggle("hidden", next !== "compoff");
        lvForm.classList.toggle("hidden", next !== "leave");
        bodyEl.querySelectorAll("[data-to-mode]").forEach(btn => {
          const isMe = btn.dataset.toMode === next;
          if (btn.dataset.toMode === "compoff") {
            btn.className = `text-left p-3 rounded-2xl border-2 transition-all ${isMe ? "border-emerald-500 bg-emerald-50/70" : "border-slate-200 bg-white hover:border-slate-300"}`;
          } else {
            btn.className = `text-left p-3 rounded-2xl border-2 transition-all ${isMe ? "border-amber-500 bg-amber-50/70" : "border-slate-200 bg-white hover:border-slate-300"}`;
          }
        });
      }

      bodyEl.querySelectorAll("[data-to-mode]").forEach(btn => {
        btn.addEventListener("click", () => setMode(btn.dataset.toMode));
      });

      // Comp-Off Live Preview
      const userEl = document.getElementById("co-user");
      const startEl = document.getElementById("co-start");
      const endEl = document.getElementById("co-end");
      const dayTypeEl = document.getElementById("co-daytype");
      const hrsEl = document.getElementById("co-hours");
      const previewEl = document.getElementById("co-preview");
      const submitCoBtn = document.getElementById("btn-submit-co");

      function updateCoPreview() {
        const email = userEl.value;
        const b = balances.get(email) || { availableToClaim: 0 };
        const sDate = startEl.value;
        const eDate = endEl.value || sDate;
        if (eDate < sDate) {
          previewEl.className = "p-3.5 rounded-xl bg-rose-50 border border-rose-300 text-rose-800 text-xs font-semibold";
          previewEl.textContent = "End Date cannot be earlier than Start Date.";
          submitCoBtn.disabled = true;
          submitCoBtn.classList.add("opacity-50");
          return;
        }
        const claimDates = getClaimDatesInRange(sDate, eDate, state.holidays);
        const hrsPerDay = parseFloat(hrsEl.value) || 0;
        const totalHrs = round2(hrsPerDay * claimDates.length);
        const after = round2(b.availableToClaim - totalHrs);
        const ok = claimDates.length > 0 && hrsPerDay > 0 && after >= 0;

        previewEl.className = ok
          ? "p-3.5 rounded-xl bg-slate-50 border border-slate-200 text-slate-700 text-xs space-y-1.5"
          : "p-3.5 rounded-xl bg-rose-50 border border-rose-300 text-rose-800 text-xs space-y-1.5 font-medium";

        if (claimDates.length === 0) {
          previewEl.innerHTML = `No working days found between <b>${sDate}</b> and <b>${eDate}</b> (weekends &amp; HK PH are skipped in ranges).`;
        } else if (!ok) {
          previewEl.innerHTML = `<div>Insufficient balance: Available <b>${b.availableToClaim}h</b>, need <b>${totalHrs}h</b> (${claimDates.length} day${claimDates.length > 1 ? "s" : ""} × ${hrsPerDay}h). Short by <b>${Math.abs(after)}h</b>.</div>`;
        } else {
          previewEl.innerHTML = `
            <div class="flex items-center justify-between">
              <span>Balance: <b>${b.availableToClaim}h</b> − <b>${totalHrs}h</b> (${claimDates.length}d)</span>
              <span class="font-mono font-bold text-emerald-700">Remaining: ${after}h (${round2(after / fullDayHrs)}d)</span>
            </div>
            <div class="flex flex-wrap gap-1 pt-0.5">
              ${claimDates.map(d => `<span class="px-1.5 py-0.5 rounded bg-white border border-slate-200 font-mono text-[10px]">${d}</span>`).join("")}
            </div>`;
        }
        submitCoBtn.disabled = !ok;
        submitCoBtn.classList.toggle("opacity-50", !ok);
      }

      const pickStyles = {
        FULL: "border-2 border-emerald-500 bg-emerald-50/80",
        HALF_AM: "border-2 border-teal-500 bg-teal-50/80",
        HALF_PM: "border-2 border-cyan-500 bg-cyan-50/80",
        CUSTOM: "border-2 border-indigo-500 bg-indigo-50/80"
      };
      bodyEl.querySelectorAll("[data-co-pick]").forEach(btn => {
        btn.addEventListener("click", () => {
          const val = btn.dataset.coPick;
          dayTypeEl.value = val;
          if (val === "FULL") hrsEl.value = fullDayHrs;
          else if (val === "HALF_AM" || val === "HALF_PM") hrsEl.value = halfDayHrs;
          bodyEl.querySelectorAll("[data-co-pick]").forEach(b => {
            const k = b.dataset.coPick;
            b.className = `co-pick-btn p-2 rounded-xl text-center transition-all ${k === val ? pickStyles[k] : "border border-slate-200 bg-white hover:border-slate-300"}`;
          });
          updateCoPreview();
        });
      });
      startEl.addEventListener("change", () => {
        if (!endEl.value || endEl.value < startEl.value) endEl.value = startEl.value;
        updateCoPreview();
      });
      endEl.addEventListener("change", updateCoPreview);
      userEl.addEventListener("change", updateCoPreview);
      hrsEl.addEventListener("input", updateCoPreview);
      updateCoPreview();

      // Submit Comp-Off (1-to-1 daily records!)
      coForm.addEventListener("submit", async (e) => {
        e.preventDefault();
        const fd = new FormData(coForm);
        const targetEmail = fd.get("userEmail");
        const targetUser = state.employees.find(u => u.email === targetEmail) || state.user;
        const claimDates = getClaimDatesInRange(fd.get("startDate"), fd.get("endDate") || fd.get("startDate"), state.holidays);
        const hrsPerDay = round2(parseFloat(fd.get("hours")));
        const totalHrs = round2(hrsPerDay * claimDates.length);
        const avail = balances.get(targetEmail)?.availableToClaim ?? 0;

        if (!claimDates.length || hrsPerDay <= 0 || totalHrs > avail) {
          return showToast(`Insufficient balance (Available: ${avail}h).`, "error");
        }

        const status = isApprover && fd.get("autoApprove") === "on" ? "APPROVED" : "PENDING";
        submitCoBtn.disabled = true;
        submitCoBtn.textContent = "Submitting...";
        try {
          const gcalEvents = [];
          for (const dateStr of claimDates) {
            const payload = {
              userEmail: targetEmail,
              userName: targetUser.name,
              date: dateStr,
              month: dateStr.slice(0, 7),
              type: "CLAIM",
              category: "OT Consumption",
              dayType: fd.get("dayType"),
              ticketRef: "",
              startTime: "",
              endTime: "",
              hours: hrsPerDay,
              reason: fd.get("reason").toString().trim() || dayTypeLabel(fd.get("dayType")),
              status,
              submittedBy: state.user.email,
              approvedBy: status === "APPROVED" ? state.user.email : "",
              approvedByName: status === "APPROVED" ? state.user.name : "",
              approvedAt: status === "APPROVED" ? serverTimestamp() : null,
              rejectReason: "",
              createdAt: serverTimestamp()
            };
            const docRef = await addDoc(collection(db, "ot_records"), payload);
            await addDoc(collection(db, "audit_logs"), {
              actorEmail: state.user.email,
              actorName: state.user.name,
              action: "OT_CLAIM_SUBMIT",
              targetCollection: "ot_records",
              targetId: docRef.id,
              details: `Claimed -${hrsPerDay}h (${fd.get("dayType")}) on ${dateStr} for ${targetUser.name} [${status}]`,
              timestamp: serverTimestamp()
            });
            if (status === "APPROVED") {
              gcalEvents.push(buildOtClaimEvent({ id: docRef.id, ...payload }));
            }
          }
          if (gcalEvents.length) await tryAutoSyncShared?.(gcalEvents);
          close();
          showToast(`Claimed -${totalHrs}h across ${claimDates.length} day(s) (${status})!`, "success");
          await onOtChanged?.();
        } catch (err) {
          showToast(`Claim failed: ${err.message}`, "error");
          submitCoBtn.disabled = false;
          submitCoBtn.textContent = "Submit Comp-Off Claim";
        }
      });

      // Submit Leave / Unavailable
      lvForm.addEventListener("submit", async (e) => {
        e.preventDefault();
        const fd = new FormData(lvForm);
        const startDate = fd.get("startDate");
        const endDate = fd.get("endDate");
        if (endDate < startDate) return showToast("End Date cannot be earlier than Start Date.", "error");
        const targetEmail = fd.get("userEmail");
        const targetUser = state.employees.find(u => u.email === targetEmail) || state.user;

        const btn = document.getElementById("btn-submit-leave");
        btn.disabled = true;
        btn.textContent = "Saving...";
        try {
          const payload = {
            userEmail: targetEmail,
            userName: targetUser.name,
            startDate,
            endDate,
            type: fd.get("type"),
            note: fd.get("note").toString().trim(),
            createdBy: state.user.email,
            createdAt: serverTimestamp()
          };
          const ref = await addDoc(collection(db, "availability"), payload);
          await tryAutoSyncShared?.([buildAvailabilityEvent({ id: ref.id, ...payload })]);
          close();
          showToast(`Saved ${fd.get("type")} for ${targetUser.name}!`, "success");
          await onAvailabilityChanged?.();
        } catch (err) {
          showToast(`Error: ${err.message}`, "error");
          btn.disabled = false;
          btn.textContent = "Save Leave / Availability Notice";
        }
      });
    }
  });
}

// =========================================================================
// Main Workspace 3: OT & Time Off (Wallet + Searchable Ledger + Batch Approve)
// =========================================================================
export function renderOtPage(container, ctx) {
  const { state, showToast, tryAutoSyncShared, onOtChanged } = ctx;
  const isApprover = ["admin", "approver"].includes(state.user.role);
  const fullDayHrs = Number(state.settings.fullDayHours || 9.0);
  const halfDayHrs = Number(state.settings.halfDayHours || 4.0);
  const alertHrs = Number(state.settings.highBalanceAlertHrs || 45);

  const pendingCount = state.otRecords.filter(r => r.status === "PENDING").length;

  state.otUi = {
    viewScope: isApprover && pendingCount > 0 ? "pending" : "all", // "pending" | "mine" | "all"
    search: "",
    filterStatus: "ALL",
    filterType: "ALL",
    filterStaff: "ALL",
    filterMonth: "",
    ...(state.otUi || {})
  };
  const ui = state.otUi;

  const balances = computeBalances(state.employees, state.otRecords, fullDayHrs);
  const myBal = balances.get(state.user.email) || {
    opening: 0, earnedApproved: 0, earnedPending: 0,
    claimedApproved: 0, claimedPending: 0, balance: 0, availableToClaim: 0, equivDays: 0
  };
  const balPct = Math.min(100, Math.max(0, Math.round((myBal.balance / Math.max(alertHrs * 1.4, 60)) * 100)));

  const dayTypeLabel = (dt) => ({
    FULL: `Full Day (${fullDayHrs}h)`,
    HALF_AM: `Half Day AM (${halfDayHrs}h)`,
    HALF_PM: `Half Day PM (${halfDayHrs}h)`,
    CUSTOM: "Custom Hours"
  }[dt] || dt || "Claim");

  function statusBadge(status) {
    if (status === "APPROVED") return `<span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold bg-emerald-50 text-emerald-700 ring-1 ring-emerald-200/80"><span class="w-1.5 h-1.5 rounded-full bg-emerald-500"></span>Approved</span>`;
    if (status === "REJECTED") return `<span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold bg-rose-50 text-rose-700 ring-1 ring-rose-200/80"><span class="w-1.5 h-1.5 rounded-full bg-rose-500"></span>Rejected</span>`;
    return `<span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold bg-amber-50 text-amber-800 ring-1 ring-amber-200/80"><span class="w-1.5 h-1.5 rounded-full bg-amber-500"></span>Pending</span>`;
  }

  const q = (ui.search || "").trim().toLowerCase();
  const filteredRecords = state.otRecords.filter(r => {
    if (ui.viewScope === "pending" && r.status !== "PENDING") return false;
    if (ui.viewScope === "mine" && r.userEmail !== state.user.email) return false;
    if (ui.viewScope === "all" && ui.filterStatus !== "ALL" && r.status !== ui.filterStatus) return false;
    if (ui.filterType !== "ALL" && r.type !== ui.filterType) return false;
    if (ui.viewScope !== "mine" && ui.filterStaff !== "ALL" && r.userEmail !== ui.filterStaff) return false;
    if (ui.filterMonth && r.month !== ui.filterMonth) return false;
    if (q) {
      const hay = `${r.userName} ${r.date} ${r.category} ${r.ticketRef} ${r.reason} ${r.dayType}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  const visiblePendingIds = filteredRecords.filter(r => r.status === "PENDING").map(r => r.id);

  container.innerHTML = `
    <!-- Personal OT Wallet Ribbon -->
    <div class="grid grid-cols-2 lg:grid-cols-4 gap-3 sm:gap-4 mb-5">
      <div class="app-card p-4 sm:p-5">
        <div class="flex items-center justify-between text-[11px] font-bold uppercase tracking-wider text-slate-400">
          <span>My OT Balance</span>
          <span class="w-7 h-7 rounded-lg bg-indigo-50 text-indigo-600 flex items-center justify-center">${icon("wallet", "w-4 h-4")}</span>
        </div>
        <div class="text-2xl font-extrabold font-mono text-indigo-700 mt-1.5">${myBal.balance}h</div>
        <div class="text-xs text-slate-500 mt-0.5">${myBal.equivDays} days (at ${fullDayHrs}h/d)</div>
        <div class="w-full bg-slate-100 rounded-full h-1.5 mt-2.5 overflow-hidden">
          <div class="${myBal.balance >= alertHrs ? "bg-amber-500" : "bg-indigo-500"} h-1.5 rounded-full" style="width:${balPct}%"></div>
        </div>
      </div>

      <div class="app-card p-4 sm:p-5">
        <div class="flex items-center justify-between text-[11px] font-bold uppercase tracking-wider text-slate-400">
          <span>Approved Earned</span>
          <span class="w-7 h-7 rounded-lg bg-emerald-50 text-emerald-600 flex items-center justify-center">${icon("plus", "w-4 h-4")}</span>
        </div>
        <div class="text-2xl font-extrabold font-mono text-emerald-700 mt-1.5">+${round2(myBal.opening + myBal.earnedApproved)}h</div>
        <div class="text-xs text-slate-500 mt-0.5">Opening ${myBal.opening}h · Pending +${myBal.earnedPending}h</div>
      </div>

      <div class="app-card p-4 sm:p-5">
        <div class="flex items-center justify-between text-[11px] font-bold uppercase tracking-wider text-slate-400">
          <span>Approved Claimed</span>
          <span class="w-7 h-7 rounded-lg bg-rose-50 text-rose-600 flex items-center justify-center">${icon("minus", "w-4 h-4")}</span>
        </div>
        <div class="text-2xl font-extrabold font-mono text-slate-800 mt-1.5">-${myBal.claimedApproved}h</div>
        <div class="text-xs text-amber-700 mt-0.5">Pending claims: -${myBal.claimedPending}h</div>
      </div>

      <div class="app-card p-4 sm:p-5">
        <div class="flex items-center justify-between text-[11px] font-bold uppercase tracking-wider text-slate-400">
          <span>Claimable Now</span>
          <span class="w-7 h-7 rounded-lg bg-sky-50 text-sky-600 flex items-center justify-center">${icon("checkCircle", "w-4 h-4")}</span>
        </div>
        <div class="text-2xl font-extrabold font-mono ${myBal.availableToClaim < 0 ? "text-rose-600" : "text-slate-900"} mt-1.5">${myBal.availableToClaim}h</div>
        <div class="text-xs text-slate-500 mt-0.5">After pending claims</div>
      </div>
    </div>

    <!-- Action Bar + Scope Switcher -->
    <div class="app-card p-3.5 sm:p-4 mb-4 space-y-3">
      <div class="flex flex-wrap items-center justify-between gap-3">
        <div class="segmented-control">
          <button type="button" data-ot-scope="pending" class="segmented-btn ${ui.viewScope === "pending" ? "is-active" : ""}">
            <span>Pending</span>
            ${pendingCount > 0 ? `<span class="px-1.5 py-0.5 rounded-full bg-rose-500 text-white text-[10px] font-bold">${pendingCount}</span>` : ""}
          </button>
          <button type="button" data-ot-scope="mine" class="segmented-btn ${ui.viewScope === "mine" ? "is-active" : ""}">
            <span>My Records</span>
          </button>
          <button type="button" data-ot-scope="all" class="segmented-btn ${ui.viewScope === "all" ? "is-active" : ""}">
            <span>All Team</span>
          </button>
        </div>

        <div class="flex flex-wrap items-center gap-2">
          ${isApprover && visiblePendingIds.length > 1 ? `
            <button type="button" id="btn-approve-all-visible" class="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-emerald-50 hover:bg-emerald-100 border border-emerald-200 text-emerald-700 text-xs font-bold transition-colors">
              ${icon("check", "w-3.5 h-3.5")}<span>Approve All (${visiblePendingIds.length})</span>
            </button>` : ""}
          <button type="button" id="ot-page-log-btn" class="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-semibold shadow-sm transition-colors">
            ${icon("plus", "w-3.5 h-3.5")}<span>Log Earned OT</span>
          </button>
          <button type="button" id="ot-page-timeoff-btn" class="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold shadow-sm transition-colors">
            ${icon("palmTree", "w-3.5 h-3.5")}<span>Request Time Off</span>
          </button>
        </div>
      </div>

      <!-- Search & Filter Row -->
      <div class="flex flex-wrap items-center gap-2 pt-3 border-t border-slate-100 text-xs">
        <div class="relative flex-1 min-w-[200px]">
          <span class="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400">${icon("search", "w-3.5 h-3.5")}</span>
          <input id="f-search" type="text" value="${esc(ui.search)}" placeholder="Search staff, CHG ref, category, remarks..." class="w-full border border-slate-200 rounded-xl pl-8 pr-3 py-1.5 text-xs focus:outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-100" />
        </div>
        ${ui.viewScope === "all" ? `
          <select id="f-status" class="border border-slate-200 rounded-xl px-2.5 py-1.5 bg-white">
            <option value="ALL" ${ui.filterStatus === "ALL" ? "selected" : ""}>All Status</option>
            <option value="PENDING" ${ui.filterStatus === "PENDING" ? "selected" : ""}>Pending (${pendingCount})</option>
            <option value="APPROVED" ${ui.filterStatus === "APPROVED" ? "selected" : ""}>Approved</option>
            <option value="REJECTED" ${ui.filterStatus === "REJECTED" ? "selected" : ""}>Rejected</option>
          </select>` : ""}
        <select id="f-type" class="border border-slate-200 rounded-xl px-2.5 py-1.5 bg-white">
          <option value="ALL" ${ui.filterType === "ALL" ? "selected" : ""}>Earned + Claimed</option>
          <option value="EARN" ${ui.filterType === "EARN" ? "selected" : ""}>Earned OT Only</option>
          <option value="CLAIM" ${ui.filterType === "CLAIM" ? "selected" : ""}>Comp-Off Claims</option>
        </select>
        ${ui.viewScope !== "mine" ? `
          <select id="f-staff" class="border border-slate-200 rounded-xl px-2.5 py-1.5 bg-white">
            <option value="ALL" ${ui.filterStaff === "ALL" ? "selected" : ""}>All Staff</option>
            ${state.employees.map(e => `<option value="${esc(e.email)}" ${ui.filterStaff === e.email ? "selected" : ""}>${esc(e.name)}</option>`).join("")}
          </select>` : ""}
        <input id="f-month" type="month" value="${esc(ui.filterMonth)}" class="border border-slate-200 rounded-xl px-2.5 py-1.5 bg-white font-mono" />
        ${ui.search || ui.filterMonth || ui.filterStatus !== "ALL" || ui.filterType !== "ALL" || ui.filterStaff !== "ALL"
          ? `<button id="f-reset" class="px-2.5 py-1.5 bg-slate-100 hover:bg-slate-200 rounded-xl text-slate-700 font-semibold">Reset</button>`
          : ""}
        <span class="ml-auto text-slate-400 font-mono">${filteredRecords.length} record${filteredRecords.length === 1 ? "" : "s"}</span>
      </div>
    </div>

    <!-- Desktop Ledger Table -->
    <div class="hidden md:block app-card overflow-hidden">
      <div class="overflow-x-auto">
        <table class="w-full text-xs text-left min-w-[840px]">
          <thead class="bg-slate-50/90 text-slate-500 border-b border-slate-200">
            <tr>
              <th class="px-4 py-3 font-bold">Date</th>
              <th class="px-4 py-3 font-bold">Staff</th>
              <th class="px-4 py-3 font-bold">Type / Category</th>
              <th class="px-4 py-3 font-bold">Time &amp; Remarks</th>
              <th class="px-4 py-3 text-right font-bold">Hours</th>
              <th class="px-4 py-3 font-bold">Status</th>
              <th class="px-4 py-3 text-right font-bold">Actions</th>
            </tr>
          </thead>
          <tbody class="divide-y divide-slate-100">
            ${filteredRecords.length === 0
              ? `<tr><td colspan="7" class="px-4 py-12 text-center text-slate-400">No OT records match your filters.</td></tr>`
              : filteredRecords.map(r => {
                  const isEarn = r.type === "EARN";
                  const canDelete = isApprover || (r.userEmail === state.user.email && r.status === "PENDING");
                  const claimPillCls = r.dayType === "HALF_AM"
                    ? "bg-teal-50 text-teal-800 border border-teal-200"
                    : r.dayType === "HALF_PM"
                      ? "bg-cyan-50 text-cyan-800 border border-cyan-200"
                      : "bg-emerald-50 text-emerald-800 border border-emerald-200";
                  return `
                    <tr class="hover:bg-slate-50/80 transition-colors">
                      <td class="px-4 py-3 font-mono font-bold text-slate-800 whitespace-nowrap">${esc(r.date)}</td>
                      <td class="px-4 py-3 whitespace-nowrap">
                        <div class="flex items-center gap-2">
                          ${avatarBadge(r.userName, "xs")}
                          <span class="font-semibold text-slate-800">${esc(r.userName)}</span>
                        </div>
                      </td>
                      <td class="px-4 py-3">
                        <span class="px-2 py-0.5 rounded-md font-semibold text-[10px] ${isEarn ? "bg-indigo-50 text-indigo-700" : claimPillCls}">
                          ${isEarn ? esc(r.category || "EARN") : dayTypeLabel(r.dayType)}
                        </span>
                        ${r.ticketRef ? `<div class="font-mono text-[10px] text-slate-500 mt-0.5">${esc(r.ticketRef)}</div>` : ""}
                      </td>
                      <td class="px-4 py-3 text-slate-700 max-w-md">
                        ${r.startTime && r.endTime ? `<span class="font-mono text-[10px] bg-slate-100 text-slate-700 px-1.5 py-0.5 rounded mr-1.5">${esc(r.startTime)}–${esc(r.endTime)}</span>` : ""}
                        <span>${esc(r.reason || "")}</span>
                        ${r.rejectReason ? `<div class="text-rose-600 text-[11px] font-medium mt-0.5">Rejected: ${esc(r.rejectReason)}</div>` : ""}
                      </td>
                      <td class="px-4 py-3 text-right font-mono font-extrabold whitespace-nowrap ${isEarn ? "text-emerald-700" : "text-rose-600"}">
                        ${isEarn ? `+${r.hours}h` : `-${r.hours}h`}
                      </td>
                      <td class="px-4 py-3 whitespace-nowrap">
                        ${statusBadge(r.status)}
                        ${r.approvedByName ? `<div class="text-[10px] text-slate-400 mt-0.5">by ${esc(r.approvedByName)}</div>` : ""}
                      </td>
                      <td class="px-4 py-3 text-right whitespace-nowrap">
                        <div class="inline-flex items-center gap-1.5">
                          ${isApprover && r.status === "PENDING" ? `
                            <button data-approve="${r.id}" class="px-2.5 py-1 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white font-semibold transition-colors">Approve</button>
                            <button data-reject="${r.id}" class="px-2.5 py-1 rounded-lg bg-rose-50 hover:bg-rose-100 border border-rose-200 text-rose-700 font-semibold transition-colors">Reject</button>
                          ` : ""}
                          ${canDelete ? `<button data-delete-ot="${r.id}" class="p-1.5 rounded-lg text-slate-400 hover:text-rose-600 hover:bg-rose-50 transition-colors" title="Delete">${icon("trash", "w-3.5 h-3.5")}</button>` : ""}
                        </div>
                      </td>
                    </tr>`;
                }).join("")}
          </tbody>
        </table>
      </div>
    </div>

    <!-- Mobile Ledger Cards -->
    <div class="md:hidden space-y-2.5">
      ${filteredRecords.length === 0
        ? `<div class="app-card p-8 text-center text-xs text-slate-400">No OT records match your filters.</div>`
        : filteredRecords.map(r => {
            const isEarn = r.type === "EARN";
            const canDelete = isApprover || (r.userEmail === state.user.email && r.status === "PENDING");
            const claimPillCls = r.dayType === "HALF_AM"
              ? "bg-teal-50 text-teal-800 border border-teal-200"
              : r.dayType === "HALF_PM"
                ? "bg-cyan-50 text-cyan-800 border border-cyan-200"
                : "bg-emerald-50 text-emerald-800 border border-emerald-200";
            return `
              <div class="app-card p-3.5 space-y-2">
                <div class="flex items-start justify-between gap-2">
                  <div class="flex items-center gap-2 min-w-0">
                    ${avatarBadge(r.userName, "sm")}
                    <div class="min-w-0">
                      <div class="font-bold text-xs text-slate-900 truncate">${esc(r.userName)}</div>
                      <div class="text-[11px] font-mono text-slate-500">${esc(r.date)} ${r.startTime && r.endTime ? `· ${esc(r.startTime)}–${esc(r.endTime)}` : ""}</div>
                    </div>
                  </div>
                  <div class="text-right shrink-0">
                    <div class="font-mono font-extrabold text-sm ${isEarn ? "text-emerald-700" : "text-rose-600"}">${isEarn ? `+${r.hours}h` : `-${r.hours}h`}</div>
                    <div class="mt-0.5">${statusBadge(r.status)}</div>
                  </div>
                </div>
                <div class="text-xs text-slate-700">
                  <span class="px-1.5 py-0.5 rounded font-semibold text-[10px] mr-1 ${isEarn ? "bg-indigo-50 text-indigo-700" : claimPillCls}">${isEarn ? esc(r.category || "EARN") : dayTypeLabel(r.dayType)}</span>
                  <span>${esc(r.reason || "")}</span>
                </div>
                ${(isApprover && r.status === "PENDING") || canDelete ? `
                  <div class="flex items-center justify-end gap-2 pt-2 border-t border-slate-100 text-xs">
                    ${isApprover && r.status === "PENDING" ? `
                      <button data-approve="${r.id}" class="px-3 py-1.5 rounded-lg bg-emerald-600 text-white font-semibold">Approve</button>
                      <button data-reject="${r.id}" class="px-3 py-1.5 rounded-lg bg-rose-50 border border-rose-200 text-rose-700 font-semibold">Reject</button>
                    ` : ""}
                    ${canDelete ? `<button data-delete-ot="${r.id}" class="px-2.5 py-1.5 rounded-lg border border-slate-200 text-slate-500">Delete</button>` : ""}
                  </div>` : ""}
              </div>`;
          }).join("")}
    </div>
  `;

  // Wire Controls
  document.getElementById("ot-page-log-btn")?.addEventListener("click", () => openLogOtDrawer(ctx));
  document.getElementById("ot-page-timeoff-btn")?.addEventListener("click", () => openTimeOffDrawer(ctx, { mode: "compoff" }));

  container.querySelectorAll("[data-ot-scope]").forEach(btn => {
    btn.addEventListener("click", () => {
      ui.viewScope = btn.dataset.otScope;
      renderOtPage(container, ctx);
    });
  });

  const searchInp = document.getElementById("f-search");
  let searchTimer = null;
  searchInp?.addEventListener("input", () => {
    ui.search = searchInp.value;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      renderOtPage(container, ctx);
      const nextInp = document.getElementById("f-search");
      if (nextInp) { nextInp.focus(); nextInp.setSelectionRange(nextInp.value.length, nextInp.value.length); }
    }, 180);
  });

  document.getElementById("f-status")?.addEventListener("change", (e) => { ui.filterStatus = e.target.value; renderOtPage(container, ctx); });
  document.getElementById("f-type")?.addEventListener("change", (e) => { ui.filterType = e.target.value; renderOtPage(container, ctx); });
  document.getElementById("f-staff")?.addEventListener("change", (e) => { ui.filterStaff = e.target.value; renderOtPage(container, ctx); });
  document.getElementById("f-month")?.addEventListener("change", (e) => { ui.filterMonth = e.target.value; renderOtPage(container, ctx); });
  document.getElementById("f-reset")?.addEventListener("click", () => {
    ui.search = ""; ui.filterStatus = "ALL"; ui.filterType = "ALL"; ui.filterStaff = "ALL"; ui.filterMonth = "";
    renderOtPage(container, ctx);
  });

  // Batch Approve All Visible Pending
  document.getElementById("btn-approve-all-visible")?.addEventListener("click", async () => {
    const ok = await confirmModal({
      title: `Approve ${visiblePendingIds.length} Pending Requests?`,
      message: "All currently visible pending OT earn and comp-off claim requests will be approved immediately and logged to the Audit Log.",
      confirmText: `Approve All (${visiblePendingIds.length})`,
      tone: "emerald"
    });
    if (!ok) return;
    try {
      const gcalEvents = [];
      for (const id of visiblePendingIds) {
        const rec = state.otRecords.find(r => r.id === id);
        if (!rec) continue;
        await approveOrRejectRecord(rec, "APPROVED", state.user);
        if (rec.type === "CLAIM") gcalEvents.push(buildOtClaimEvent({ ...rec, status: "APPROVED" }));
      }
      if (gcalEvents.length) await tryAutoSyncShared?.(gcalEvents);
      showToast(`Approved ${visiblePendingIds.length} pending request(s)!`, "success");
      await onOtChanged();
    } catch (err) {
      showToast(`Batch approval error: ${err.message}`, "error");
    }
  });

  // Single Approve / Reject / Delete
  container.querySelectorAll("[data-approve]").forEach(btn => {
    btn.addEventListener("click", async () => {
      const rec = state.otRecords.find(r => r.id === btn.dataset.approve);
      if (!rec) return;
      try {
        await approveOrRejectRecord(rec, "APPROVED", state.user);
        if (rec.type === "CLAIM") await tryAutoSyncShared?.([buildOtClaimEvent({ ...rec, status: "APPROVED" })]);
        showToast(`Approved ${rec.userName}'s ${rec.hours}h ${rec.type}!`, "success");
        await onOtChanged();
      } catch (err) {
        showToast(`Approval failed: ${err.message}`, "error");
      }
    });
  });

  container.querySelectorAll("[data-reject]").forEach(btn => {
    btn.addEventListener("click", async () => {
      const rec = state.otRecords.find(r => r.id === btn.dataset.reject);
      if (!rec) return;
      const reason = await rejectModal({
        title: `Reject ${rec.userName}'s Request`,
        subtitle: `${rec.type === "EARN" ? `+${rec.hours}h` : `-${rec.hours}h`} on ${rec.date} · ${rec.category || rec.dayType}`
      });
      if (reason === null) return;
      try {
        await approveOrRejectRecord(rec, "REJECTED", state.user, reason);
        if (rec.type === "CLAIM") await tryAutoSyncShared?.([buildOtClaimEvent(rec, true)]);
        showToast(`Rejected ${rec.userName}'s entry.`, "info");
        await onOtChanged();
      } catch (err) {
        showToast(`Reject failed: ${err.message}`, "error");
      }
    });
  });

  container.querySelectorAll("[data-delete-ot]").forEach(btn => {
    btn.addEventListener("click", async () => {
      const rec = state.otRecords.find(r => r.id === btn.dataset.deleteOt);
      if (!rec) return;
      const ok = await confirmModal({
        title: "Delete OT Record",
        message: `Permanently delete ${rec.userName}'s ${rec.type} (${rec.hours}h on ${rec.date})? This action is recorded in the Audit Log.`,
        confirmText: "Delete Record",
        tone: "danger"
      });
      if (!ok) return;
      try {
        await deleteDoc(doc(db, "ot_records", rec.id));
        await addDoc(collection(db, "audit_logs"), {
          actorEmail: state.user.email,
          actorName: state.user.name,
          action: "OT_DELETE",
          targetCollection: "ot_records",
          targetId: rec.id,
          details: `Deleted ${rec.type} (${rec.hours}h on ${rec.date}) for ${rec.userName}`,
          timestamp: serverTimestamp()
        });
        if (rec.type === "CLAIM") await tryAutoSyncShared?.([buildOtClaimEvent(rec, true)]);
        showToast("Record deleted", "info");
        await onOtChanged();
      } catch (err) {
        showToast(`Delete failed: ${err.message}`, "error");
      }
    });
  });
}
