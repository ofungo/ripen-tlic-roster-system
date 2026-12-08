import {
  collection, doc, getDocs, setDoc, addDoc, deleteDoc,
  query, where, writeBatch, serverTimestamp
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";
import { db } from "./firebase-config.js";

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

export function esc(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function getMonthDates(yearMonth) {
  const [y, m] = yearMonth.split("-").map(Number);
  const daysInMonth = new Date(y, m, 0).getDate();
  const list = [];
  for (let d = 1; d <= daysInMonth; d++) {
    const dateStr = `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
    const dow = new Date(y, m - 1, d).getDay();
    list.push({ dateStr, dayNum: d, dow, dayName: WEEKDAYS[dow] });
  }
  return list;
}

export function shiftMonth(yearMonth, delta) {
  const [y, m] = yearMonth.split("-").map(Number);
  const dt = new Date(y, m - 1 + delta, 1);
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, "0")}`;
}

export async function loadMonthRosterAndAvailability(yearMonth) {
  const dates = getMonthDates(yearMonth);
  const monthStart = dates[0].dateStr;
  const monthEnd = dates[dates.length - 1].dateStr;

  const [rosterSnap, availSnap] = await Promise.all([
    getDocs(query(collection(db, "roster"), where("month", "==", yearMonth))),
    getDocs(query(collection(db, "availability"), where("endDate", ">=", monthStart)))
  ]);

  const rosterMap = {};
  rosterSnap.forEach(d => { rosterMap[d.id] = { id: d.id, ...d.data() }; });

  const availabilityList = [];
  availSnap.forEach(d => {
    const data = d.data();
    if (data.startDate <= monthEnd) {
      availabilityList.push({ id: d.id, ...data });
    }
  });
  availabilityList.sort((a, b) => a.startDate.localeCompare(b.startDate));

  return { rosterMap, availabilityList };
}

export function getUnavailableForDate(dateStr, availabilityList) {
  return availabilityList.filter(a => a.startDate <= dateStr && dateStr <= a.endDate);
}

export function detectConflicts(dateStr, row, availabilityList, holidayInfo) {
  const warnings = [];
  const unavail = getUnavailableForDate(dateStr, availabilityList);
  const unavailByName = new Map(unavail.map(a => [a.userName, a]));

  const assigned = [
    { role: "UAT Primary", name: row.uatPrimary },
    { role: "UAT Backup", name: row.uatBackup },
    { role: "PROD Primary", name: row.prdPrimary },
    { role: "PROD Backup", name: row.prdBackup }
  ];

  for (const item of assigned) {
    if (item.name && unavailByName.has(item.name)) {
      const a = unavailByName.get(item.name);
      warnings.push(`${item.role} (${item.name}) is ${a.type}`);
    }
  }

  if (row.uatPrimary && row.uatPrimary === row.uatBackup) {
    warnings.push("UAT Primary & Backup are the same person");
  }
  if (row.prdPrimary && row.prdPrimary === row.prdBackup) {
    warnings.push("PROD Primary & Backup are the same person");
  }
  if (holidayInfo && (row.uatPrimary || row.prdPrimary)) {
    warnings.push(`Assigned on HK PH (${holidayInfo.nameEn})`);
  }

  return warnings;
}

export function renderRosterPage(container, ctx) {
  const { state, showToast, getHKToday, onDataChanged } = ctx;
  const canEdit = ["admin", "approver"].includes(state.user.role);
  const yearMonth = state.selectedMonth;
  const todayStr = getHKToday();
  const dates = getMonthDates(yearMonth);

  const activeStaff = state.employees.filter(e => e.active);
  const staffNames = activeStaff.map(e => e.name);
  if (!staffNames.includes("Oper")) staffNames.push("Oper");

  // Working copy of modified rows before batch save
  const dirtyRows = new Map();

  function getRowData(dateStr) {
    if (dirtyRows.has(dateStr)) return dirtyRows.get(dateStr);
    const saved = state.rosterMap[dateStr] || {};
    return {
      uatPrimary: saved.uatPrimary || "",
      uatBackup: saved.uatBackup || "",
      prdPrimary: saved.prdPrimary || "",
      prdBackup: saved.prdBackup || "",
      officeDuty: saved.officeDuty || "",
      remarks: saved.remarks || ""
    };
  }

  function markDirty(dateStr, patch) {
    const next = { ...getRowData(dateStr), ...patch };
    dirtyRows.set(dateStr, next);
    updateSaveBar();
    refreshRowWarnings(dateStr);
  }

  function updateSaveBar() {
    const bar = document.getElementById("roster-save-bar");
    const countEl = document.getElementById("roster-dirty-count");
    if (!bar) return;
    if (dirtyRows.size > 0) {
      bar.classList.remove("hidden");
      countEl.textContent = `${dirtyRows.size} unsaved day(s)`;
    } else {
      bar.classList.add("hidden");
    }
  }

  function refreshRowWarnings(dateStr) {
    const tr = container.querySelector(`tr[data-date="${dateStr}"]`);
    if (!tr) return;
    const row = getRowData(dateStr);
    const holidayInfo = state.holidays[dateStr] || null;
    const warnings = detectConflicts(dateStr, row, state.availabilityList, holidayInfo);
    const cell = tr.querySelector("[data-warning-cell]");
    if (cell) {
      cell.innerHTML = warnings.length
        ? warnings.map(w => `<div class="text-[11px] text-rose-700 bg-rose-50 border border-rose-200 rounded px-1.5 py-0.5 mb-1">⚠ ${esc(w)}</div>`).join("")
        : `<span class="text-xs text-emerald-600">OK</span>`;
    }
    tr.classList.toggle("ring-2", dirtyRows.has(dateStr));
    tr.classList.toggle("ring-amber-400", dirtyRows.has(dateStr));
  }

  function buildSelect(dateStr, field, value, disabled) {
    const options = [`<option value="">—</option>`]
      .concat(staffNames.map(n => `<option value="${esc(n)}" ${value === n ? "selected" : ""}>${esc(n)}</option>`));
    if (value && !staffNames.includes(value)) {
      options.push(`<option value="${esc(value)}" selected>${esc(value)}</option>`);
    }
    return `<select data-date="${dateStr}" data-field="${field}" ${disabled ? "disabled" : ""}
      class="w-full border border-slate-200 rounded px-1.5 py-1 text-xs bg-white disabled:bg-slate-50 disabled:text-slate-600">
      ${options.join("")}
    </select>`;
  }

  // Render Shell
  container.innerHTML = `
    <!-- Toolbar -->
    <div class="bg-white rounded-xl border border-slate-200 p-4 mb-4 flex flex-wrap items-center justify-between gap-3">
      <div class="flex items-center gap-2">
        <button id="roster-prev" class="px-2.5 py-1.5 border rounded-lg text-sm hover:bg-slate-50">◀</button>
        <input id="roster-month-picker" type="month" value="${yearMonth}" class="border rounded-lg px-3 py-1.5 text-sm font-semibold text-slate-800" />
        <button id="roster-next" class="px-2.5 py-1.5 border rounded-lg text-sm hover:bg-slate-50">▶</button>
        <button id="roster-today" class="px-3 py-1.5 bg-slate-100 hover:bg-slate-200 rounded-lg text-xs font-medium text-slate-700">Current Month</button>
      </div>

      <div class="flex flex-wrap items-center gap-2">
        <button id="btn-open-avail" class="px-3 py-1.5 bg-amber-50 border border-amber-300 text-amber-800 hover:bg-amber-100 rounded-lg text-xs font-semibold">
          + Mark Leave / Unavailable
        </button>
        ${canEdit ? `
          <button id="btn-copy-uat-prd" class="px-3 py-1.5 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-lg text-xs font-medium" title="Copy UAT Primary & Backup to PROD for weekdays where PROD is blank">
            Fill Blank PROD from UAT
          </button>
          <button id="btn-copy-prev-week" class="px-3 py-1.5 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-lg text-xs font-medium">
            Copy Week 1 → Rest of Month
          </button>
          <button id="btn-auto-tag" class="px-3 py-1.5 bg-indigo-50 border border-indigo-200 text-indigo-700 hover:bg-indigo-100 rounded-lg text-xs font-semibold">
            Auto-Tag 3rd Sun & Month-End
          </button>
        ` : `<span class="text-xs text-slate-500">Read-only view (Approver/Admin to edit)</span>`}
      </div>
    </div>

    <!-- Active Leave / Unavailable Strip for this Month -->
    <div class="bg-white rounded-xl border border-slate-200 p-4 mb-4">
      <div class="flex items-center justify-between mb-2">
        <h3 class="text-xs font-bold uppercase tracking-wider text-slate-500">Leave & Unavailable Notices (${yearMonth})</h3>
        <span class="text-xs text-slate-400">${state.availabilityList.length} notice(s)</span>
      </div>
      ${state.availabilityList.length === 0
        ? `<p class="text-xs text-slate-400">No leave or unavailable notices recorded for this month.</p>`
        : `<div class="flex flex-wrap gap-2">
            ${state.availabilityList.map(a => {
              const canDel = !a.isOtClaim && (canEdit || a.userEmail === state.user.email);
              const badgeColor = a.isOtClaim
                ? "bg-emerald-50 border-emerald-200 text-emerald-800"
                : a.type === "Annual Leave"
                  ? "bg-amber-50 border-amber-200 text-amber-800"
                  : "bg-rose-50 border-rose-200 text-rose-800";
              return `
                <div class="inline-flex items-center gap-2 px-2.5 py-1 rounded-lg border text-xs ${badgeColor}">
                  <span class="font-semibold">${esc(a.userName)}</span>
                  <span>${esc(a.type)}</span>
                  <span class="font-mono text-[11px]">${a.startDate}${a.endDate !== a.startDate ? ` → ${a.endDate}` : ""}</span>
                  ${a.note ? `<span class="opacity-75">(${esc(a.note)})</span>` : ""}
                  ${canDel ? `<button data-del-avail="${a.id}" class="ml-1 text-rose-600 hover:font-bold" title="Remove">✕</button>` : ""}
                </div>`;
            }).join("")}
          </div>`}
    </div>

    <!-- Roster Table -->
    <div class="bg-white rounded-xl border border-slate-200 overflow-x-auto">
      <table class="w-full text-xs text-left border-collapse min-w-[980px]">
        <thead class="bg-slate-50 text-slate-600 border-b sticky top-0 z-10">
          <tr>
            <th class="px-3 py-2.5 w-36">Date / Status</th>
            <th class="px-2 py-2.5 w-28 bg-blue-50/60 text-blue-900">UAT Primary</th>
            <th class="px-2 py-2.5 w-28 bg-blue-50/60 text-blue-900">UAT Backup</th>
            <th class="px-2 py-2.5 w-28 bg-indigo-50/60 text-indigo-900">PROD Primary</th>
            <th class="px-2 py-2.5 w-28 bg-indigo-50/60 text-indigo-900">PROD Backup</th>
            <th class="px-2 py-2.5 w-32">Office Duty</th>
            <th class="px-2 py-2.5">Remarks / Maintenance / CHG</th>
            <th class="px-2 py-2.5 w-44">Check</th>
          </tr>
        </thead>
        <tbody class="divide-y divide-slate-100">
          ${dates.map(({ dateStr, dow, dayName }) => {
            const row = getRowData(dateStr);
            const ph = state.holidays[dateStr];
            const special = state.settings.customSpecialDays?.[dateStr];
            const unavail = getUnavailableForDate(dateStr, state.availabilityList);
            const warnings = detectConflicts(dateStr, row, state.availabilityList, ph);

            const isToday = dateStr === todayStr;
            const isSun = dow === 0;
            const isSat = dow === 6;

            let rowBg = "bg-white";
            if (ph) rowBg = "bg-rose-50/60";
            else if (isSun) rowBg = "bg-slate-100/80";
            else if (isSat) rowBg = "bg-indigo-50/30";
            if (isToday) rowBg += " border-l-4 border-l-emerald-500";

            return `
              <tr data-date="${dateStr}" class="${rowBg} hover:bg-slate-50/90 transition-colors">
                <td class="px-3 py-2 align-top">
                  <div class="flex items-center gap-1.5">
                    <span class="font-mono font-bold text-slate-800">${dateStr.slice(5)}</span>
                    <span class="px-1.5 py-0.5 rounded text-[10px] font-semibold ${isSun ? "bg-rose-100 text-rose-700" : isSat ? "bg-indigo-100 text-indigo-700" : "bg-slate-200 text-slate-700"}">${dayName}</span>
                    ${isToday ? `<span class="px-1.5 py-0.5 rounded bg-emerald-600 text-white text-[10px] font-bold">TODAY</span>` : ""}
                  </div>
                  ${ph ? `<div class="text-[10px] text-rose-700 font-semibold mt-1">🇭🇰 ${esc(ph.nameEn)}</div>` : ""}
                  ${special ? `<div class="text-[10px] text-amber-700 font-semibold mt-0.5">★ ${esc(special.nameTc || special.nameEn)}</div>` : ""}
                  ${unavail.length ? `<div class="text-[10px] text-amber-700 mt-0.5">Off: ${unavail.map(u => esc(u.userName)).join(", ")}</div>` : ""}
                </td>
                <td class="px-2 py-2 align-top">${buildSelect(dateStr, "uatPrimary", row.uatPrimary, !canEdit)}</td>
                <td class="px-2 py-2 align-top">${buildSelect(dateStr, "uatBackup", row.uatBackup, !canEdit)}</td>
                <td class="px-2 py-2 align-top">${buildSelect(dateStr, "prdPrimary", row.prdPrimary, !canEdit)}</td>
                <td class="px-2 py-2 align-top">${buildSelect(dateStr, "prdBackup", row.prdBackup, !canEdit)}</td>
                <td class="px-2 py-2 align-top">
                  <input data-date="${dateStr}" data-field="officeDuty" type="text" value="${esc(row.officeDuty)}"
                    placeholder="e.g. Fung / Andy" ${!canEdit ? "disabled" : ""}
                    class="w-full border border-slate-200 rounded px-2 py-1 text-xs bg-white disabled:bg-slate-50" />
                </td>
                <td class="px-2 py-2 align-top">
                  <input data-date="${dateStr}" data-field="remarks" type="text" value="${esc(row.remarks)}"
                    placeholder="CHG / Reboot / MonthEnd..." ${!canEdit ? "disabled" : ""}
                    class="w-full border border-slate-200 rounded px-2 py-1 text-xs bg-white disabled:bg-slate-50" />
                </td>
                <td class="px-2 py-2 align-top" data-warning-cell>
                  ${warnings.length
                    ? warnings.map(w => `<div class="text-[11px] text-rose-700 bg-rose-50 border border-rose-200 rounded px-1.5 py-0.5 mb-1">⚠ ${esc(w)}</div>`).join("")
                    : `<span class="text-xs text-emerald-600">OK</span>`}
                </td>
              </tr>`;
          }).join("")}
        </tbody>
      </table>
    </div>

    <!-- Floating Batch Save Bar -->
    <div id="roster-save-bar" class="hidden fixed bottom-6 left-1/2 -translate-x-1/2 z-40 bg-slate-900 text-white px-5 py-3 rounded-xl shadow-2xl flex items-center gap-4">
      <span id="roster-dirty-count" class="text-sm font-medium">0 unsaved day(s)</span>
      <button id="btn-discard-roster" class="px-3 py-1.5 rounded-lg bg-slate-700 hover:bg-slate-600 text-xs">Discard</button>
      <button id="btn-save-roster" class="px-4 py-1.5 rounded-lg bg-emerald-500 hover:bg-emerald-600 text-white text-xs font-bold">Save All Changes</button>
    </div>

    <!-- Modal: Mark Leave / Unavailable -->
    <div id="avail-modal" class="hidden fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4">
      <div class="bg-white rounded-2xl shadow-xl max-w-md w-full p-6">
        <div class="flex justify-between items-center mb-4">
          <h3 class="font-bold text-slate-800">Mark Leave / Unavailable</h3>
          <button id="btn-close-avail" class="text-slate-400 hover:text-slate-600">✕</button>
        </div>
        <form id="avail-form" class="space-y-3 text-sm">
          <div>
            <label class="block text-xs font-semibold text-slate-600 mb-1">Staff Member</label>
            ${canEdit
              ? `<select name="userEmail" class="w-full border rounded-lg px-3 py-2">
                  ${activeStaff.map(e => `<option value="${esc(e.email)}" ${e.email === state.user.email ? "selected" : ""}>${esc(e.name)} (${esc(e.email)})</option>`).join("")}
                </select>`
              : `<input type="hidden" name="userEmail" value="${esc(state.user.email)}" />
                 <input type="text" disabled value="${esc(state.user.name)}" class="w-full border rounded-lg px-3 py-2 bg-slate-50" />`}
          </div>
          <div class="grid grid-cols-2 gap-3">
            <div>
              <label class="block text-xs font-semibold text-slate-600 mb-1">Start Date</label>
              <input name="startDate" type="date" required value="${todayStr}" class="w-full border rounded-lg px-3 py-2" />
            </div>
            <div>
              <label class="block text-xs font-semibold text-slate-600 mb-1">End Date</label>
              <input name="endDate" type="date" required value="${todayStr}" class="w-full border rounded-lg px-3 py-2" />
            </div>
          </div>
          <div>
            <label class="block text-xs font-semibold text-slate-600 mb-1">Type</label>
            <select name="type" class="w-full border rounded-lg px-3 py-2">
              <option value="Annual Leave">Annual Leave</option>
              <option value="Unavailable">Unavailable (Shift Restriction)</option>
              <option value="OT Comp-Off">OT Comp-Off (Planned)</option>
              <option value="Sick Leave">Sick Leave</option>
            </select>
          </div>
          <div>
            <label class="block text-xs font-semibold text-slate-600 mb-1">Note (optional)</label>
            <input name="note" type="text" placeholder="e.g. Afternoon only / Overseas" class="w-full border rounded-lg px-3 py-2" />
          </div>
          <div class="flex justify-end gap-2 pt-2">
            <button type="button" id="btn-cancel-avail" class="px-4 py-2 rounded-lg border text-slate-600">Cancel</button>
            <button type="submit" class="px-4 py-2 rounded-lg bg-indigo-600 text-white font-medium hover:bg-indigo-700">Save Notice</button>
          </div>
        </form>
      </div>
    </div>
  `;

  // --- Wire Month Switcher ---
  async function goToMonth(nextMonth) {
    if (dirtyRows.size > 0 && !confirm("You have unsaved changes. Switch month and discard them?")) return;
    await onDataChanged(nextMonth);
  }
  document.getElementById("roster-prev").addEventListener("click", () => goToMonth(shiftMonth(yearMonth, -1)));
  document.getElementById("roster-next").addEventListener("click", () => goToMonth(shiftMonth(yearMonth, 1)));
  document.getElementById("roster-today").addEventListener("click", () => goToMonth(todayStr.slice(0, 7)));
  document.getElementById("roster-month-picker").addEventListener("change", (e) => {
    if (e.target.value) goToMonth(e.target.value);
  });

  // --- Wire Inline Edits ---
  if (canEdit) {
    container.querySelectorAll("select[data-date], input[data-date]").forEach(el => {
      const evt = el.tagName === "SELECT" ? "change" : "input";
      el.addEventListener(evt, () => {
        markDirty(el.dataset.date, { [el.dataset.field]: el.value });
      });
    });

    // Fill Blank PROD from UAT (Mon-Fri non-PH)
    document.getElementById("btn-copy-uat-prd").addEventListener("click", () => {
      let count = 0;
      for (const { dateStr, dow } of dates) {
        if (dow === 0 || dow === 6 || state.holidays[dateStr]) continue;
        const r = getRowData(dateStr);
        if ((r.uatPrimary || r.uatBackup) && !r.prdPrimary && !r.prdBackup) {
          markDirty(dateStr, { prdPrimary: r.uatPrimary, prdBackup: r.uatBackup });
          container.querySelector(`select[data-date="${dateStr}"][data-field="prdPrimary"]`).value = r.uatPrimary;
          container.querySelector(`select[data-date="${dateStr}"][data-field="prdBackup"]`).value = r.uatBackup;
          count++;
        }
      }
      showToast(count ? `Copied UAT → PROD for ${count} day(s). Click Save to commit.` : "No blank weekday PROD slots to fill.", "info");
    });

    // Copy Week 1 (first Mon-Sat found) to Rest of Month, skipping HK PH
    document.getElementById("btn-copy-prev-week").addEventListener("click", () => {
      const templateByDow = {};
      for (const { dateStr, dow } of dates) {
        if (dow === 0 || templateByDow[dow]) continue;
        const r = getRowData(dateStr);
        if (r.uatPrimary || r.prdPrimary) templateByDow[dow] = r;
      }
      if (Object.keys(templateByDow).length === 0) {
        return showToast("Fill in at least one week's shifts first, then click Copy.", "error");
      }
      let filled = 0;
      for (const { dateStr, dow } of dates) {
        if (dow === 0 || state.holidays[dateStr] || !templateByDow[dow]) continue;
        const cur = getRowData(dateStr);
        if (cur.uatPrimary || cur.prdPrimary) continue; // Don't overwrite already-assigned days
        const tpl = templateByDow[dow];
        const patch = {
          uatPrimary: dow === 6 ? "" : tpl.uatPrimary,
          uatBackup: dow === 6 ? "" : tpl.uatBackup,
          prdPrimary: tpl.prdPrimary,
          prdBackup: tpl.prdBackup
        };
        markDirty(dateStr, patch);
        for (const [k, v] of Object.entries(patch)) {
          const sel = container.querySelector(`select[data-date="${dateStr}"][data-field="${k}"]`);
          if (sel) sel.value = v;
        }
        filled++;
      }
      showToast(filled ? `Filled ${filled} day(s) from Week 1 pattern (skipped HK PH). Click Save.` : "No empty days left to fill.", "info");
    });

    // Auto-Tag 3rd Sunday LIFE21 Reboot & Month-End Extended Tasks
    document.getElementById("btn-auto-tag").addEventListener("click", () => {
      let tagged = 0;
      // 3rd Sunday
      const sundays = dates.filter(d => d.dow === 0);
      if (sundays[2]) {
        const d3 = sundays[2].dateStr;
        const r = getRowData(d3);
        if (!r.remarks.includes("LIFE21")) {
          const nextRem = r.remarks ? `${r.remarks}; Monthly (3rd Sunday) LIFE21 System Reboot` : "Monthly (3rd Sunday) LIFE21 System Reboot";
          markDirty(d3, { remarks: nextRem });
          container.querySelector(`input[data-date="${d3}"][data-field="remarks"]`).value = nextRem;
          tagged++;
        }
      }
      // Last non-Sunday, non-PH day = MonthEnd extended tasks
      const lastBatchDay = [...dates].reverse().find(d => d.dow !== 0 && !state.holidays[d.dateStr]);
      if (lastBatchDay) {
        const dm = lastBatchDay.dateStr;
        const r = getRowData(dm);
        if (!r.remarks.includes("MonthEnd")) {
          const nextRem = r.remarks ? `${r.remarks}; MonthEnd extended tasks` : "MonthEnd extended tasks";
          markDirty(dm, { remarks: nextRem });
          container.querySelector(`input[data-date="${dm}"][data-field="remarks"]`).value = nextRem;
          tagged++;
        }
      }
      showToast(tagged ? `Tagged ${tagged} monthly event(s). Click Save to commit.` : "Monthly events already tagged.", "info");
    });

    // Discard & Save Batch
    document.getElementById("btn-discard-roster").addEventListener("click", () => onDataChanged(yearMonth));
    document.getElementById("btn-save-roster").addEventListener("click", async () => {
      const btn = document.getElementById("btn-save-roster");
      btn.disabled = true;
      btn.textContent = "Saving...";
      try {
        const batch = writeBatch(db);
        for (const [dateStr, row] of dirtyRows.entries()) {
          batch.set(doc(db, "roster", dateStr), {
            date: dateStr,
            month: dateStr.slice(0, 7),
            ...row,
            updatedBy: state.user.email,
            updatedAt: serverTimestamp()
          }, { merge: true });
        }
        await batch.commit();
        await addDoc(collection(db, "audit_logs"), {
          actorEmail: state.user.email,
          actorName: state.user.name,
          action: "ROSTER_BATCH_UPDATE",
          targetCollection: "roster",
          details: `Updated ${dirtyRows.size} day(s) in ${yearMonth}`,
          timestamp: serverTimestamp()
        });
        showToast(`Saved ${dirtyRows.size} day(s) to Firestore!`, "success");
        await onDataChanged(yearMonth);
      } catch (err) {
        showToast(`Save failed: ${err.message}`, "error");
        btn.disabled = false;
        btn.textContent = "Save All Changes";
      }
    });
  }

  // --- Wire Leave / Unavailable Modal ---
  const modal = document.getElementById("avail-modal");
  document.getElementById("btn-open-avail").addEventListener("click", () => modal.classList.remove("hidden"));
  document.getElementById("btn-close-avail").addEventListener("click", () => modal.classList.add("hidden"));
  document.getElementById("btn-cancel-avail").addEventListener("click", () => modal.classList.add("hidden"));

  document.getElementById("avail-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const startDate = fd.get("startDate");
    const endDate = fd.get("endDate");
    if (endDate < startDate) {
      return showToast("End Date cannot be earlier than Start Date.", "error");
    }
    const targetEmail = fd.get("userEmail");
    const targetUser = state.employees.find(u => u.email === targetEmail) || state.user;

    try {
      await addDoc(collection(db, "availability"), {
        userEmail: targetEmail,
        userName: targetUser.name,
        startDate,
        endDate,
        type: fd.get("type"),
        note: fd.get("note").toString().trim(),
        createdBy: state.user.email,
        createdAt: serverTimestamp()
      });
      modal.classList.add("hidden");
      showToast(`Saved ${fd.get("type")} for ${targetUser.name}!`, "success");
      await onDataChanged(yearMonth);
    } catch (err) {
      showToast(`Error: ${err.message}`, "error");
    }
  });

  container.querySelectorAll("[data-del-avail]").forEach(btn => {
    btn.addEventListener("click", async () => {
      if (!confirm("Remove this leave/unavailable notice?")) return;
      try {
        await deleteDoc(doc(db, "availability", btn.dataset.delAvail));
        showToast("Notice removed", "info");
        await onDataChanged(yearMonth);
      } catch (err) {
        showToast(`Delete failed: ${err.message}`, "error");
      }
    });
  });
}
