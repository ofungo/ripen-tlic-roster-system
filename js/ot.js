import {
  collection, doc, getDocs, addDoc, updateDoc, deleteDoc, serverTimestamp
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";
import { db } from "./firebase-config.js";
import { esc } from "./roster.js";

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

function addOneDay(dateStr) {
  const [y, m, d] = dateStr.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + 1));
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

/**
 * Calculates non-office hours for a given date & time range.
 * Handles cross-midnight shifts (e.g. 20:00 -> 07:30) and automatically
 * subtracts office-hour overlap (default 09:00-18:00) only on Mon-Fri non-PH days.
 */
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
  // Day 1 overlap
  if (isRegularWorkday(dateStr, holidays)) {
    officeOverlap += overlapMinutes(s, e, offStart, offEnd);
  }
  // Day 2 overlap (if overnight shift spills into next morning's office hours)
  if (crossesMidnight) {
    const nextDate = addOneDay(dateStr);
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
    const at = a.createdAt?.seconds || 0;
    const bt = b.createdAt?.seconds || 0;
    return bt - at;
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

export function renderOtPage(container, ctx) {
  const { state, showToast, getHKToday, onOtChanged } = ctx;
  const isApprover = ["admin", "approver"].includes(state.user.role);
  const fullDayHrs = Number(state.settings.fullDayHours || 9.0);
  const halfDayHrs = Number(state.settings.halfDayHours || 4.0);
  const todayStr = getHKToday();
  const activeStaff = state.employees.filter(e => e.active);

  if (!state.otUi) {
    state.otUi = {
      activeTab: "earn",
      prefillDate: todayStr,
      filterStatus: "ALL",
      filterType: "ALL",
      filterStaff: "ALL",
      filterMonth: ""
    };
  }

  const ui = state.otUi;
  const balances = computeBalances(state.employees, state.otRecords, fullDayHrs);
  const myBal = balances.get(state.user.email) || {
    opening: 0, earnedApproved: 0, earnedPending: 0,
    claimedApproved: 0, claimedPending: 0, balance: 0, availableToClaim: 0, equivDays: 0
  };
  const pendingCount = state.otRecords.filter(r => r.status === "PENDING").length;

  function statusBadge(status) {
    if (status === "APPROVED") return `<span class="px-2 py-0.5 rounded-full text-[11px] font-semibold bg-emerald-100 text-emerald-800">Approved</span>`;
    if (status === "REJECTED") return `<span class="px-2 py-0.5 rounded-full text-[11px] font-semibold bg-rose-100 text-rose-800">Rejected</span>`;
    return `<span class="px-2 py-0.5 rounded-full text-[11px] font-semibold bg-amber-100 text-amber-800">Pending</span>`;
  }

  // Filter ledger rows
  const filteredRecords = state.otRecords.filter(r => {
    if (ui.filterStatus !== "ALL" && r.status !== ui.filterStatus) return false;
    if (ui.filterType !== "ALL" && r.type !== ui.filterType) return false;
    if (ui.filterStaff !== "ALL" && r.userEmail !== ui.filterStaff) return false;
    if (ui.filterMonth && r.month !== ui.filterMonth) return false;
    return true;
  });

  const dayTypeLabel = (dt) => ({
    FULL: `Full Day (${fullDayHrs}h)`,
    HALF_AM: `Half Day AM (${halfDayHrs}h)`,
    HALF_PM: `Half Day PM (${halfDayHrs}h)`,
    CUSTOM: "Custom Hours"
  }[dt] || dt || "Claim");

  // --- Render Shell ---
  container.innerHTML = `
    <!-- Personal OT Balance Strip -->
    <div class="grid grid-cols-2 md:grid-cols-4 gap-3 mb-5">
      <div class="bg-white rounded-xl border border-slate-200 p-4">
        <div class="text-[11px] font-semibold text-slate-500 uppercase">My Available Balance</div>
        <div class="text-2xl font-bold text-indigo-700 mt-1">${myBal.balance}h</div>
        <div class="text-xs text-slate-500">${myBal.equivDays} days (at ${fullDayHrs}h/day)</div>
      </div>
      <div class="bg-white rounded-xl border border-slate-200 p-4">
        <div class="text-[11px] font-semibold text-slate-500 uppercase">Approved Earned</div>
        <div class="text-2xl font-bold text-emerald-700 mt-1">+${round2(myBal.opening + myBal.earnedApproved)}h</div>
        <div class="text-xs text-slate-500">Opening: ${myBal.opening}h · Pending: +${myBal.earnedPending}h</div>
      </div>
      <div class="bg-white rounded-xl border border-slate-200 p-4">
        <div class="text-[11px] font-semibold text-slate-500 uppercase">Approved Claimed</div>
        <div class="text-2xl font-bold text-slate-800 mt-1">-${myBal.claimedApproved}h</div>
        <div class="text-xs text-amber-700">Pending claims: -${myBal.claimedPending}h</div>
      </div>
      <div class="bg-white rounded-xl border border-slate-200 p-4">
        <div class="text-[11px] font-semibold text-slate-500 uppercase">Claimable Right Now</div>
        <div class="text-2xl font-bold ${myBal.availableToClaim < 0 ? "text-rose-600" : "text-slate-800"} mt-1">${myBal.availableToClaim}h</div>
        <div class="text-xs text-slate-500">After pending claims</div>
      </div>
    </div>

    <!-- Tab Selector -->
    <div class="flex flex-wrap gap-2 mb-4 border-b border-slate-200 pb-3">
      <button data-ot-tab="earn" class="px-4 py-2 rounded-lg text-sm font-semibold ${ui.activeTab === "earn" ? "bg-indigo-600 text-white" : "bg-white border border-slate-200 text-slate-700 hover:bg-slate-50"}">
        + Log Earned OT
      </button>
      <button data-ot-tab="claim" class="px-4 py-2 rounded-lg text-sm font-semibold ${ui.activeTab === "claim" ? "bg-emerald-600 text-white" : "bg-white border border-slate-200 text-slate-700 hover:bg-slate-50"}">
        − Claim / Consume OT
      </button>
      <button data-ot-tab="ledger" class="px-4 py-2 rounded-lg text-sm font-semibold flex items-center gap-2 ${ui.activeTab === "ledger" ? "bg-slate-900 text-white" : "bg-white border border-slate-200 text-slate-700 hover:bg-slate-50"}">
        <span>Approvals & Ledger</span>
        ${pendingCount > 0 ? `<span class="px-2 py-0.5 rounded-full text-xs font-bold bg-rose-500 text-white">${pendingCount}</span>` : ""}
      </button>
    </div>

    <!-- Tab Body -->
    <div id="ot-tab-body"></div>
  `;

  // Wire tabs
  container.querySelectorAll("[data-ot-tab]").forEach(btn => {
    btn.addEventListener("click", () => {
      ui.activeTab = btn.dataset.otTab;
      renderOtPage(container, ctx);
    });
  });

  const body = document.getElementById("ot-tab-body");

  // =========================================================================
  // TAB 1: LOG EARNED OT
  // =========================================================================
  if (ui.activeTab === "earn") {
    const presetButtons = state.shifts.length
      ? state.shifts
      : [
          { code: "UAT", name: "UAT Only", startTime: "16:30", endTime: "22:00", defaultOtHrs: 2.5 },
          { code: "PRD-WKD", name: "UAT + PROD (Wkd)", startTime: "16:30", endTime: "04:00", defaultOtHrs: 3.0 },
          { code: "PRD-SAT", name: "Sat PROD", startTime: "20:00", endTime: "04:00", defaultOtHrs: 8.0 },
          { code: "ME", name: "Month-End", startTime: "20:00", endTime: "07:00", defaultOtHrs: 11.0 }
        ];

    body.innerHTML = `
      <div class="bg-white rounded-xl border border-slate-200 p-6 max-w-3xl">
        <div class="mb-5">
          <div class="text-xs font-bold uppercase tracking-wider text-slate-500 mb-2">Quick TWS Batch Presets (Operators)</div>
          <div class="flex flex-wrap gap-2">
            ${presetButtons.map(p => `
              <button type="button" data-preset-code="${esc(p.code)}" data-preset-start="${esc(p.startTime)}" data-preset-end="${esc(p.endTime)}" data-preset-hrs="${p.defaultOtHrs}" data-preset-name="${esc(p.name)}"
                class="px-3 py-1.5 rounded-lg border border-indigo-200 bg-indigo-50 hover:bg-indigo-100 text-indigo-800 text-xs font-semibold">
                ${esc(p.code)}: ${p.defaultOtHrs}h (${esc(p.startTime)}–${esc(p.endTime)})
              </button>
            `).join("")}
          </div>
        </div>

        <form id="earn-ot-form" class="space-y-4 text-sm">
          <div class="grid grid-cols-1 md:grid-cols-3 gap-4">
            <div>
              <label class="block text-xs font-semibold text-slate-600 mb-1">Staff Member</label>
              ${isApprover
                ? `<select name="userEmail" class="w-full border rounded-lg px-3 py-2">
                    ${activeStaff.map(e => `<option value="${esc(e.email)}" ${e.email === state.user.email ? "selected" : ""}>${esc(e.name)}</option>`).join("")}
                  </select>`
                : `<input type="hidden" name="userEmail" value="${esc(state.user.email)}" />
                   <input type="text" disabled value="${esc(state.user.name)}" class="w-full border rounded-lg px-3 py-2 bg-slate-50" />`}
            </div>
            <div>
              <label class="block text-xs font-semibold text-slate-600 mb-1">Date Worked</label>
              <input id="earn-date" name="date" type="date" required value="${esc(ui.prefillDate || todayStr)}" class="w-full border rounded-lg px-3 py-2" />
            </div>
            <div>
              <label class="block text-xs font-semibold text-slate-600 mb-1">Category</label>
              <select id="earn-category" name="category" class="w-full border rounded-lg px-3 py-2">
                ${OT_CATEGORIES.map(c => `<option value="${esc(c)}">${esc(c)}</option>`).join("")}
              </select>
            </div>
          </div>

          <!-- Overnight Non-Office Time Calculator -->
          <div class="bg-slate-50 border border-slate-200 rounded-xl p-4">
            <div class="flex items-center justify-between mb-2">
              <span class="text-xs font-bold text-slate-700">Non-Office Hour Calculator (Office: ${esc(state.settings.officeStart)}–${esc(state.settings.officeEnd)})</span>
              <span id="calc-hint" class="text-xs text-indigo-700 font-medium">Enter start & end time to auto-calculate</span>
            </div>
            <div class="grid grid-cols-1 md:grid-cols-4 gap-3">
              <div>
                <label class="block text-[11px] font-semibold text-slate-500 mb-1">Start Time</label>
                <input id="earn-start" name="startTime" type="time" class="w-full border rounded-lg px-3 py-2 bg-white" />
              </div>
              <div>
                <label class="block text-[11px] font-semibold text-slate-500 mb-1">End Time (supports next-day)</label>
                <input id="earn-end" name="endTime" type="time" class="w-full border rounded-lg px-3 py-2 bg-white" />
              </div>
              <div>
                <label class="block text-[11px] font-semibold text-slate-500 mb-1">OT Hours (Editable) *</label>
                <input id="earn-hours" name="hours" type="number" step="0.5" min="0.5" max="24" required placeholder="e.g. 3.0" class="w-full border border-indigo-300 rounded-lg px-3 py-2 bg-white font-bold text-indigo-800" />
              </div>
              <div class="flex items-end">
                <button type="button" id="btn-calc-hours" class="w-full py-2 px-3 rounded-lg bg-slate-800 hover:bg-slate-700 text-white text-xs font-semibold">
                  Auto-Calculate
                </button>
              </div>
            </div>
          </div>

          <div class="grid grid-cols-1 md:grid-cols-3 gap-4">
            <div>
              <label class="block text-xs font-semibold text-slate-600 mb-1">Ticket / CHG Ref (Optional)</label>
              <input name="ticketRef" type="text" placeholder="e.g. CHG-100200035" class="w-full border rounded-lg px-3 py-2" />
            </div>
            <div class="md:col-span-2">
              <label class="block text-xs font-semibold text-slate-600 mb-1">Task Description / Remarks *</label>
              <input id="earn-reason" name="reason" type="text" required placeholder="e.g. TWS PROD batch run / IBM HTTP Cert replacement" class="w-full border rounded-lg px-3 py-2" />
            </div>
          </div>

          <div class="flex flex-wrap items-center justify-between gap-3 pt-2">
            ${isApprover
              ? `<label class="inline-flex items-center gap-2 text-xs font-semibold text-emerald-700 cursor-pointer">
                  <input type="checkbox" name="autoApprove" checked class="rounded" /> Approve immediately (Approver privilege)
                </label>`
              : `<span class="text-xs text-slate-500">Submitted records require Approver sign-off before adding to Claimable Balance.</span>`}
            <button type="submit" class="px-5 py-2.5 bg-indigo-600 hover:bg-indigo-700 text-white font-semibold rounded-lg text-sm">
              Submit Earned OT
            </button>
          </div>
        </form>
      </div>
    `;

    const dateEl = document.getElementById("earn-date");
    const startEl = document.getElementById("earn-start");
    const endEl = document.getElementById("earn-end");
    const hrsEl = document.getElementById("earn-hours");
    const catEl = document.getElementById("earn-category");
    const reasonEl = document.getElementById("earn-reason");
    const hintEl = document.getElementById("calc-hint");

    function runCalc() {
      const res = calculateNonOfficeHours(dateEl.value, startEl.value, endEl.value, state.settings, state.holidays);
      if (!res) return;
      hrsEl.value = res.nonOfficeHrs;
      const ph = state.holidays[dateEl.value];
      hintEl.textContent = `${res.crossesMidnight ? "Overnight (+1 day) · " : ""}Total ${res.totalHrs}h − Office ${res.officeOverlapHrs}h = ${res.nonOfficeHrs}h OT${ph ? ` (HK PH: ${ph.nameEn})` : ""}`;
    }

    document.getElementById("btn-calc-hours").addEventListener("click", runCalc);
    startEl.addEventListener("change", () => { if (endEl.value) runCalc(); });
    endEl.addEventListener("change", () => { if (startEl.value) runCalc(); });
    dateEl.addEventListener("change", () => { if (startEl.value && endEl.value) runCalc(); });

    // Quick Batch Presets
    body.querySelectorAll("[data-preset-code]").forEach(btn => {
      btn.addEventListener("click", () => {
        catEl.value = "TWS Batch";
        startEl.value = btn.dataset.presetStart;
        endEl.value = btn.dataset.presetEnd;
        hrsEl.value = btn.dataset.presetHrs;
        if (!reasonEl.value) reasonEl.value = `${btn.dataset.presetName} (${btn.dataset.presetCode})`;
        hintEl.textContent = `Preset applied: ${btn.dataset.presetCode} = ${btn.dataset.presetHrs}h OT (editable)`;
      });
    });

    document.getElementById("earn-ot-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      const fd = new FormData(e.target);
      const targetEmail = fd.get("userEmail");
      const targetUser = state.employees.find(u => u.email === targetEmail) || state.user;
      const dateStr = fd.get("date");
      const hours = round2(parseFloat(fd.get("hours")));
      if (!hours || hours <= 0) return showToast("Please enter valid OT hours > 0.", "error");

      const status = isApprover && fd.get("autoApprove") === "on" ? "APPROVED" : "PENDING";

      try {
        const docRef = await addDoc(collection(db, "ot_records"), {
          userEmail: targetEmail,
          userName: targetUser.name,
          date: dateStr,
          month: dateStr.slice(0, 7),
          type: "EARN",
          category: fd.get("category"),
          ticketRef: fd.get("ticketRef").toString().trim(),
          startTime: fd.get("startTime") || "",
          endTime: fd.get("endTime") || "",
          hours,
          reason: fd.get("reason").toString().trim(),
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
          details: `Logged +${hours}h (${fd.get("category")}) on ${dateStr} for ${targetUser.name} [${status}]`,
          timestamp: serverTimestamp()
        });

        showToast(`Logged +${hours}h OT for ${targetUser.name} (${status})!`, "success");
        ui.activeTab = "ledger";
        await onOtChanged();
      } catch (err) {
        showToast(`Submit failed: ${err.message}`, "error");
      }
    });
  }

  // =========================================================================
  // TAB 2: CLAIM / CONSUME OT (1-to-1 Date Linked + Balance Validation)
  // =========================================================================
  if (ui.activeTab === "claim") {
    body.innerHTML = `
      <div class="bg-white rounded-xl border border-slate-200 p-6 max-w-2xl">
        <div class="mb-4 p-3 rounded-lg bg-emerald-50 border border-emerald-200 text-xs text-emerald-900">
          Every OT consumption entry is permanently linked <b>1-to-1 to its claim date</b>.
          Policy: Full Day = <b>${fullDayHrs}h</b> (incl. 1h lunch) · Half Day = <b>${halfDayHrs}h</b>.
        </div>

        <form id="claim-ot-form" class="space-y-4 text-sm">
          <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div>
              <label class="block text-xs font-semibold text-slate-600 mb-1">Staff Member</label>
              ${isApprover
                ? `<select id="claim-user" name="userEmail" class="w-full border rounded-lg px-3 py-2">
                    ${activeStaff.map(e => {
                      const b = balances.get(e.email)?.availableToClaim ?? 0;
                      return `<option value="${esc(e.email)}" ${e.email === state.user.email ? "selected" : ""}>${esc(e.name)} (Avail: ${b}h)</option>`;
                    }).join("")}
                  </select>`
                : `<input id="claim-user" type="hidden" name="userEmail" value="${esc(state.user.email)}" />
                   <input type="text" disabled value="${esc(state.user.name)} (Avail: ${myBal.availableToClaim}h)" class="w-full border rounded-lg px-3 py-2 bg-slate-50" />`}
            </div>
            <div>
              <label class="block text-xs font-semibold text-slate-600 mb-1">Claim Date (Day Off) *</label>
              <input id="claim-date" name="date" type="date" required value="${esc(ui.prefillDate || todayStr)}" class="w-full border rounded-lg px-3 py-2" />
            </div>
          </div>

          <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div>
              <label class="block text-xs font-semibold text-slate-600 mb-1">Duration Type</label>
              <select id="claim-daytype" name="dayType" class="w-full border rounded-lg px-3 py-2">
                <option value="FULL">Full Day (${fullDayHrs} hrs)</option>
                <option value="HALF_AM">Half Day — AM (${halfDayHrs} hrs)</option>
                <option value="HALF_PM">Half Day — PM (${halfDayHrs} hrs)</option>
                <option value="CUSTOM">Custom Hours</option>
              </select>
            </div>
            <div>
              <label class="block text-xs font-semibold text-slate-600 mb-1">Hours to Deduct *</label>
              <input id="claim-hours" name="hours" type="number" step="0.5" min="0.5" max="24" required value="${fullDayHrs}" class="w-full border border-emerald-300 rounded-lg px-3 py-2 font-bold text-emerald-800" />
            </div>
          </div>

          <div id="claim-bal-preview" class="p-3 rounded-lg bg-slate-50 border border-slate-200 text-xs text-slate-700"></div>

          <div>
            <label class="block text-xs font-semibold text-slate-600 mb-1">Remarks (Optional)</label>
            <input name="reason" type="text" placeholder="e.g. Comp-off after weekend DR drill" class="w-full border rounded-lg px-3 py-2" />
          </div>

          <div class="flex flex-wrap items-center justify-between gap-3 pt-2">
            ${isApprover
              ? `<label class="inline-flex items-center gap-2 text-xs font-semibold text-emerald-700 cursor-pointer">
                  <input type="checkbox" name="autoApprove" checked class="rounded" /> Approve immediately (also blocks Roster & Calendar)
                </label>`
              : `<span class="text-xs text-slate-500">Once approved, this date automatically appears on the Team Calendar & Roster.</span>`}
            <button type="submit" id="btn-submit-claim" class="px-5 py-2.5 bg-emerald-600 hover:bg-emerald-700 text-white font-semibold rounded-lg text-sm">
              Submit OT Claim
            </button>
          </div>
        </form>
      </div>
    `;

    const userEl = document.getElementById("claim-user");
    const dayTypeEl = document.getElementById("claim-daytype");
    const hrsEl = document.getElementById("claim-hours");
    const previewEl = document.getElementById("claim-bal-preview");
    const submitBtn = document.getElementById("btn-submit-claim");

    function updateClaimPreview() {
      const email = userEl.value;
      const b = balances.get(email) || { availableToClaim: 0 };
      const hrs = parseFloat(hrsEl.value) || 0;
      const after = round2(b.availableToClaim - hrs);
      const ok = hrs > 0 && after >= 0;

      previewEl.className = ok
        ? "p-3 rounded-lg bg-slate-50 border border-slate-200 text-xs text-slate-700"
        : "p-3 rounded-lg bg-rose-50 border border-rose-300 text-xs text-rose-800 font-semibold";
      previewEl.innerHTML = ok
        ? `Available Balance: <b>${b.availableToClaim}h</b> − Claim: <b>${hrs}h</b> = Remaining: <b>${after}h</b> (${round2(after / fullDayHrs)} days)`
        : `⚠ Insufficient OT Balance! Available: ${b.availableToClaim}h, trying to claim ${hrs}h (short by ${Math.abs(after)}h).`;
      submitBtn.disabled = !ok;
      submitBtn.classList.toggle("opacity-50", !ok);
    }

    dayTypeEl.addEventListener("change", () => {
      if (dayTypeEl.value === "FULL") hrsEl.value = fullDayHrs;
      else if (dayTypeEl.value === "HALF_AM" || dayTypeEl.value === "HALF_PM") hrsEl.value = halfDayHrs;
      updateClaimPreview();
    });
    userEl.addEventListener("change", updateClaimPreview);
    hrsEl.addEventListener("input", updateClaimPreview);
    updateClaimPreview();

    document.getElementById("claim-ot-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      const fd = new FormData(e.target);
      const targetEmail = fd.get("userEmail");
      const targetUser = state.employees.find(u => u.email === targetEmail) || state.user;
      const dateStr = fd.get("date");
      const hours = round2(parseFloat(fd.get("hours")));
      const avail = balances.get(targetEmail)?.availableToClaim ?? 0;

      if (hours <= 0 || hours > avail) {
        return showToast(`Insufficient balance (Available: ${avail}h).`, "error");
      }

      const status = isApprover && fd.get("autoApprove") === "on" ? "APPROVED" : "PENDING";

      try {
        const docRef = await addDoc(collection(db, "ot_records"), {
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
          hours,
          reason: fd.get("reason").toString().trim() || dayTypeLabel(fd.get("dayType")),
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
          action: "OT_CLAIM_SUBMIT",
          targetCollection: "ot_records",
          targetId: docRef.id,
          details: `Claimed -${hours}h (${fd.get("dayType")}) on ${dateStr} for ${targetUser.name} [${status}]`,
          timestamp: serverTimestamp()
        });

        showToast(`Claimed -${hours}h on ${dateStr} (${status})!`, "success");
        ui.activeTab = "ledger";
        await onOtChanged();
      } catch (err) {
        showToast(`Claim failed: ${err.message}`, "error");
      }
    });
  }

  // =========================================================================
  // TAB 3: APPROVALS & FULL TRANSACTION LEDGER
  // =========================================================================
  if (ui.activeTab === "ledger") {
    body.innerHTML = `
      <!-- Filter Bar -->
      <div class="bg-white rounded-xl border border-slate-200 p-4 mb-4 flex flex-wrap items-center gap-3 text-xs">
        <select id="f-status" class="border rounded-lg px-2.5 py-1.5">
          <option value="ALL" ${ui.filterStatus === "ALL" ? "selected" : ""}>All Status</option>
          <option value="PENDING" ${ui.filterStatus === "PENDING" ? "selected" : ""}>Pending (${pendingCount})</option>
          <option value="APPROVED" ${ui.filterStatus === "APPROVED" ? "selected" : ""}>Approved</option>
          <option value="REJECTED" ${ui.filterStatus === "REJECTED" ? "selected" : ""}>Rejected</option>
        </select>
        <select id="f-type" class="border rounded-lg px-2.5 py-1.5">
          <option value="ALL" ${ui.filterType === "ALL" ? "selected" : ""}>Earned + Claimed</option>
          <option value="EARN" ${ui.filterType === "EARN" ? "selected" : ""}>Earned OT Only</option>
          <option value="CLAIM" ${ui.filterType === "CLAIM" ? "selected" : ""}>Claimed OT Only</option>
        </select>
        <select id="f-staff" class="border rounded-lg px-2.5 py-1.5">
          <option value="ALL" ${ui.filterStaff === "ALL" ? "selected" : ""}>All Staff</option>
          ${state.employees.map(e => `<option value="${esc(e.email)}" ${ui.filterStaff === e.email ? "selected" : ""}>${esc(e.name)}</option>`).join("")}
        </select>
        <input id="f-month" type="month" value="${esc(ui.filterMonth)}" class="border rounded-lg px-2.5 py-1.5" />
        ${ui.filterMonth || ui.filterStatus !== "ALL" || ui.filterType !== "ALL" || ui.filterStaff !== "ALL"
          ? `<button id="f-reset" class="px-2.5 py-1.5 bg-slate-100 hover:bg-slate-200 rounded-lg text-slate-700 font-medium">Reset</button>`
          : ""}
        <span class="ml-auto text-slate-500">${filteredRecords.length} record(s)</span>
      </div>

      <!-- Ledger Table -->
      <div class="bg-white rounded-xl border border-slate-200 overflow-x-auto">
        <table class="w-full text-xs text-left min-w-[860px]">
          <thead class="bg-slate-50 text-slate-600 border-b">
            <tr>
              <th class="px-3 py-2.5">Date</th>
              <th class="px-3 py-2.5">Staff</th>
              <th class="px-3 py-2.5">Type / Category</th>
              <th class="px-3 py-2.5">Time / Details</th>
              <th class="px-3 py-2.5 text-right">Hours</th>
              <th class="px-3 py-2.5">Status</th>
              <th class="px-3 py-2.5 text-right">Actions</th>
            </tr>
          </thead>
          <tbody class="divide-y divide-slate-100">
            ${filteredRecords.length === 0
              ? `<tr><td colspan="7" class="px-4 py-8 text-center text-slate-400">No OT records match the selected filters.</td></tr>`
              : filteredRecords.map(r => {
                  const isEarn = r.type === "EARN";
                  const canDelete = isApprover || (r.userEmail === state.user.email && r.status === "PENDING");
                  return `
                    <tr class="hover:bg-slate-50">
                      <td class="px-3 py-2.5 font-mono font-semibold text-slate-800 whitespace-nowrap">${esc(r.date)}</td>
                      <td class="px-3 py-2.5 font-medium text-slate-800">${esc(r.userName)}</td>
                      <td class="px-3 py-2.5">
                        <span class="px-1.5 py-0.5 rounded font-semibold text-[10px] ${isEarn ? "bg-indigo-50 text-indigo-700" : "bg-emerald-50 text-emerald-700"}">
                          ${isEarn ? esc(r.category || "EARN") : dayTypeLabel(r.dayType)}
                        </span>
                        ${r.ticketRef ? `<div class="font-mono text-[10px] text-slate-500 mt-0.5">${esc(r.ticketRef)}</div>` : ""}
                      </td>
                      <td class="px-3 py-2.5 text-slate-700">
                        ${r.startTime && r.endTime ? `<span class="font-mono text-[11px] bg-slate-100 px-1.5 py-0.5 rounded mr-1">${esc(r.startTime)}–${esc(r.endTime)}</span>` : ""}
                        <span>${esc(r.reason || "")}</span>
                        ${r.rejectReason ? `<div class="text-rose-600 text-[11px] mt-0.5">Rejected: ${esc(r.rejectReason)}</div>` : ""}
                      </td>
                      <td class="px-3 py-2.5 text-right font-mono font-bold whitespace-nowrap ${isEarn ? "text-emerald-700" : "text-rose-700"}">
                        ${isEarn ? `+${r.hours}h` : `-${r.hours}h`}
                      </td>
                      <td class="px-3 py-2.5 whitespace-nowrap">
                        ${statusBadge(r.status)}
                        ${r.approvedByName ? `<div class="text-[10px] text-slate-400 mt-0.5">by ${esc(r.approvedByName)}</div>` : ""}
                      </td>
                      <td class="px-3 py-2.5 text-right whitespace-nowrap space-x-1">
                        ${isApprover && r.status === "PENDING" ? `
                          <button data-approve="${r.id}" class="px-2 py-1 rounded bg-emerald-600 hover:bg-emerald-700 text-white font-semibold">Approve</button>
                          <button data-reject="${r.id}" class="px-2 py-1 rounded bg-rose-600 hover:bg-rose-700 text-white font-semibold">Reject</button>
                        ` : ""}
                        ${canDelete ? `<button data-delete-ot="${r.id}" class="px-2 py-1 rounded border border-slate-200 hover:bg-rose-50 hover:text-rose-700 text-slate-500">Delete</button>` : ""}
                      </td>
                    </tr>`;
                }).join("")}
          </tbody>
        </table>
      </div>
    `;

    // Wire filters
    document.getElementById("f-status").addEventListener("change", (e) => { ui.filterStatus = e.target.value; renderOtPage(container, ctx); });
    document.getElementById("f-type").addEventListener("change", (e) => { ui.filterType = e.target.value; renderOtPage(container, ctx); });
    document.getElementById("f-staff").addEventListener("change", (e) => { ui.filterStaff = e.target.value; renderOtPage(container, ctx); });
    document.getElementById("f-month").addEventListener("change", (e) => { ui.filterMonth = e.target.value; renderOtPage(container, ctx); });
    document.getElementById("f-reset")?.addEventListener("click", () => {
      ui.filterStatus = "ALL"; ui.filterType = "ALL"; ui.filterStaff = "ALL"; ui.filterMonth = "";
      renderOtPage(container, ctx);
    });

    // Wire Approve / Reject / Delete
    body.querySelectorAll("[data-approve]").forEach(btn => {
      btn.addEventListener("click", async () => {
        const rec = state.otRecords.find(r => r.id === btn.dataset.approve);
        if (!rec) return;
        try {
          await approveOrRejectRecord(rec, "APPROVED", state.user);
          showToast(`Approved ${rec.userName}'s ${rec.hours}h ${rec.type}!`, "success");
          await onOtChanged();
        } catch (err) {
          showToast(`Approval failed: ${err.message}`, "error");
        }
      });
    });

    body.querySelectorAll("[data-reject]").forEach(btn => {
      btn.addEventListener("click", async () => {
        const rec = state.otRecords.find(r => r.id === btn.dataset.reject);
        if (!rec) return;
        const reason = prompt("Reason for rejection (optional):") ?? "";
        try {
          await approveOrRejectRecord(rec, "REJECTED", state.user, reason.trim());
          showToast(`Rejected ${rec.userName}'s entry.`, "info");
          await onOtChanged();
        } catch (err) {
          showToast(`Reject failed: ${err.message}`, "error");
        }
      });
    });

    body.querySelectorAll("[data-delete-ot]").forEach(btn => {
      btn.addEventListener("click", async () => {
        const rec = state.otRecords.find(r => r.id === btn.dataset.deleteOt);
        if (!rec || !confirm(`Delete ${rec.userName}'s ${rec.type} (${rec.hours}h on ${rec.date})?`)) return;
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
          showToast("Record deleted", "info");
          await onOtChanged();
        } catch (err) {
          showToast(`Delete failed: ${err.message}`, "error");
        }
      });
    });
  }
}
