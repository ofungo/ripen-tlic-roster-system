// =========================================================================
// Dedicated Frontline Shift Operators Module (OP1 / OP2 / OP3)
// Modeled directly on Operator_Roster_2027_v2.xlsm
// Stores exact shift codes inside roster/{date}.operatorShifts (zero extra Firestore rules!)
// =========================================================================
import {
  collection, doc, addDoc, writeBatch, serverTimestamp
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";
import { db } from "./firebase-config.js";
import { esc, getMonthDates } from "./roster.js";
import { buildRosterDayEvents } from "./gcal.js";
import { icon, avatarBadge, confirmModal, attachTableCrosshairHover } from "./icons.js";

export const DEFAULT_OPERATOR_POLICY = {
  weeklyTargetHrs: 54,
  monthlyTargetHrs: 243,
  phCreditHrs: 9,
  hours: { D1: 8, D2: 10, S3: 8, S4: 11, S5: 12, PH: 9, OFF: 0, AL: 0, SL: 0 }
};

export const OP_SHIFT_META = {
  D1:  { code: "D1",  window: "1500–2300", defaultHrs: 8,  working: true,  desc: "Day / Evening Shift 1 (UAT)", badgeCls: "bg-sky-600 text-white",     selectCls: "bg-sky-50 text-sky-900 border-sky-300 font-bold" },
  D2:  { code: "D2",  window: "2200–0800", defaultHrs: 10, working: true,  desc: "Overnight Shift 2 (PROD)",    badgeCls: "bg-indigo-600 text-white",  selectCls: "bg-indigo-50 text-indigo-900 border-indigo-300 font-bold" },
  S3:  { code: "S3",  window: "1400–2000", defaultHrs: 8,  working: true,  desc: "3rd Sunday Shift",            badgeCls: "bg-violet-600 text-white",  selectCls: "bg-violet-50 text-violet-900 border-violet-300 font-bold" },
  S4:  { code: "S4",  window: "1900–0600", defaultHrs: 11, working: true,  desc: "Saturday Extended PROD",      badgeCls: "bg-purple-600 text-white",  selectCls: "bg-purple-50 text-purple-900 border-purple-300 font-bold" },
  S5:  { code: "S5",  window: "Reserve",   defaultHrs: 12, working: true,  desc: "Extended Reserve Shift",      badgeCls: "bg-fuchsia-600 text-white", selectCls: "bg-fuchsia-50 text-fuchsia-900 border-fuchsia-300 font-bold" },
  PH:  { code: "PH",  window: "9h Credit", defaultHrs: 9,  working: false, isPh: true, desc: "Public Holiday Credit", badgeCls: "bg-rose-100 text-rose-800", selectCls: "bg-rose-50 text-rose-700 border-rose-300 font-bold" },
  OFF: { code: "OFF", window: "Rest",      defaultHrs: 0,  working: false, desc: "Scheduled Rest Day",          badgeCls: "bg-slate-200 text-slate-600", selectCls: "bg-slate-50 text-slate-400 border-slate-200" },
  AL:  { code: "AL",  window: "Leave",     defaultHrs: 0,  working: false, desc: "Annual Leave",                badgeCls: "bg-amber-100 text-amber-800", selectCls: "bg-amber-50 text-amber-800 border-amber-300 font-bold" },
  SL:  { code: "SL",  window: "Leave",     defaultHrs: 0,  working: false, desc: "Sick Leave",                  badgeCls: "bg-orange-100 text-orange-800", selectCls: "bg-orange-50 text-orange-800 border-orange-300 font-bold" }
};

export const OP_SHIFT_CODES = ["", "D1", "D2", "S3", "S4", "S5", "PH", "OFF", "AL", "SL"];

export function getOperatorPolicy(settings) {
  const raw = settings?.operatorPolicy || {};
  return {
    weeklyTargetHrs: Number(raw.weeklyTargetHrs || DEFAULT_OPERATOR_POLICY.weeklyTargetHrs),
    monthlyTargetHrs: Number(raw.monthlyTargetHrs || DEFAULT_OPERATOR_POLICY.monthlyTargetHrs),
    phCreditHrs: Number(raw.phCreditHrs || DEFAULT_OPERATOR_POLICY.phCreditHrs),
    hours: { ...DEFAULT_OPERATOR_POLICY.hours, ...(raw.hours || {}) }
  };
}

export function isShiftOperatorProfile(empOrName) {
  if (!empOrName) return false;
  if (typeof empOrName === "string") return /^OP\d+$/i.test(empOrName.trim());
  const name = String(empOrName.name || "").trim();
  const team = String(empOrName.team || "").trim();
  return team === "Operator" || /^OP\d+$/i.test(name);
}

/**
 * Returns sorted list of Shift Operators (OP1, OP2, OP3, ...).
 * Falls back to OP1/OP2/OP3 placeholders if none exist in users yet.
 */
export function getOperatorProfiles(state) {
  const fromUsers = (state.employees || [])
    .filter(e => e.active !== false && isShiftOperatorProfile(e))
    .map(e => ({
      name: e.name,
      email: e.email,
      isSubstitute: /op3|sub/i.test(e.name) || e.isSubstitute === true
    }));

  // Also include any OP names found in rosterMap.operatorShifts
  const seen = new Set(fromUsers.map(o => o.name));
  for (const r of Object.values(state.rosterMap || {})) {
    for (const k of Object.keys(r.operatorShifts || {})) {
      if (!seen.has(k)) {
        seen.add(k);
        fromUsers.push({ name: k, email: "", isSubstitute: /op3|sub/i.test(k) });
      }
    }
  }

  if (fromUsers.length === 0) {
    return [
      { name: "OP1", email: "", isSubstitute: false },
      { name: "OP2", email: "", isSubstitute: false },
      { name: "OP3", email: "", isSubstitute: true }
    ];
  }
  return fromUsers.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
}

function getDow(dateStr) {
  const [y, m, d] = dateStr.split("-").map(Number);
  return new Date(y, m - 1, d).getDay();
}

function isThirdSunday(dateStr) {
  const [y, m, d] = dateStr.split("-").map(Number);
  return new Date(y, m - 1, d).getDay() === 0 && d >= 15 && d <= 21;
}

/**
 * Resolves an operator's shift code for a given date.
 * Uses stored row.operatorShifts[opName] first, with graceful fallback to uatPrimary/prdPrimary.
 */
export function getOperatorShiftCode(row, opName, dateStr) {
  const explicit = row?.operatorShifts?.[opName];
  if (explicit !== undefined && explicit !== null && explicit !== "") {
    return String(explicit).trim().toUpperCase();
  }
  if (!row) return "";
  const uat = String(row.uatPrimary || "");
  const prd = String(row.prdPrimary || "");
  const hasName = (str) => str.split(/[\/&,]+/).map(s => s.trim()).includes(opName);
  if (hasName(uat)) return "D1";
  if (hasName(prd)) {
    const dow = getDow(dateStr);
    if (dow === 6) return "S4";
    if (dow === 0) return "S3";
    return "D2";
  }
  return "";
}

/**
 * Groups dates into Monday-Sunday weeks and computes full workload, PH credit,
 * >54h weekly OT alerts, shift mix counts, and daily coverage counts.
 */
export function computeOperatorMonthStats(dates, rosterMap, operators, policy, holidays = {}) {
  const phCreditHrs = Number(policy.phCreditHrs || 9);
  const weeklyTarget = Number(policy.weeklyTargetHrs || 54);
  const monthlyTarget = Number(policy.monthlyTargetHrs || 243);
  const hrsMap = policy.hours || DEFAULT_OPERATOR_POLICY.hours;

  // Group dates into Mon..Sun week buckets
  const weeks = [];
  let curWeek = [];
  for (const d of dates) {
    if (d.dow === 1 && curWeek.length > 0) {
      weeks.push(curWeek);
      curWeek = [];
    }
    curWeek.push(d);
  }
  if (curWeek.length) weeks.push(curWeek);

  const coverageByDate = {};
  for (const d of dates) coverageByDate[d.dateStr] = 0;

  const opStats = operators.map(op => {
    let workDays = 0;
    let phDays = 0;
    let shiftHrs = 0;
    const mix = { D1: 0, D2: 0, S3: 0, S4: 0, S5: 0, PH: 0, OFF: 0, AL: 0, SL: 0 };

    const weekBreakdown = weeks.map((wkDates, idx) => {
      let wkHrs = 0;
      let otDate = null;
      for (const d of wkDates) {
        const row = rosterMap[d.dateStr];
        const code = getOperatorShiftCode(row, op.name, d.dateStr);
        if (!code) continue;
        if (mix[code] !== undefined) mix[code]++;
        const meta = OP_SHIFT_META[code];
        if (meta?.working) {
          const h = Number(hrsMap[code] ?? meta.defaultHrs ?? 0);
          wkHrs += h;
          shiftHrs += h;
          workDays++;
          coverageByDate[d.dateStr] = (coverageByDate[d.dateStr] || 0) + 1;
          if (code === "S3" || code === "S4" || !otDate) otDate = d.dateStr;
        } else if (meta?.isPh) {
          phDays++;
        }
      }
      const otHrs = !op.isSubstitute && wkHrs > weeklyTarget ? Math.round((wkHrs - weeklyTarget) * 100) / 100 : 0;
      return {
        label: `Wk ${idx + 1}`,
        range: `${wkDates[0].dateStr.slice(5)}–${wkDates[wkDates.length - 1].dateStr.slice(5)}`,
        hrs: wkHrs,
        variance: wkHrs - weeklyTarget,
        otHrs,
        otDate: otDate || wkDates[wkDates.length - 1].dateStr
      };
    });

    const phHrs = phDays * phCreditHrs;
    const totalHrs = shiftHrs + phHrs;
    const totalWeeklyOt = weekBreakdown.reduce((s, w) => s + w.otHrs, 0);

    return {
      ...op,
      workDays,
      phDays,
      shiftHrs,
      phHrs,
      totalHrs,
      varianceVsTarget: op.isSubstitute ? null : totalHrs - monthlyTarget,
      totalWeeklyOt,
      weekBreakdown,
      mix
    };
  });

  // Coverage gaps on non-PH weekdays (< 2 active operators scheduled)
  const coverageGaps = dates.filter(d => {
    if (d.dow === 0 || d.dow === 6 || holidays[d.dateStr]) return false;
    return (coverageByDate[d.dateStr] || 0) < 2;
  });

  return { weeks, opStats, coverageByDate, coverageGaps, weeklyTarget, monthlyTarget, phCreditHrs };
}

/**
 * Renders the dedicated Operator Shifts tab inside Schedule & Roster.
 */
export function renderOperatorShiftsView(container, ctx) {
  const { state, showToast, getHKToday, tryAutoSyncShared, onDataChanged, onOpenLogOt } = ctx;
  const yearMonth = state.selectedMonth;
  const todayStr = getHKToday();
  const canEdit = state.user.active === true;
  const dates = getMonthDates(yearMonth);
  const operators = getOperatorProfiles(state);
  const policy = getOperatorPolicy(state.settings);

  // Local editable copy of operatorShifts for this month
  const draftMap = {};
  for (const d of dates) {
    const row = state.rosterMap[d.dateStr] || {};
    draftMap[d.dateStr] = {};
    for (const op of operators) {
      draftMap[d.dateStr][op.name] = getOperatorShiftCode(row, op.name, d.dateStr);
    }
  }
  const dirtyDates = new Set();

  function getMergedRosterForStats() {
    const m = {};
    for (const d of dates) {
      m[d.dateStr] = { ...(state.rosterMap[d.dateStr] || {}), operatorShifts: { ...draftMap[d.dateStr] } };
    }
    return m;
  }

  function render() {
    const stats = computeOperatorMonthStats(dates, getMergedRosterForStats(), operators, policy, state.holidays);
    const hrs = policy.hours;

    const lastWorkDay = [...dates].reverse().find(d => d.dow !== 0 && !state.holidays[d.dateStr])?.dateStr;

    container.innerHTML = `
      <!-- Quick Legend Banner (Directly matching Operator_Roster_2027_v2.xlsm) -->
      <div class="app-card banner-accent-surface p-4 mb-5">
        <div class="flex flex-wrap items-center justify-between gap-3 mb-2.5">
          <div class="flex items-center gap-2.5">
            <span class="w-8 h-8 rounded-xl bg-gradient-to-br from-indigo-600 to-sky-500 text-white flex items-center justify-center shadow-sm shrink-0">${icon("clock", "w-4 h-4")}</span>
            <div>
              <h3 class="text-xs sm:text-sm font-extrabold text-slate-900">Frontline Shift Operators Roster (OP1 / OP2 / OP3)</h3>
              <p class="text-[11px] text-slate-600">Daily TWS UAT &amp; PROD batch shift schedule · Changes auto-sync to Calendar &amp; Main Roster</p>
            </div>
          </div>
          ${canEdit ? `
            <div class="flex flex-wrap items-center gap-2">
              <button type="button" id="btn-op-autogen" class="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-semibold shadow-sm transition-colors">
                ${icon("sparkles", "w-3.5 h-3.5")}<span>Auto-Generate Rotation</span>
              </button>
              <button type="button" id="btn-op-clear" class="px-3 py-1.5 rounded-xl bg-white hover:bg-slate-50 border border-slate-300 text-slate-700 text-xs font-semibold transition-colors">
                Clear Month
              </button>
            </div>` : ""}
        </div>

        <div class="flex flex-wrap items-center gap-1.5 text-[11px] pt-2.5 border-t border-slate-300/70">
          <span class="px-2 py-0.5 rounded-md bg-sky-600 text-white font-bold font-mono">D1</span>
          <span class="text-slate-700 font-medium mr-2">1500–2300 (${hrs.D1}h)</span>
          <span class="px-2 py-0.5 rounded-md bg-indigo-600 text-white font-bold font-mono">D2</span>
          <span class="text-slate-700 font-medium mr-2">2200–0800 (${hrs.D2}h)</span>
          <span class="px-2 py-0.5 rounded-md bg-violet-600 text-white font-bold font-mono">S3</span>
          <span class="text-slate-700 font-medium mr-2">1400–2000 (${hrs.S3}h)</span>
          <span class="px-2 py-0.5 rounded-md bg-purple-600 text-white font-bold font-mono">S4</span>
          <span class="text-slate-700 font-medium mr-2">1900–0600 (${hrs.S4}h)</span>
          <span class="px-2 py-0.5 rounded-md bg-rose-600 text-white font-bold font-mono">PH</span>
          <span class="text-slate-700 font-medium mr-2">${policy.phCreditHrs}h Credit</span>
          <span class="px-2 py-0.5 rounded-md bg-slate-200 text-slate-800 font-mono font-semibold">UAT Batch: 1630–2230</span>
          <span class="px-2 py-0.5 rounded-md bg-slate-200 text-slate-800 font-mono font-semibold">PROD Batch: 2000–0330</span>
        </div>
      </div>

      <!-- Interactive Operator Shift Grid (with Inline Cell Dropdowns + Coverage Row) -->
      <div class="app-card overflow-hidden mb-6">
        <div class="section-header-matrix px-4 py-2.5 flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-600">
          <span class="font-semibold">Use cell dropdowns to edit shifts — hover any cell to trace operator row &amp; date column.</span>
          <span class="font-mono font-bold text-indigo-700">Target: ${policy.weeklyTargetHrs}h/wk · ${policy.monthlyTargetHrs}h/mo</span>
        </div>
        <div class="overflow-x-auto">
          <table id="op-shift-grid-table" class="roster-table w-full text-[11px]">
            <thead>
              <tr>
                <th class="sticky-col-left px-3 py-2 text-left font-extrabold text-slate-700 min-w-[144px]">Operator</th>
                ${dates.map(({ dateStr, dayNum, dow, dayName }, colIdx) => {
                  const ph = state.holidays[dateStr];
                  const isToday = dateStr === todayStr;
                  const is3rd = isThirdSunday(dateStr);
                  const isME = dateStr === lastWorkDay;
                  const tint = isToday
                    ? "bg-emerald-100 text-emerald-900"
                    : ph || dow === 0
                      ? "bg-rose-50 text-rose-700"
                      : dow === 6
                        ? "bg-indigo-50 text-indigo-700"
                        : "text-slate-700";
                  const tag = ph ? "PH" : is3rd ? "3rd" : isME ? "ME" : "";
                  return `
                    <th data-col-idx="${colIdx}" class="px-0.5 py-1.5 text-center min-w-[54px] transition-colors ${tint}" title="${esc(ph ? `${dateStr} · ${ph.nameEn}` : dateStr)}">
                      <div class="text-[9px] uppercase font-bold opacity-80">${dayName.slice(0, 2)}</div>
                      <div class="font-mono font-extrabold text-xs">${dayNum}</div>
                      ${tag ? `<div class="text-[8px] font-extrabold uppercase tracking-tight ${ph ? "text-rose-600" : is3rd ? "text-violet-600" : "text-amber-700"}">${tag}</div>` : `<div class="h-[11px]"></div>`}
                    </th>`;
                }).join("")}
                <th data-col-idx="days" class="px-2.5 py-2 text-right font-extrabold text-slate-700 min-w-[54px]">Days</th>
                <th data-col-idx="shifth" class="px-2.5 py-2 text-right font-extrabold text-slate-700 min-w-[60px]">Shift h</th>
                <th data-col-idx="totalh" class="px-2.5 py-2 text-right font-extrabold text-indigo-700 min-w-[64px]">Total h</th>
                <th data-col-idx="varh" class="px-2.5 py-2 text-right font-extrabold text-slate-700 min-w-[68px]">vs ${policy.monthlyTargetHrs}h</th>
              </tr>
            </thead>
            <tbody>
              ${stats.opStats.map(op => `
                <tr data-hover-row="1">
                  <td class="sticky-col-left bg-white cell-base-normal px-3 py-2">
                    <div class="flex items-center gap-2">
                      ${avatarBadge(op.name, "xs")}
                      <div class="min-w-0">
                        <div class="font-bold text-slate-900 leading-tight">${esc(op.name)}</div>
                        <div class="text-[9px] uppercase font-bold ${op.isSubstitute ? "text-amber-600" : "text-emerald-600"}">${op.isSubstitute ? "Substitute" : "Active"}</div>
                      </div>
                    </div>
                  </td>
                  ${dates.map(({ dateStr, dow }, colIdx) => {
                    const code = draftMap[dateStr]?.[op.name] || "";
                    const meta = OP_SHIFT_META[code];
                    const ph = state.holidays[dateStr];
                    const cellBg = ph || dow === 0 ? "bg-rose-50/40" : dow === 6 ? "bg-indigo-50/35" : "bg-white cell-base-normal";
                    const selCls = meta ? meta.selectCls : "bg-white text-slate-400 border-slate-300";
                    return `
                      <td data-col-idx="${colIdx}" class="px-0.5 py-1 text-center ${cellBg}">
                        <select data-op-date="${dateStr}" data-op-name="${esc(op.name)}" ${!canEdit ? "disabled" : ""}
                          class="w-full border rounded-md px-0.5 py-1 text-[10px] font-mono text-center focus:outline-none focus:ring-2 focus:ring-indigo-300 cursor-pointer ${selCls}">
                          ${OP_SHIFT_CODES.map(c => `<option value="${c}" ${code === c ? "selected" : ""}>${c || "—"}</option>`).join("")}
                        </select>
                      </td>`;
                  }).join("")}
                  <td data-col-idx="days" class="px-2.5 py-2 text-right font-mono font-bold text-slate-800 bg-slate-50/80">${op.workDays}</td>
                  <td data-col-idx="shifth" class="px-2.5 py-2 text-right font-mono font-semibold text-slate-700 bg-slate-50/80">${op.shiftHrs}</td>
                  <td data-col-idx="totalh" class="px-2.5 py-2 text-right font-mono font-extrabold text-indigo-700 bg-slate-50/80">${op.totalHrs}</td>
                  <td data-col-idx="varh" class="px-2.5 py-2 text-right font-mono font-bold bg-slate-50/80 ${op.varianceVsTarget === null ? "text-slate-400" : op.varianceVsTarget > 0 ? "text-rose-600" : "text-slate-600"}">
                    ${op.varianceVsTarget === null ? "—" : (op.varianceVsTarget > 0 ? `+${op.varianceVsTarget}` : op.varianceVsTarget)}
                  </td>
                </tr>
              `).join("")}

              <!-- On-Duty Staff Coverage Row -->
              <tr data-hover-row="1" class="bg-slate-100 font-bold">
                <td class="sticky-col-left bg-slate-100 px-3 py-2 text-slate-800">
                  <div>On-Duty Coverage</div>
                  <div class="text-[9px] font-medium text-slate-500">Active shift count</div>
                </td>
                ${dates.map(({ dateStr, dow }, colIdx) => {
                  const cnt = stats.coverageByDate[dateStr] || 0;
                  const ph = state.holidays[dateStr];
                  const isWorkday = dow >= 1 && dow <= 5 && !ph;
                  const cls = isWorkday && cnt < 2
                    ? "bg-amber-100 text-amber-900"
                    : cnt >= 2
                      ? "bg-emerald-50 text-emerald-800"
                      : cnt === 1
                        ? "bg-sky-50 text-sky-800"
                        : "text-slate-500";
                  return `<td data-col-idx="${colIdx}" class="px-1 py-2 text-center font-mono font-extrabold ${cls}">${cnt}</td>`;
                }).join("")}
                <td data-col-idx="days" class="px-2.5 py-2 text-right font-mono text-slate-900">${stats.opStats.reduce((s, o) => s + o.workDays, 0)}</td>
                <td data-col-idx="shifth" class="px-2.5 py-2 text-right font-mono text-slate-900">${stats.opStats.reduce((s, o) => s + o.shiftHrs, 0)}</td>
                <td data-col-idx="totalh" class="px-2.5 py-2 text-right font-mono text-indigo-700">${stats.opStats.reduce((s, o) => s + o.totalHrs, 0)}</td>
                <td data-col-idx="varh" class="px-2.5 py-2 text-right font-mono text-slate-500">—</td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>

      <!-- Weekly Hours & Overtime Breakdown + Shift Mix Count -->
      <div class="grid grid-cols-1 xl:grid-cols-12 gap-5">
        <div class="app-card overflow-hidden xl:col-span-8">
          <div class="section-header-matrix px-4 py-3 flex flex-wrap items-center justify-between gap-2">
            <div>
              <h4 class="font-extrabold text-slate-900 text-xs sm:text-sm">Weekly Shift Hours &amp; Overtime Breakdown</h4>
              <p class="text-[11px] text-slate-600">Shift Hrs (Excl. PH) vs ${policy.weeklyTargetHrs}h weekly baseline — weeks &gt; ${policy.weeklyTargetHrs}h flagged as OT</p>
            </div>
          </div>
          <div class="overflow-x-auto">
            <table id="op-weekly-table" class="roster-table w-full text-xs text-left min-w-[620px]">
              <thead>
                <tr>
                  <th class="px-3.5 py-2.5 font-extrabold text-slate-700">Operator</th>
                  ${stats.weeks.map((wk, idx) => `<th data-col-idx="wk${idx}" class="px-2.5 py-2.5 text-right font-extrabold text-slate-700">Wk ${idx + 1}<div class="text-[9px] font-mono font-medium text-slate-500">${wk[0].dateStr.slice(5)}–${wk[wk.length - 1].dateStr.slice(5)}</div></th>`).join("")}
                  <th data-col-idx="ph" class="px-3 py-2.5 text-right font-extrabold text-slate-700">PH Credit</th>
                  <th data-col-idx="status" class="px-3 py-2.5 text-right font-extrabold text-slate-700">OT Status</th>
                </tr>
              </thead>
              <tbody>
                ${stats.opStats.map(op => `
                  <tr data-hover-row="1">
                    <td class="px-3.5 py-2.5 font-bold text-slate-900 bg-white cell-base-normal whitespace-nowrap">${esc(op.name)} <span class="text-[10px] font-normal text-slate-500">(${op.isSubstitute ? "Sub" : "Active"})</span></td>
                    ${op.weekBreakdown.map((w, idx) => `
                      <td data-col-idx="wk${idx}" class="px-2.5 py-2 text-right font-mono ${w.otHrs > 0 ? "op-ot-alert-cell font-extrabold" : "text-slate-700 bg-white cell-base-normal"}">
                        <div>${w.hrs}h</div>
                        ${w.otHrs > 0 ? `<button type="button" data-log-op-ot="${esc(op.name)}" data-ot-date="${w.otDate}" data-ot-hrs="${w.otHrs}" data-ot-wk="${w.label}" class="op-ot-alert-btn">+Log ${w.otHrs}h</button>` : ""}
                      </td>
                    `).join("")}
                    <td data-col-idx="ph" class="px-3 py-2.5 text-right font-mono text-slate-700 bg-white cell-base-normal">${op.phHrs}h <span class="text-[10px] text-slate-500">(${op.phDays}d)</span></td>
                    <td data-col-idx="status" class="px-3 py-2.5 text-right bg-white cell-base-normal whitespace-nowrap">
                      ${op.isSubstitute
                        ? `<span class="px-2 py-0.5 rounded-full bg-slate-100 text-slate-600 text-[10px] font-semibold">Reserve</span>`
                        : op.totalWeeklyOt > 0
                          ? `<span class="px-2 py-0.5 rounded-full bg-rose-600 text-white text-[10px] font-extrabold font-mono">OT +${op.totalWeeklyOt}h</span>`
                          : `<span class="px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800 text-[10px] font-bold">OK</span>`}
                    </td>
                  </tr>
                `).join("")}
              </tbody>
            </table>
          </div>
        </div>

        <div class="app-card overflow-hidden xl:col-span-4">
          <div class="section-header-calendar px-4 py-3">
            <h4 class="font-extrabold text-slate-900 text-xs sm:text-sm">Shift Mix Count</h4>
            <p class="text-[11px] text-slate-600">Distribution of shift codes in ${esc(yearMonth)}</p>
          </div>
          <div class="overflow-x-auto">
            <table id="op-mix-table" class="roster-table w-full text-xs text-left">
              <thead>
                <tr>
                  <th class="px-3 py-2.5 font-extrabold text-slate-700">Op</th>
                  <th data-col-idx="d1" class="px-2 py-2.5 text-right font-extrabold text-sky-700">D1</th>
                  <th data-col-idx="d2" class="px-2 py-2.5 text-right font-extrabold text-indigo-700">D2</th>
                  <th data-col-idx="s3" class="px-2 py-2.5 text-right font-extrabold text-violet-700">S3</th>
                  <th data-col-idx="s4" class="px-2 py-2.5 text-right font-extrabold text-purple-700">S4</th>
                  <th data-col-idx="ph" class="px-2 py-2.5 text-right font-extrabold text-rose-700">PH</th>
                  <th data-col-idx="off" class="px-2 py-2.5 text-right font-extrabold text-slate-600">OFF</th>
                </tr>
              </thead>
              <tbody>
                ${stats.opStats.map(op => `
                  <tr data-hover-row="1">
                    <td class="px-3 py-2.5 font-bold text-slate-900 bg-white cell-base-normal">${esc(op.name)}</td>
                    <td data-col-idx="d1" class="px-2 py-2.5 text-right font-mono bg-white cell-base-normal">${op.mix.D1}</td>
                    <td data-col-idx="d2" class="px-2 py-2.5 text-right font-mono bg-white cell-base-normal">${op.mix.D2}</td>
                    <td data-col-idx="s3" class="px-2 py-2.5 text-right font-mono font-bold text-violet-700 bg-white cell-base-normal">${op.mix.S3}</td>
                    <td data-col-idx="s4" class="px-2 py-2.5 text-right font-mono font-bold text-purple-700 bg-white cell-base-normal">${op.mix.S4}</td>
                    <td data-col-idx="ph" class="px-2 py-2.5 text-right font-mono text-rose-700 bg-white cell-base-normal">${op.mix.PH}</td>
                    <td data-col-idx="off" class="px-2 py-2.5 text-right font-mono text-slate-500 bg-white cell-base-normal">${op.mix.OFF}</td>
                  </tr>
                `).join("")}
              </tbody>
            </table>
          </div>
        </div>
      </div>

      <!-- Floating Save Bar -->
      <div id="op-save-bar" class="${dirtyDates.size > 0 ? "" : "hidden"} fixed bottom-20 md:bottom-6 left-1/2 -translate-x-1/2 z-40 bg-slate-900/95 backdrop-blur-md text-white px-5 py-3 rounded-2xl shadow-2xl border border-white/10 flex items-center gap-4 animate-toast">
        <div class="flex items-center gap-2">
          <span class="w-2 h-2 rounded-full bg-amber-400"></span>
          <span class="text-xs sm:text-sm font-semibold whitespace-nowrap">${dirtyDates.size} unsaved operator day${dirtyDates.size > 1 ? "s" : ""}</span>
        </div>
        <div class="flex items-center gap-2">
          <button type="button" id="btn-op-discard" class="px-3 py-1.5 rounded-xl bg-white/10 hover:bg-white/20 text-xs font-semibold">Discard</button>
          <button type="button" id="btn-op-save" class="inline-flex items-center gap-1.5 px-4 py-1.5 rounded-xl bg-emerald-500 hover:bg-emerald-600 text-white text-xs font-bold shadow-sm">
            ${icon("check", "w-3.5 h-3.5")}<span>Save &amp; Sync Roster</span>
          </button>
        </div>
      </div>
    `;

    attachTableCrosshairHover(container.querySelector("#op-shift-grid-table"));
    attachTableCrosshairHover(container.querySelector("#op-weekly-table"));
    attachTableCrosshairHover(container.querySelector("#op-mix-table"));

    // Wire inline cell dropdown changes
    container.querySelectorAll("[data-op-date]").forEach(sel => {
      sel.addEventListener("change", () => {
        const dStr = sel.dataset.opDate;
        const opName = sel.dataset.opName;
        draftMap[dStr][opName] = sel.value;
        dirtyDates.add(dStr);
        render();
      });
    });

    // Wire 1-click Log Operator OT button
    container.querySelectorAll("[data-log-op-ot]").forEach(btn => {
      btn.addEventListener("click", () => {
        const opName = btn.dataset.logOpOt;
        const otDate = btn.dataset.otDate;
        const otHrs = Number(btn.dataset.otHrs);
        const wk = btn.dataset.otWk;
        onOpenLogOt?.({
          mode: "manual",
          prefillDate: otDate,
          preset: {
            hours: otHrs,
            startTime: "14:00",
            endTime: "20:00",
            reason: `${opName} Operator weekly overtime (${wk} > ${policy.weeklyTargetHrs}h)`
          }
        });
      });
    });

    // Auto-Generate Monthly Rotation (OP1 / OP2 alternating D1 <-> D2 weekly, alternating Sat S4, 3rd Sun S3, HK PH -> PH)
    document.getElementById("btn-op-autogen")?.addEventListener("click", () => {
      const activeOps = operators.filter(o => !o.isSubstitute);
      if (activeOps.length < 2) {
        return showToast("Need at least 2 active operators (e.g. OP1 & OP2) to auto-generate rotation.", "error");
      }
      const [op1, op2] = activeOps;
      let weekIdx = 0;
      for (const d of dates) {
        if (d.dow === 1 && d.dayNum > 1) weekIdx++;
        const ph = Boolean(state.holidays[d.dateStr]);
        const op1IsD1 = weekIdx % 2 === 0;
        let c1 = "OFF";
        let c2 = "OFF";
        if (ph) {
          c1 = "PH";
          c2 = "PH";
        } else if (d.dow >= 1 && d.dow <= 5) {
          c1 = op1IsD1 ? "D1" : "D2";
          c2 = op1IsD1 ? "D2" : "D1";
        } else if (d.dow === 6) {
          // Operator who worked D1 (evening) takes Sat S4; the D2 (overnight) operator gets Sat OFF
          c1 = op1IsD1 ? "S4" : "OFF";
          c2 = op1IsD1 ? "OFF" : "S4";
        } else if (isThirdSunday(d.dateStr)) {
          // Operator who had Sat OFF covers 3rd Sunday S3 shift
          c1 = op1IsD1 ? "OFF" : "S3";
          c2 = op1IsD1 ? "S3" : "OFF";
        }
        draftMap[d.dateStr][op1.name] = c1;
        draftMap[d.dateStr][op2.name] = c2;
        dirtyDates.add(d.dateStr);
      }
      showToast(`Generated ${yearMonth} D1/D2/S4/S3/PH rotation for ${op1.name} & ${op2.name}. Click Save & Sync Roster.`, "info");
      render();
    });

    document.getElementById("btn-op-clear")?.addEventListener("click", async () => {
      const ok = await confirmModal({
        title: `Clear Operator Shifts for ${yearMonth}?`,
        message: "This clears all dropdowns for this month in the editor. Click Save afterwards to commit.",
        confirmText: "Clear Editor",
        tone: "danger"
      });
      if (!ok) return;
      for (const d of dates) {
        for (const op of operators) draftMap[d.dateStr][op.name] = "";
        dirtyDates.add(d.dateStr);
      }
      render();
    });

    document.getElementById("btn-op-discard")?.addEventListener("click", () => onDataChanged(yearMonth));

    document.getElementById("btn-op-save")?.addEventListener("click", async () => {
      const btn = document.getElementById("btn-op-save");
      btn.disabled = true;
      btn.textContent = "Saving...";
      try {
        const batch = writeBatch(db);
        const gcalEvents = [];

        for (const dateStr of dirtyDates) {
          const existing = state.rosterMap[dateStr] || {};
          const opMap = { ...draftMap[dateStr] };

          // Derive UAT Primary (D1) & PROD Primary (D2/S4/S5/S3) cleanly from operator shifts
          const d1Ops = operators.filter(o => opMap[o.name] === "D1").map(o => o.name);
          const prdOps = operators.filter(o => ["D2", "S4", "S5", "S3"].includes(opMap[o.name])).map(o => o.name);
          const s3Ops = operators.filter(o => opMap[o.name] === "S3").map(o => o.name);

          // Keep non-operator engineer assignments intact if no operator is on shift
          const prevUatIsOp = !existing.uatPrimary || operators.some(o => o.name === existing.uatPrimary) || /^opers?$/i.test(existing.uatPrimary);
          const prevPrdIsOp = !existing.prdPrimary || operators.some(o => o.name === existing.prdPrimary) || /^opers?$/i.test(existing.prdPrimary);

          const nextUat = d1Ops.length ? d1Ops.join(" / ") : (prevUatIsOp ? "" : existing.uatPrimary);
          const nextPrd = prdOps.length ? prdOps.join(" / ") : (prevPrdIsOp ? "" : existing.prdPrimary);

          let nextRemarks = existing.remarks || "";
          if (s3Ops.length) {
            const tag = `3rd Sunday Shift (S3): ${s3Ops.join(" / ")}`;
            if (!nextRemarks.includes("S3")) nextRemarks = nextRemarks ? `${nextRemarks} | ${tag}` : tag;
          }

          const payload = {
            date: dateStr,
            month: dateStr.slice(0, 7),
            uatPrimary: nextUat,
            uatBackup: existing.uatBackup || "",
            prdPrimary: nextPrd,
            prdBackup: existing.prdBackup || "",
            officeDuty: existing.officeDuty || "",
            remarks: nextRemarks,
            operatorShifts: opMap,
            updatedBy: state.user.email,
            updatedAt: serverTimestamp()
          };
          batch.set(doc(db, "roster", dateStr), payload, { merge: true });
          gcalEvents.push(...buildRosterDayEvents(dateStr, payload, state.holidays));
        }

        await batch.commit();
        await addDoc(collection(db, "audit_logs"), {
          actorEmail: state.user.email,
          actorName: state.user.name,
          action: "OPERATOR_ROSTER_UPDATE",
          targetCollection: "roster",
          details: `Updated ${dirtyDates.size} Operator Shift day(s) in ${yearMonth}`,
          timestamp: serverTimestamp()
        });
        await tryAutoSyncShared?.(gcalEvents);
        showToast(`Saved ${dirtyDates.size} Operator Shift day(s) & synced to Roster!`, "success");
        await onDataChanged(yearMonth);
      } catch (err) {
        showToast(`Save failed: ${err.message}`, "error");
        btn.disabled = false;
        btn.textContent = "Save & Sync Roster";
      }
    });
  }

  // Register dirty-check hook so switching tabs/months warns about unsaved edits
  ctx.onRegisterOpTools?.({ hasUnsaved: () => dirtyDates.size > 0 });
  render();
}
