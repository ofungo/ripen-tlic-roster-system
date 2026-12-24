import {
  collection, doc, getDocs, addDoc, deleteDoc,
  query, where, writeBatch, serverTimestamp
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";
import { db } from "./firebase-config.js";
import { buildRosterDayEvents, buildAvailabilityEvent } from "./gcal.js";
import { icon, avatarBadge, confirmModal, attachTableCrosshairHover } from "./icons.js";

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

export function parseOfficeDutyNames(str) {
  if (!str) return [];
  return String(str).split(/[\/&,]+/).map(s => s.trim()).filter(Boolean);
}

export function serializeOfficeDutyNames(names) {
  return [...new Set(names.map(s => s.trim()).filter(Boolean))].join(" / ");
}

/**
 * Unified Comp-Off badge classifier distinguishing Full Day, AM, PM, and Custom.
 */
export function getCompOffBadgeInfo(item) {
  const dt = String(item?.dayType || "").toUpperCase();
  const typeStr = String(item?.type || "");
  const isCompOff = Boolean(item?.isOtClaim) || /comp-off/i.test(typeStr);
  if (!isCompOff) {
    const isAl = /annual/i.test(typeStr);
    const isSl = /sick/i.test(typeStr);
    return {
      isCompOff: false,
      shortCode: isAl ? "AL" : isSl ? "SL" : "OFF",
      label: typeStr || "Off",
      matrixCls: isAl ? "bg-amber-100 text-amber-800" : isSl ? "bg-orange-100 text-orange-800" : "bg-rose-100 text-rose-800",
      pillCls: isAl ? "bg-amber-50 border-amber-200 text-amber-800" : "bg-rose-50 border-rose-200 text-rose-800"
    };
  }
  if (dt === "HALF_AM" || /\(AM\)/i.test(typeStr)) {
    return {
      isCompOff: true,
      shortCode: "CO-AM",
      label: "CO-AM",
      matrixCls: "bg-teal-600 text-white",
      pillCls: "bg-teal-50 border-teal-200 text-teal-800"
    };
  }
  if (dt === "HALF_PM" || /\(PM\)/i.test(typeStr)) {
    return {
      isCompOff: true,
      shortCode: "CO-PM",
      label: "CO-PM",
      matrixCls: "bg-cyan-600 text-white",
      pillCls: "bg-cyan-50 border-cyan-200 text-cyan-800"
    };
  }
  if (dt === "CUSTOM") {
    return {
      isCompOff: true,
      shortCode: "CO",
      label: `CO (${item?.note || (item?.hours ? `${item.hours}h` : "Custom")})`,
      matrixCls: "bg-emerald-100 text-emerald-800",
      pillCls: "bg-emerald-50 border-emerald-200 text-emerald-800"
    };
  }
  return {
    isCompOff: true,
    shortCode: "CO",
    label: "CO Full",
    matrixCls: "bg-emerald-600 text-white",
    pillCls: "bg-emerald-50 border-emerald-200 text-emerald-800"
  };
}

/**
 * Renders the Bulk Roster Grid editor inside the unified Schedule workspace.
 * Exposes dirty-state helpers via ctx.onRegisterBulkTools so the parent toolbar can trigger auto-fill actions.
 */
export function renderRosterBulkGrid(container, ctx) {
  const { state, showToast, getHKToday, tryAutoSyncShared, onDataChanged, onRegisterBulkTools } = ctx;
  const isApprover = ["admin", "approver"].includes(state.user.role);
  const canEdit = state.user.active === true;
  const yearMonth = state.selectedMonth;
  const todayStr = getHKToday();
  const dates = getMonthDates(yearMonth);

  const activeStaff = state.employees.filter(e => e.active);
  const staffNames = [...new Set(activeStaff.map(e => e.name))];
  if (!staffNames.includes("Oper")) staffNames.push("Oper");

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
      countEl.textContent = `${dirtyRows.size} unsaved day${dirtyRows.size > 1 ? "s" : ""}`;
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
        ? warnings.map(w => `<div class="inline-flex items-start gap-1 text-[11px] text-rose-700 bg-rose-50 border border-rose-200 rounded-md px-1.5 py-0.5 mb-1 leading-tight">${icon("alert", "w-3 h-3 mt-0.5 text-rose-500")}<span>${esc(w)}</span></div>`).join("")
        : `<span class="inline-flex items-center gap-1 text-[11px] font-semibold text-emerald-600">${icon("checkCircle", "w-3.5 h-3.5")}OK</span>`;
    }
    tr.classList.toggle("bg-amber-50/50", dirtyRows.has(dateStr));
  }

  function buildSelect(dateStr, field, value, disabled) {
    const unavail = getUnavailableForDate(dateStr, state.availabilityList);
    const unavailMap = new Map(unavail.map(u => [u.userName, u.type]));

    const options = [`<option value="">—</option>`].concat(
      staffNames.map(n => {
        const offType = unavailMap.get(n);
        const label = offType ? `${n} (${offType})` : n;
        return `<option value="${esc(n)}" ${value === n ? "selected" : ""}>${esc(label)}</option>`;
      })
    );
    if (value && !staffNames.includes(value)) {
      options.push(`<option value="${esc(value)}" selected>${esc(value)}</option>`);
    }

    const hasConflict = value && unavailMap.has(value);
    const toneClass = hasConflict
      ? "border-rose-300 bg-rose-50/70 text-rose-800 font-semibold"
      : value
        ? "border-slate-200 bg-white text-slate-800 font-medium"
        : "border-slate-200/80 bg-white text-slate-400";

    return `<select data-date="${dateStr}" data-field="${field}" ${disabled ? "disabled" : ""}
      class="w-full border rounded-lg px-2 py-1.5 text-xs focus:outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-100 disabled:bg-slate-50 disabled:text-slate-500 transition-colors ${toneClass}">
      ${options.join("")}
    </select>`;
  }

  container.innerHTML = `
    <!-- Collapsible Leave & Comp-Off Notice Strip -->
    <div class="app-card p-4 mb-4">
      <div class="flex items-center justify-between gap-2 mb-2.5">
        <div class="flex items-center gap-2">
          <span class="w-6 h-6 rounded-lg bg-amber-50 text-amber-600 flex items-center justify-center">${icon("palmTree", "w-3.5 h-3.5")}</span>
          <h3 class="text-xs font-bold uppercase tracking-wider text-slate-600">Leave, Unavailable &amp; Approved Comp-Off (${esc(yearMonth)})</h3>
          <span class="px-2 py-0.5 rounded-full bg-slate-100 text-slate-600 text-[11px] font-semibold">${state.availabilityList.length}</span>
        </div>
        <button id="bulk-add-leave-btn" class="inline-flex items-center gap-1 text-xs font-semibold text-indigo-600 hover:text-indigo-800">
          ${icon("plus", "w-3.5 h-3.5")}<span>Add Leave / Off</span>
        </button>
      </div>
      ${state.availabilityList.length === 0
        ? `<p class="text-xs text-slate-400">No leave or unavailable notices recorded for ${esc(yearMonth)}.</p>`
        : `<div class="flex flex-wrap gap-2">
            ${state.availabilityList.map(a => {
              const canDel = !a.isOtClaim && (isApprover || a.userEmail === state.user.email);
              const badge = getCompOffBadgeInfo(a);
              return `
                <div class="inline-flex items-center gap-2 px-2.5 py-1 rounded-xl border text-xs ${badge.pillCls}">
                  ${avatarBadge(a.userName, "xs")}
                  <span class="font-semibold">${esc(a.userName)}</span>
                  <span class="font-bold">${esc(badge.label)}</span>
                  <span class="font-mono text-[11px] opacity-80">${a.startDate}${a.endDate !== a.startDate ? ` → ${a.endDate}` : ""}</span>
                  ${a.note ? `<span class="opacity-70">· ${esc(a.note)}</span>` : ""}
                  ${canDel ? `<button data-del-avail="${a.id}" class="ml-0.5 p-0.5 rounded hover:bg-rose-200/60 text-rose-600" title="Remove">${icon("x", "w-3 h-3")}</button>` : ""}
                </div>`;
            }).join("")}
          </div>`}
    </div>

    <!-- Bulk Roster Table -->
    <div class="app-card overflow-hidden">
      <div class="section-header-matrix px-4 py-3 flex flex-wrap items-center justify-between gap-2 text-xs text-slate-600">
        <span class="font-semibold">Tip: Staff on leave appear tagged in each dropdown. Use <b>↓</b> on any row to copy the previous day's shift.</span>
        <span class="font-mono font-bold text-indigo-700 text-[11px]">${dates.length} days</span>
      </div>
      <div class="overflow-x-auto">
        <table id="bulk-roster-table" class="roster-table w-full text-xs text-left min-w-[1040px]">
          <thead class="sticky top-0 z-10">
            <tr>
              <th class="sticky-col-left px-3 py-3 w-40 font-extrabold text-slate-700">Date / Status</th>
              <th data-col-idx="uat1" class="px-2 py-3 w-32 bg-sky-50 text-sky-900 font-extrabold">UAT Primary</th>
              <th data-col-idx="uat2" class="px-2 py-3 w-32 bg-sky-50 text-sky-900 font-extrabold">UAT Backup</th>
              <th data-col-idx="prd1" class="px-2 py-3 w-32 bg-indigo-50 text-indigo-900 font-extrabold">PROD Primary</th>
              <th data-col-idx="prd2" class="px-2 py-3 w-32 bg-indigo-50 text-indigo-900 font-extrabold">PROD Backup</th>
              <th data-col-idx="office" class="px-2 py-3 w-36 font-extrabold text-slate-700">Office Duty</th>
              <th data-col-idx="remarks" class="px-2 py-3 font-extrabold text-slate-700">Remarks / CHG / Maint</th>
              <th data-col-idx="check" class="px-2 py-3 w-44 font-extrabold text-slate-700">Status Check</th>
            </tr>
          </thead>
          <tbody>
            ${dates.map(({ dateStr, dow, dayName }, idx) => {
              const row = getRowData(dateStr);
              const ph = state.holidays[dateStr];
              const special = state.settings.customSpecialDays?.[dateStr];
              const unavail = getUnavailableForDate(dateStr, state.availabilityList);
              const warnings = detectConflicts(dateStr, row, state.availabilityList, ph);

              const isToday = dateStr === todayStr;
              const isSun = dow === 0;
              const isSat = dow === 6;

              let cellBg = "bg-white cell-base-normal";
              if (ph) cellBg = "bg-rose-50/55";
              else if (isSun) cellBg = "bg-slate-50/90";
              else if (isSat) cellBg = "bg-indigo-50/35";

              return `
                <tr data-hover-row="1" data-date="${dateStr}" data-idx="${idx}">
                  <td class="sticky-col-left px-3 py-2.5 align-top ${cellBg} ${isToday ? "border-l-4 border-l-emerald-500" : ""}">
                    <div class="flex items-center justify-between gap-1">
                      <div class="flex items-center gap-1.5">
                        <span class="font-mono font-bold text-slate-800 whitespace-nowrap">${dateStr.slice(5)}</span>
                        <span class="px-1.5 py-0.5 rounded-md text-[10px] font-bold ${isSun ? "bg-rose-100 text-rose-700" : isSat ? "bg-indigo-100 text-indigo-700" : "bg-slate-200/80 text-slate-700"}">${dayName}</span>
                        ${isToday ? `<span class="px-1.5 py-0.5 rounded-md bg-emerald-600 text-white text-[9px] font-bold tracking-wide">TODAY</span>` : ""}
                      </div>
                      ${canEdit && idx > 0 ? `<button type="button" data-copy-above="${dateStr}" data-prev-date="${dates[idx - 1].dateStr}" title="Copy shifts from ${dates[idx - 1].dateStr}" class="p-1 rounded hover:bg-slate-200/70 text-slate-400 hover:text-indigo-600 transition-colors">${icon("arrowDown", "w-3 h-3")}</button>` : ""}
                    </div>
                    ${ph ? `<div class="text-[10px] text-rose-700 font-semibold mt-1 leading-tight">HK PH · ${esc(ph.nameEn)}</div>` : ""}
                    ${special ? `<div class="text-[10px] text-amber-700 font-semibold mt-0.5 leading-tight">★ ${esc(special.nameTc || special.nameEn)}</div>` : ""}
                    ${unavail.length ? `<div class="text-[10px] text-amber-700 mt-0.5 leading-tight">Off: ${unavail.map(u => esc(u.userName)).join(", ")}</div>` : ""}
                  </td>
                  <td data-col-idx="uat1" class="px-2 py-2 align-top ${cellBg}">${buildSelect(dateStr, "uatPrimary", row.uatPrimary, !canEdit)}</td>
                  <td data-col-idx="uat2" class="px-2 py-2 align-top ${cellBg}">${buildSelect(dateStr, "uatBackup", row.uatBackup, !canEdit)}</td>
                  <td data-col-idx="prd1" class="px-2 py-2 align-top ${cellBg}">${buildSelect(dateStr, "prdPrimary", row.prdPrimary, !canEdit)}</td>
                  <td data-col-idx="prd2" class="px-2 py-2 align-top ${cellBg}">${buildSelect(dateStr, "prdBackup", row.prdBackup, !canEdit)}</td>
                  <td data-col-idx="office" class="px-2 py-2 align-top ${cellBg}">
                    <input data-date="${dateStr}" data-field="officeDuty" type="text" value="${esc(row.officeDuty)}"
                      placeholder="e.g. Fung / Andy" ${!canEdit ? "disabled" : ""}
                      class="w-full border border-slate-300 rounded-lg px-2 py-1.5 text-xs bg-white focus:outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-100 disabled:bg-slate-50" />
                  </td>
                  <td data-col-idx="remarks" class="px-2 py-2 align-top ${cellBg}">
                    <input data-date="${dateStr}" data-field="remarks" type="text" value="${esc(row.remarks)}"
                      placeholder="CHG / Reboot / MonthEnd..." ${!canEdit ? "disabled" : ""}
                      class="w-full border border-slate-300 rounded-lg px-2 py-1.5 text-xs bg-white focus:outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-100 disabled:bg-slate-50" />
                  </td>
                  <td data-col-idx="check" class="px-2 py-2 align-top ${cellBg}" data-warning-cell>
                    ${warnings.length
                      ? warnings.map(w => `<div class="inline-flex items-start gap-1 text-[11px] text-rose-700 bg-rose-50 border border-rose-200 rounded-md px-1.5 py-0.5 mb-1 leading-tight">${icon("alert", "w-3 h-3 mt-0.5 text-rose-500")}<span>${esc(w)}</span></div>`).join("")
                      : `<span class="inline-flex items-center gap-1 text-[11px] font-semibold text-emerald-600">${icon("checkCircle", "w-3.5 h-3.5")}OK</span>`}
                  </td>
                </tr>`;
            }).join("")}
          </tbody>
        </table>
      </div>
    </div>

    <!-- Floating Unsaved Changes Bar -->
    <div id="roster-save-bar" class="hidden fixed bottom-20 md:bottom-6 left-1/2 -translate-x-1/2 z-40 bg-slate-900/95 backdrop-blur-md text-white px-5 py-3 rounded-2xl shadow-2xl border border-white/10 flex items-center gap-4 animate-toast">
      <div class="flex items-center gap-2">
        <span class="w-2 h-2 rounded-full bg-amber-400"></span>
        <span id="roster-dirty-count" class="text-xs sm:text-sm font-semibold whitespace-nowrap">0 unsaved days</span>
      </div>
      <div class="flex items-center gap-2">
        <button id="btn-discard-roster" class="px-3 py-1.5 rounded-xl bg-white/10 hover:bg-white/20 text-xs font-semibold transition-colors">Discard</button>
        <button id="btn-save-roster" class="inline-flex items-center gap-1.5 px-4 py-1.5 rounded-xl bg-emerald-500 hover:bg-emerald-600 text-white text-xs font-bold shadow-sm transition-colors">
          ${icon("check", "w-3.5 h-3.5")}<span>Save Changes</span>
        </button>
      </div>
    </div>
  `;

  attachTableCrosshairHover(document.getElementById("bulk-roster-table"));

  document.getElementById("bulk-add-leave-btn")?.addEventListener("click", () => {
    ctx.onOpenTimeOff?.({ mode: "leave", date: todayStr });
  });

  // Bulk Auto-Fill helper actions exposed to Schedule's Auto-Fill dropdown
  const bulkActions = {
    hasUnsaved: () => dirtyRows.size > 0,
    copyUatToPrd: () => {
      if (!canEdit) return;
      let count = 0;
      for (const { dateStr, dow } of dates) {
        if (dow === 0 || dow === 6 || state.holidays[dateStr]) continue;
        const r = getRowData(dateStr);
        if ((r.uatPrimary || r.uatBackup) && !r.prdPrimary && !r.prdBackup) {
          markDirty(dateStr, { prdPrimary: r.uatPrimary, prdBackup: r.uatBackup });
          const p1 = container.querySelector(`select[data-date="${dateStr}"][data-field="prdPrimary"]`);
          const p2 = container.querySelector(`select[data-date="${dateStr}"][data-field="prdBackup"]`);
          if (p1) p1.value = r.uatPrimary;
          if (p2) p2.value = r.uatBackup;
          count++;
        }
      }
      showToast(count ? `Copied UAT → PROD for ${count} day(s). Click Save Changes.` : "No blank weekday PROD slots to fill.", "info");
    },
    copyWeek1ToRest: () => {
      if (!canEdit) return;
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
        if (cur.uatPrimary || cur.prdPrimary) continue;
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
    },
    autoTagMonthly: () => {
      if (!canEdit) return;
      let tagged = 0;
      const sundays = dates.filter(d => d.dow === 0);
      if (sundays[2]) {
        const d3 = sundays[2].dateStr;
        const r = getRowData(d3);
        if (!r.remarks.includes("LIFE21")) {
          const nextRem = r.remarks ? `${r.remarks}; Monthly (3rd Sunday) LIFE21 System Reboot` : "Monthly (3rd Sunday) LIFE21 System Reboot";
          markDirty(d3, { remarks: nextRem });
          const inp = container.querySelector(`input[data-date="${d3}"][data-field="remarks"]`);
          if (inp) inp.value = nextRem;
          tagged++;
        }
      }
      const lastBatchDay = [...dates].reverse().find(d => d.dow !== 0 && !state.holidays[d.dateStr]);
      if (lastBatchDay) {
        const dm = lastBatchDay.dateStr;
        const r = getRowData(dm);
        if (!r.remarks.includes("MonthEnd")) {
          const nextRem = r.remarks ? `${r.remarks}; MonthEnd extended tasks` : "MonthEnd extended tasks";
          markDirty(dm, { remarks: nextRem });
          const inp = container.querySelector(`input[data-date="${dm}"][data-field="remarks"]`);
          if (inp) inp.value = nextRem;
          tagged++;
        }
      }
      showToast(tagged ? `Tagged ${tagged} monthly event(s). Click Save Changes.` : "Monthly events already tagged.", "info");
    }
  };
  onRegisterBulkTools?.(bulkActions);

  if (canEdit) {
    container.querySelectorAll("select[data-date], input[data-date]").forEach(el => {
      const evt = el.tagName === "SELECT" ? "change" : "input";
      el.addEventListener(evt, () => {
        markDirty(el.dataset.date, { [el.dataset.field]: el.value });
      });
    });

    container.querySelectorAll("[data-copy-above]").forEach(btn => {
      btn.addEventListener("click", () => {
        const targetDate = btn.dataset.copyAbove;
        const prevDate = btn.dataset.prevDate;
        const prev = getRowData(prevDate);
        const patch = {
          uatPrimary: prev.uatPrimary,
          uatBackup: prev.uatBackup,
          prdPrimary: prev.prdPrimary,
          prdBackup: prev.prdBackup,
          officeDuty: prev.officeDuty
        };
        markDirty(targetDate, patch);
        for (const [k, v] of Object.entries(patch)) {
          const el = container.querySelector(`[data-date="${targetDate}"][data-field="${k}"]`);
          if (el) el.value = v;
        }
        showToast(`Copied shifts from ${prevDate} → ${targetDate}`, "info");
      });
    });

    document.getElementById("btn-discard-roster")?.addEventListener("click", () => onDataChanged(yearMonth));
    document.getElementById("btn-save-roster")?.addEventListener("click", async () => {
      const btn = document.getElementById("btn-save-roster");
      btn.disabled = true;
      btn.textContent = "Saving...";
      try {
        const batch = writeBatch(db);
        const gcalEvents = [];
        for (const [dateStr, row] of dirtyRows.entries()) {
          batch.set(doc(db, "roster", dateStr), {
            date: dateStr,
            month: dateStr.slice(0, 7),
            ...row,
            updatedBy: state.user.email,
            updatedAt: serverTimestamp()
          }, { merge: true });
          gcalEvents.push(...buildRosterDayEvents(dateStr, row, state.holidays));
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
        await tryAutoSyncShared?.(gcalEvents);
        showToast(`Saved ${dirtyRows.size} day(s) to Firestore!`, "success");
        await onDataChanged(yearMonth);
      } catch (err) {
        showToast(`Save failed: ${err.message}`, "error");
        btn.disabled = false;
        btn.textContent = "Save Changes";
      }
    });
  }

  container.querySelectorAll("[data-del-avail]").forEach(btn => {
    btn.addEventListener("click", async () => {
      const ok = await confirmModal({
        title: "Remove Leave / Notice",
        message: "Are you sure you want to remove this leave or unavailable notice? If Shared Calendar auto-sync is enabled, it will also be removed there.",
        confirmText: "Remove Notice",
        tone: "danger"
      });
      if (!ok) return;
      const item = state.rawAvailabilityList?.find(a => a.id === btn.dataset.delAvail);
      try {
        await deleteDoc(doc(db, "availability", btn.dataset.delAvail));
        if (item) await tryAutoSyncShared?.([buildAvailabilityEvent(item, true)]);
        showToast("Notice removed", "info");
        await onDataChanged(yearMonth);
      } catch (err) {
        showToast(`Delete failed: ${err.message}`, "error");
      }
    });
  });
}

// Backward-compatible alias
export const renderRosterPage = renderRosterBulkGrid;
