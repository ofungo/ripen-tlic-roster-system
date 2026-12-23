import {
  collection, getDocs, query, where
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";
import { db } from "./firebase-config.js";
import { esc, shiftMonth, getMonthDates } from "./roster.js";
import { computeBalances } from "./ot.js";
import { getOperatorPolicy, getOperatorProfiles, computeOperatorMonthStats } from "./operators.js";
import { icon, avatarBadge } from "./icons.js";

let activeCharts = [];

function destroyCharts() {
  for (const ch of activeCharts) {
    try { ch.destroy(); } catch (_) {}
  }
  activeCharts = [];
}

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function splitNames(raw) {
  if (!raw || raw === "-") return [];
  return String(raw)
    .split(/[\/&,]+/)
    .map(s => s.trim())
    .filter(s => s && s !== "-");
}

function getDow(dateStr) {
  const [y, m, d] = dateStr.split("-").map(Number);
  return new Date(y, m - 1, d).getDay();
}

async function fetchRosterRange(startMonth, endMonth) {
  const q = query(
    collection(db, "roster"),
    where("month", ">=", startMonth),
    where("month", "<=", endMonth)
  );
  const snap = await getDocs(q);
  const list = snap.docs.map(d => ({ id: d.id, ...d.data() }));
  list.sort((a, b) => (a.date || a.id).localeCompare(b.date || b.id));
  return list;
}

function computeFairness(rosterList) {
  const map = new Map();
  const ensure = (name) => {
    if (!map.has(name)) {
      map.set(name, {
        name, uatPri: 0, uatBak: 0, prdPri: 0, prdBak: 0,
        satPrd: 0, monthEnd: 0, totalAssigned: 0
      });
    }
    return map.get(name);
  };

  for (const r of rosterList) {
    const dateStr = r.date || r.id;
    const isSat = getDow(dateStr) === 6;
    const isMonthEnd = /monthend|month\s*end/i.test(r.remarks || "");

    for (const n of splitNames(r.uatPrimary)) { const s = ensure(n); s.uatPri++; s.totalAssigned++; }
    for (const n of splitNames(r.uatBackup)) { const s = ensure(n); s.uatBak++; s.totalAssigned++; }
    for (const n of splitNames(r.prdPrimary)) {
      const s = ensure(n); s.prdPri++; s.totalAssigned++;
      if (isSat) s.satPrd++;
      if (isMonthEnd) s.monthEnd++;
    }
    for (const n of splitNames(r.prdBackup)) { const s = ensure(n); s.prdBak++; s.totalAssigned++; }
  }

  return [...map.values()].sort((a, b) => b.prdPri - a.prdPri || b.totalAssigned - a.totalAssigned);
}

export async function renderReportsPage(container, ctx) {
  const { state, showToast, getHKToday } = ctx;
  const todayStr = getHKToday();
  const curMonth = todayStr.slice(0, 7);
  const curYear = todayStr.slice(0, 4);
  const fullDayHrs = Number(state.settings.fullDayHours || 9.0);
  const alertHrs = Number(state.settings.highBalanceAlertHrs || 45);

  if (!state.reportUi) {
    state.reportUi = {
      startMonth: `${curYear}-01`,
      endMonth: curMonth,
      staffEmail: "ALL",
      includePending: false
    };
  }

  const ui = state.reportUi;
  container.innerHTML = `<div class="app-card p-10 text-center text-sm text-slate-500 flex items-center justify-center gap-2">${icon("refresh", "w-4 h-4 animate-spin text-indigo-600")}<span>Loading analytics &amp; shift fairness data...</span></div>`;

  let rosterRange = [];
  try {
    rosterRange = await fetchRosterRange(ui.startMonth, ui.endMonth);
  } catch (err) {
    showToast(`Failed to load roster data: ${err.message}`, "error");
  }

  const allowedStatuses = ui.includePending ? ["APPROVED", "PENDING"] : ["APPROVED"];
  const periodOt = state.otRecords.filter(r => {
    if (!allowedStatuses.includes(r.status)) return false;
    if (r.month < ui.startMonth || r.month > ui.endMonth) return false;
    if (ui.staffEmail !== "ALL" && r.userEmail !== ui.staffEmail) return false;
    return true;
  });

  const liveBalances = computeBalances(state.employees, state.otRecords, fullDayHrs);
  const staffSummaryRows = [...liveBalances.values()]
    .filter(b => ui.staffEmail === "ALL" ? (b.active || b.balance !== 0 || b.earnedApproved > 0) : b.email === ui.staffEmail)
    .map(b => {
      const pEarn = round2(periodOt.filter(r => r.userEmail === b.email && r.type === "EARN").reduce((s, r) => s + Number(r.hours || 0), 0));
      const pClaim = round2(periodOt.filter(r => r.userEmail === b.email && r.type === "CLAIM").reduce((s, r) => s + Number(r.hours || 0), 0));
      return { ...b, periodEarned: pEarn, periodClaimed: pClaim };
    })
    .sort((a, b) => b.balance - a.balance);

  const totalPeriodEarned = round2(periodOt.filter(r => r.type === "EARN").reduce((s, r) => s + Number(r.hours || 0), 0));
  const totalPeriodClaimed = round2(periodOt.filter(r => r.type === "CLAIM").reduce((s, r) => s + Number(r.hours || 0), 0));
  const totalLiveLiability = round2(staffSummaryRows.reduce((s, r) => s + r.balance, 0));

  const catTotals = {};
  for (const r of periodOt) {
    if (r.type !== "EARN") continue;
    const cat = r.category || "Other";
    catTotals[cat] = round2((catTotals[cat] || 0) + Number(r.hours || 0));
  }

  const monthMap = {};
  for (const r of periodOt) {
    if (!monthMap[r.month]) monthMap[r.month] = { earn: 0, claim: 0 };
    if (r.type === "EARN") monthMap[r.month].earn = round2(monthMap[r.month].earn + Number(r.hours || 0));
    if (r.type === "CLAIM") monthMap[r.month].claim = round2(monthMap[r.month].claim + Number(r.hours || 0));
  }
  const sortedMonths = Object.keys(monthMap).sort();

  const fairnessRows = computeFairness(rosterRange);
  const maxPrd = Math.max(1, ...fairnessRows.map(f => f.prdPri));

  const last3Start = shiftMonth(curMonth, -2);
  const isPreset = (s, e) => ui.startMonth === s && ui.endMonth === e;

  container.innerHTML = `
    <!-- Filter & Export Toolbar -->
    <div class="no-print app-card p-4 mb-5 space-y-3 text-xs">
      <div class="flex flex-wrap items-center justify-between gap-3">
        <!-- Quick Period Presets -->
        <div class="flex flex-wrap items-center gap-1.5">
          <button type="button" data-rep-preset="thisMonth" class="px-3 py-1.5 rounded-full font-semibold border transition-colors ${isPreset(curMonth, curMonth) ? "bg-slate-900 text-white border-slate-900" : "bg-white text-slate-600 border-slate-200 hover:bg-slate-50"}">This Month</button>
          <button type="button" data-rep-preset="last3" class="px-3 py-1.5 rounded-full font-semibold border transition-colors ${isPreset(last3Start, curMonth) ? "bg-slate-900 text-white border-slate-900" : "bg-white text-slate-600 border-slate-200 hover:bg-slate-50"}">Last 3 Months</button>
          <button type="button" data-rep-preset="ytd" class="px-3 py-1.5 rounded-full font-semibold border transition-colors ${isPreset(`${curYear}-01`, curMonth) ? "bg-slate-900 text-white border-slate-900" : "bg-white text-slate-600 border-slate-200 hover:bg-slate-50"}">Year to Date (${curYear})</button>
        </div>

        <!-- Export Controls -->
        <div class="flex flex-wrap items-center gap-2">
          <button id="btn-export-xlsx" class="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-semibold shadow-sm transition-colors">
            ${icon("download", "w-3.5 h-3.5")}<span>Excel (.xlsx)</span>
          </button>
          <button id="btn-export-csv" class="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-white hover:bg-slate-50 border border-slate-200 text-slate-700 font-semibold transition-colors">
            ${icon("fileText", "w-3.5 h-3.5 text-slate-500")}<span>CSV</span>
          </button>
          <button id="btn-print-rep" class="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-white hover:bg-slate-50 border border-slate-200 text-slate-700 font-semibold transition-colors">
            ${icon("printer", "w-3.5 h-3.5 text-slate-500")}<span>Print / PDF</span>
          </button>
        </div>
      </div>

      <div class="flex flex-wrap items-center gap-2.5 pt-3 border-t border-slate-100">
        <span class="text-slate-400 font-semibold">Range:</span>
        <input id="rep-start" type="month" value="${esc(ui.startMonth)}" class="border border-slate-200 rounded-xl px-2.5 py-1.5 font-mono bg-white" />
        <span class="text-slate-400">to</span>
        <input id="rep-end" type="month" value="${esc(ui.endMonth)}" class="border border-slate-200 rounded-xl px-2.5 py-1.5 font-mono bg-white" />
        <select id="rep-staff" class="border border-slate-200 rounded-xl px-2.5 py-1.5 bg-white">
          <option value="ALL" ${ui.staffEmail === "ALL" ? "selected" : ""}>All Staff</option>
          ${state.employees.map(e => `<option value="${esc(e.email)}" ${ui.staffEmail === e.email ? "selected" : ""}>${esc(e.name)}</option>`).join("")}
        </select>
        <label class="inline-flex items-center gap-1.5 text-slate-600 cursor-pointer ml-1">
          <input id="rep-pending" type="checkbox" ${ui.includePending ? "checked" : ""} class="rounded text-indigo-600" /> Include Pending
        </label>
        <button id="rep-apply" class="px-3.5 py-1.5 bg-indigo-600 hover:bg-indigo-700 text-white font-semibold rounded-xl transition-colors">Apply Filter</button>
      </div>
    </div>

    <!-- Print Header -->
    <div class="hidden print:block mb-4">
      <h1 class="text-xl font-bold">RIPEN-TLIC Shift Roster &amp; OT Report</h1>
      <p class="text-xs text-slate-600">Period: ${esc(ui.startMonth)} to ${esc(ui.endMonth)} · Generated on ${todayStr}</p>
    </div>

    <!-- KPI Summary -->
    <div class="grid grid-cols-2 lg:grid-cols-4 gap-3 sm:gap-4 mb-6">
      <div class="app-card p-4 sm:p-5">
        <div class="flex items-center justify-between text-[11px] font-bold uppercase tracking-wider text-slate-400">
          <span>Period Earned OT</span>
          <span class="w-7 h-7 rounded-lg bg-emerald-50 text-emerald-600 flex items-center justify-center">${icon("plus", "w-4 h-4")}</span>
        </div>
        <div class="text-2xl font-extrabold font-mono text-emerald-700 mt-1.5">+${totalPeriodEarned}h</div>
        <div class="text-xs text-slate-400 mt-0.5">${periodOt.filter(r => r.type === "EARN").length} entries (${ui.startMonth} → ${ui.endMonth})</div>
      </div>

      <div class="app-card p-4 sm:p-5">
        <div class="flex items-center justify-between text-[11px] font-bold uppercase tracking-wider text-slate-400">
          <span>Period Claimed OT</span>
          <span class="w-7 h-7 rounded-lg bg-rose-50 text-rose-600 flex items-center justify-center">${icon("minus", "w-4 h-4")}</span>
        </div>
        <div class="text-2xl font-extrabold font-mono text-rose-600 mt-1.5">-${totalPeriodClaimed}h</div>
        <div class="text-xs text-slate-400 mt-0.5">${periodOt.filter(r => r.type === "CLAIM").length} claims (${round2(totalPeriodClaimed / fullDayHrs)} days)</div>
      </div>

      <div class="app-card p-4 sm:p-5">
        <div class="flex items-center justify-between text-[11px] font-bold uppercase tracking-wider text-slate-400">
          <span>Period Net Change</span>
          <span class="w-7 h-7 rounded-lg bg-indigo-50 text-indigo-600 flex items-center justify-center">${icon("chart", "w-4 h-4")}</span>
        </div>
        <div class="text-2xl font-extrabold font-mono ${totalPeriodEarned - totalPeriodClaimed >= 0 ? "text-indigo-700" : "text-emerald-700"} mt-1.5">
          ${totalPeriodEarned - totalPeriodClaimed >= 0 ? "+" : ""}${round2(totalPeriodEarned - totalPeriodClaimed)}h
        </div>
        <div class="text-xs text-slate-400 mt-0.5">Earned minus Claimed</div>
      </div>

      <div class="app-card p-4 sm:p-5">
        <div class="flex items-center justify-between text-[11px] font-bold uppercase tracking-wider text-amber-700">
          <span>Team OT Liability</span>
          <span class="w-7 h-7 rounded-lg bg-amber-50 text-amber-600 flex items-center justify-center">${icon("wallet", "w-4 h-4")}</span>
        </div>
        <div class="text-2xl font-extrabold font-mono text-slate-900 mt-1.5">${totalLiveLiability}h</div>
        <div class="text-xs text-slate-500 mt-0.5">${round2(totalLiveLiability / fullDayHrs)} equiv. days unconsumed</div>
      </div>
    </div>

    <!-- Charts Row -->
    <div class="grid grid-cols-1 lg:grid-cols-3 gap-5 mb-6">
      <div class="app-card p-5 print-break">
        <h3 class="font-bold text-slate-900 text-sm mb-3">Earned OT by Category</h3>
        <div class="h-60 relative">
          ${Object.keys(catTotals).length ? `<canvas id="chart-cat"></canvas>` : `<p class="text-xs text-slate-400 pt-20 text-center">No earned OT in selected period.</p>`}
        </div>
      </div>

      <div class="app-card p-5 print-break">
        <h3 class="font-bold text-slate-900 text-sm mb-3">Monthly Earned vs. Claimed (hrs)</h3>
        <div class="h-60 relative">
          ${sortedMonths.length ? `<canvas id="chart-monthly"></canvas>` : `<p class="text-xs text-slate-400 pt-20 text-center">No monthly OT data in range.</p>`}
        </div>
      </div>

      <div class="app-card p-5 print-break">
        <h3 class="font-bold text-slate-900 text-sm mb-3">Current Balance by Staff</h3>
        <div class="h-60 relative">
          ${staffSummaryRows.length ? `<canvas id="chart-balance"></canvas>` : `<p class="text-xs text-slate-400 pt-20 text-center">No staff balance data.</p>`}
        </div>
      </div>
    </div>

    <!-- Staff OT Balance Table -->
    <div class="app-card overflow-hidden mb-6 print-break">
      <div class="px-5 py-4 border-b border-slate-100 flex flex-wrap items-center justify-between gap-2">
        <h3 class="font-bold text-slate-900 text-sm">Staff OT Balance Summary</h3>
        <span class="text-xs text-slate-400">1 Full Day = ${fullDayHrs}h · High Balance Alert ≥ ${alertHrs}h</span>
      </div>
      <div class="overflow-x-auto">
        <table class="w-full text-xs text-left min-w-[740px]">
          <thead class="bg-slate-50/90 text-slate-500 border-b border-slate-200">
            <tr>
              <th class="px-4 py-3 font-bold">Staff</th>
              <th class="px-4 py-3 font-bold">Team</th>
              <th class="px-4 py-3 text-right font-bold">Opening</th>
              <th class="px-4 py-3 text-right font-bold">Period Earned</th>
              <th class="px-4 py-3 text-right font-bold">Period Claimed</th>
              <th class="px-4 py-3 text-right font-bold">All-Time Earned</th>
              <th class="px-4 py-3 text-right font-bold">All-Time Claimed</th>
              <th class="px-4 py-3 text-right font-bold">Current Balance</th>
              <th class="px-4 py-3 text-right font-bold">Equiv. Days</th>
            </tr>
          </thead>
          <tbody class="divide-y divide-slate-100">
            ${staffSummaryRows.map(b => `
              <tr class="hover:bg-slate-50/80 transition-colors">
                <td class="px-4 py-3">
                  <div class="flex items-center gap-2">
                    ${avatarBadge(b.name, "xs")}
                    <span class="font-semibold text-slate-800">${esc(b.name)}</span>
                  </div>
                </td>
                <td class="px-4 py-3 text-slate-500">${esc(b.team || "-")}</td>
                <td class="px-4 py-3 text-right font-mono text-slate-600">${b.opening}h</td>
                <td class="px-4 py-3 text-right font-mono text-emerald-700 font-semibold">+${b.periodEarned}h</td>
                <td class="px-4 py-3 text-right font-mono text-rose-600 font-semibold">-${b.periodClaimed}h</td>
                <td class="px-4 py-3 text-right font-mono text-slate-600">${b.earnedApproved}h</td>
                <td class="px-4 py-3 text-right font-mono text-slate-600">${b.claimedApproved}h</td>
                <td class="px-4 py-3 text-right font-mono font-extrabold">
                  <span class="${b.balance >= alertHrs ? "px-2 py-0.5 rounded-full bg-rose-50 text-rose-700" : "text-slate-900"}">${b.balance}h</span>
                </td>
                <td class="px-4 py-3 text-right font-mono text-slate-500">${b.equivDays} d</td>
              </tr>
            `).join("")}
          </tbody>
        </table>
      </div>
    </div>

      <!-- Operator Workload & Target Summary (OP1 / OP2 / OP3) -->
      ${(() => {
        const opPolicy = getOperatorPolicy(state.settings);
        const operators = getOperatorProfiles(state);
        const rangeMap = {};
        for (const r of rosterRange) rangeMap[r.date || r.id] = r;

        // Collect all months from startMonth..endMonth
        const months = [];
        let mCur = ui.startMonth;
        let guard = 0;
        while (mCur <= ui.endMonth && guard < 24) {
          months.push(mCur);
          mCur = shiftMonth(mCur, 1);
          guard++;
        }

        const aggByOp = new Map(operators.map(o => [o.name, {
          name: o.name, isSubstitute: o.isSubstitute, workDays: 0, phDays: 0, shiftHrs: 0, phHrs: 0,
          totalHrs: 0, weeklyOt: 0, activeMonths: 0, mix: { D1: 0, D2: 0, S3: 0, S4: 0, PH: 0, OFF: 0 }
        }]));

        for (const ym of months) {
          const st = computeOperatorMonthStats(getMonthDates(ym), rangeMap, operators, opPolicy, state.holidays);
          for (const op of st.opStats) {
            const a = aggByOp.get(op.name);
            if (!a) continue;
            if (op.workDays > 0 || op.phDays > 0) a.activeMonths++;
            a.workDays += op.workDays;
            a.phDays += op.phDays;
            a.shiftHrs += op.shiftHrs;
            a.phHrs += op.phHrs;
            a.totalHrs += op.totalHrs;
            a.weeklyOt += op.totalWeeklyOt;
            for (const k of Object.keys(a.mix)) a.mix[k] += (op.mix[k] || 0);
          }
        }
        window.__lastOpWorkloadRows = [...aggByOp.values()];
        const hasAnyOp = window.__lastOpWorkloadRows.some(r => r.workDays > 0 || r.phDays > 0);
        if (!hasAnyOp) return "";

        return `
        <div class="app-card overflow-hidden mb-6 print-break">
          <div class="px-5 py-4 border-b border-slate-100 flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 class="font-bold text-slate-900 text-sm">Operator Workload &amp; Target Summary (${esc(ui.startMonth)} → ${esc(ui.endMonth)})</h3>
              <p class="text-[11px] text-slate-400">Baseline: ${opPolicy.weeklyTargetHrs}h/wk · ${opPolicy.monthlyTargetHrs}h/mo · PH Credit @ ${opPolicy.phCreditHrs}h</p>
            </div>
          </div>
          <div class="overflow-x-auto">
            <table class="w-full text-xs text-left min-w-[760px]">
              <thead class="bg-slate-50/90 text-slate-500 border-b border-slate-200">
                <tr>
                  <th class="px-4 py-3 font-bold">Operator</th>
                  <th class="px-3 py-3 text-right font-bold">Work Days</th>
                  <th class="px-3 py-3 text-right font-bold">PH Days</th>
                  <th class="px-3 py-3 text-right font-bold">Shift Hrs</th>
                  <th class="px-3 py-3 text-right font-bold">PH Credit</th>
                  <th class="px-3 py-3 text-right font-bold text-indigo-700">Total Hrs</th>
                  <th class="px-3 py-3 text-right font-bold">Target</th>
                  <th class="px-3 py-3 text-right font-bold">Weekly OT (&gt;${opPolicy.weeklyTargetHrs}h)</th>
                  <th class="px-4 py-3 text-right font-bold">Shift Mix (D1/D2/S3/S4)</th>
                </tr>
              </thead>
              <tbody class="divide-y divide-slate-100">
                ${window.__lastOpWorkloadRows.map(o => {
                  const target = o.isSubstitute ? null : opPolicy.monthlyTargetHrs * Math.max(1, o.activeMonths);
                  return `
                    <tr class="hover:bg-slate-50/80 transition-colors">
                      <td class="px-4 py-3">
                        <div class="flex items-center gap-2">
                          ${avatarBadge(o.name, "xs")}
                          <span class="font-bold text-slate-900">${esc(o.name)}</span>
                          <span class="text-[10px] text-slate-400">${o.isSubstitute ? "Substitute" : "Active"}</span>
                        </div>
                      </td>
                      <td class="px-3 py-3 text-right font-mono">${o.workDays}</td>
                      <td class="px-3 py-3 text-right font-mono text-rose-600">${o.phDays}</td>
                      <td class="px-3 py-3 text-right font-mono">${o.shiftHrs}h</td>
                      <td class="px-3 py-3 text-right font-mono text-slate-500">${o.phHrs}h</td>
                      <td class="px-3 py-3 text-right font-mono font-extrabold text-indigo-700">${o.totalHrs}h</td>
                      <td class="px-3 py-3 text-right font-mono text-slate-500">${target === null ? "—" : `${target}h`}</td>
                      <td class="px-3 py-3 text-right font-mono font-bold ${o.weeklyOt > 0 ? "text-rose-600" : "text-emerald-600"}">${o.isSubstitute ? "—" : o.weeklyOt > 0 ? `+${o.weeklyOt}h` : "0h"}</td>
                      <td class="px-4 py-3 text-right font-mono text-[11px] text-slate-600">${o.mix.D1} / ${o.mix.D2} / ${o.mix.S3} / ${o.mix.S4}</td>
                    </tr>`;
                }).join("")}
              </tbody>
            </table>
          </div>
        </div>`;
      })()}

      <!-- Shift Fairness Analytics Table -->
      <div class="app-card overflow-hidden print-break">
      <div class="px-5 py-4 border-b border-slate-100 flex flex-wrap items-center justify-between gap-2">
        <h3 class="font-bold text-slate-900 text-sm">Shift Fairness Analytics (${esc(ui.startMonth)} → ${esc(ui.endMonth)})</h3>
        <span class="text-xs text-slate-400">${rosterRange.length} rostered day(s) analyzed</span>
      </div>
      <div class="overflow-x-auto">
        <table class="w-full text-xs text-left min-w-[700px]">
          <thead class="bg-slate-50/90 text-slate-500 border-b border-slate-200">
            <tr>
              <th class="px-4 py-3 font-bold">Staff</th>
              <th class="px-4 py-3 text-right font-bold">UAT Pri</th>
              <th class="px-4 py-3 text-right font-bold">UAT Bak</th>
              <th class="px-4 py-3 font-bold text-indigo-700">PROD Primary Share</th>
              <th class="px-4 py-3 text-right font-bold">PROD Bak</th>
              <th class="px-4 py-3 text-right font-bold text-violet-700">Sat PROD</th>
              <th class="px-4 py-3 text-right font-bold text-amber-700">Month-End</th>
              <th class="px-4 py-3 text-right font-bold">Total Slots</th>
            </tr>
          </thead>
          <tbody class="divide-y divide-slate-100">
            ${fairnessRows.length === 0
              ? `<tr><td colspan="8" class="px-4 py-8 text-center text-slate-400">No roster data found in this date range.</td></tr>`
              : fairnessRows.map(f => {
                  const pct = Math.round((f.prdPri / maxPrd) * 100);
                  return `
                    <tr class="hover:bg-slate-50/80 transition-colors">
                      <td class="px-4 py-3">
                        <div class="flex items-center gap-2">
                          ${avatarBadge(f.name, "xs")}
                          <span class="font-semibold text-slate-800">${esc(f.name)}</span>
                        </div>
                      </td>
                      <td class="px-4 py-3 text-right font-mono">${f.uatPri}</td>
                      <td class="px-4 py-3 text-right font-mono text-slate-400">${f.uatBak}</td>
                      <td class="px-4 py-3 min-w-[160px]">
                        <div class="flex items-center gap-2.5">
                          <span class="font-mono font-bold text-indigo-700 w-6 text-right">${f.prdPri}</span>
                          <div class="flex-1 bg-slate-100 rounded-full h-2 overflow-hidden">
                            <div class="bg-indigo-500 h-2 rounded-full" style="width:${pct}%"></div>
                          </div>
                        </div>
                      </td>
                      <td class="px-4 py-3 text-right font-mono text-slate-400">${f.prdBak}</td>
                      <td class="px-4 py-3 text-right font-mono font-bold text-violet-700">${f.satPrd}</td>
                      <td class="px-4 py-3 text-right font-mono font-bold text-amber-700">${f.monthEnd}</td>
                      <td class="px-4 py-3 text-right font-mono font-bold text-slate-800">${f.totalAssigned}</td>
                    </tr>`;
                }).join("")}
          </tbody>
        </table>
      </div>
    </div>
  `;

  // Render Charts (Chart.js 4.4.4 with Dark Mode adaptation)
  destroyCharts();
  if (window.Chart) {
    const isDark = document.documentElement.classList.contains("dark");
    const gridClr = isDark ? "rgba(148,163,184,0.14)" : "rgba(15,23,42,0.06)";
    const textClr = isDark ? "#cbd5e1" : "#64748b";
    const donutBorder = isDark ? "#111827" : "#ffffff";

    window.Chart.defaults.font.family = '"Plus Jakarta Sans", system-ui, sans-serif';
    window.Chart.defaults.color = textClr;
    const palette = ["#4f46e5", "#0284c7", "#10b981", "#f59e0b", "#f43f5e", "#8b5cf6", "#06b6d4", "#ec4899", "#64748b"];

    if (Object.keys(catTotals).length) {
      activeCharts.push(new window.Chart(document.getElementById("chart-cat"), {
        type: "doughnut",
        data: {
          labels: Object.keys(catTotals),
          datasets: [{ data: Object.values(catTotals), backgroundColor: palette, borderWidth: 2, borderColor: donutBorder }]
        },
        options: { cutout: "64%", responsive: true, maintainAspectRatio: false, plugins: { legend: { position: "bottom", labels: { color: textClr, boxWidth: 10, padding: 12, font: { size: 11 } } } } }
      }));
    }

    if (sortedMonths.length) {
      activeCharts.push(new window.Chart(document.getElementById("chart-monthly"), {
        type: "bar",
        data: {
          labels: sortedMonths,
          datasets: [
            { label: "Earned (h)", data: sortedMonths.map(m => monthMap[m].earn), backgroundColor: "#10b981", borderRadius: 6, maxBarThickness: 28 },
            { label: "Claimed (h)", data: sortedMonths.map(m => monthMap[m].claim), backgroundColor: "#f43f5e", borderRadius: 6, maxBarThickness: 28 }
          ]
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          plugins: { legend: { position: "bottom", labels: { color: textClr, boxWidth: 10, padding: 12, font: { size: 11 } } } },
          scales: {
            x: { ticks: { color: textClr }, grid: { display: false } },
            y: { beginAtZero: true, ticks: { color: textClr }, grid: { color: gridClr } }
          }
        }
      }));
    }

    if (staffSummaryRows.length) {
      activeCharts.push(new window.Chart(document.getElementById("chart-balance"), {
        type: "bar",
        data: {
          labels: staffSummaryRows.map(b => b.name),
          datasets: [{
            label: "Balance (h)",
            data: staffSummaryRows.map(b => b.balance),
            backgroundColor: staffSummaryRows.map(b => b.balance >= alertHrs * 1.6 ? "#e11d48" : b.balance >= alertHrs ? "#f59e0b" : "#4f46e5"),
            borderRadius: 6,
            maxBarThickness: 20
          }]
        },
        options: {
          indexAxis: "y",
          responsive: true,
          maintainAspectRatio: false,
          plugins: { legend: { display: false } },
          scales: {
            x: { beginAtZero: true, ticks: { color: textClr }, grid: { color: gridClr } },
            y: { ticks: { color: textClr }, grid: { display: false } }
          }
        }
      }));
    }
  }

  // Preset buttons
  container.querySelectorAll("[data-rep-preset]").forEach(btn => {
    btn.addEventListener("click", () => {
      const p = btn.dataset.repPreset;
      if (p === "thisMonth") { ui.startMonth = curMonth; ui.endMonth = curMonth; }
      else if (p === "last3") { ui.startMonth = last3Start; ui.endMonth = curMonth; }
      else if (p === "ytd") { ui.startMonth = `${curYear}-01`; ui.endMonth = curMonth; }
      renderReportsPage(container, ctx);
    });
  });

  document.getElementById("rep-apply").addEventListener("click", () => {
    const s = document.getElementById("rep-start").value;
    const e = document.getElementById("rep-end").value;
    if (s > e) return showToast("Start month cannot be after End month.", "error");
    ui.startMonth = s;
    ui.endMonth = e;
    ui.staffEmail = document.getElementById("rep-staff").value;
    ui.includePending = document.getElementById("rep-pending").checked;
    renderReportsPage(container, ctx);
  });

  document.getElementById("btn-print-rep").addEventListener("click", () => window.print());

  document.getElementById("btn-export-csv").addEventListener("click", () => {
    const headers = ["Date", "Staff", "Email", "Type", "Category", "TicketRef", "StartTime", "EndTime", "Hours", "Status", "ApprovedBy", "Reason"];
    const rows = periodOt.map(r => [
      r.date, r.userName, r.userEmail, r.type, r.category || r.dayType || "",
      r.ticketRef || "", r.startTime || "", r.endTime || "",
      r.type === "CLAIM" ? -Math.abs(r.hours) : r.hours,
      r.status, r.approvedByName || "", (r.reason || "").replace(/\n/g, " ")
    ]);
    const csv = [headers, ...rows]
      .map(row => row.map(v => `"${String(v ?? "").replace(/"/g, '""')}"`).join(","))
      .join("\n");
    const blob = new Blob(["\uFEFF" + csv], { type: "text/csv;charset=utf-8;" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `TWS_OT_Ledger_${ui.startMonth}_to_${ui.endMonth}.csv`;
    a.click();
    showToast("CSV exported!", "success");
  });

  document.getElementById("btn-export-xlsx").addEventListener("click", () => {
    if (!window.XLSX) return showToast("SheetJS library not loaded. Check index.html CDN script.", "error");
    const wb = window.XLSX.utils.book_new();

    const wsSummary = window.XLSX.utils.json_to_sheet(staffSummaryRows.map(b => ({
      Staff: b.name, Email: b.email, Team: b.team,
      "Opening Bal (h)": b.opening, "Period Earned (h)": b.periodEarned,
      "Period Claimed (h)": b.periodClaimed, "All-Time Earned (h)": b.earnedApproved,
      "All-Time Claimed (h)": b.claimedApproved, "Current Balance (h)": b.balance,
      "Equiv Days (9h)": b.equivDays
    })));
    window.XLSX.utils.book_append_sheet(wb, wsSummary, "Balance Summary");

    const wsLedger = window.XLSX.utils.json_to_sheet(periodOt.map(r => ({
      Date: r.date, Staff: r.userName, Type: r.type, Category: r.category || r.dayType || "",
      "Ticket Ref": r.ticketRef || "", Start: r.startTime || "", End: r.endTime || "",
      "Hours (+/-)": r.type === "CLAIM" ? -Math.abs(r.hours) : r.hours,
      Status: r.status, "Approved By": r.approvedByName || "", Remarks: r.reason || ""
    })));
    window.XLSX.utils.book_append_sheet(wb, wsLedger, "OT Ledger");

    if (window.__lastOpWorkloadRows?.length) {
      const wsOp = window.XLSX.utils.json_to_sheet(window.__lastOpWorkloadRows.map(o => ({
        Operator: o.name, Role: o.isSubstitute ? "Substitute" : "Active",
        "Work Days": o.workDays, "PH Days": o.phDays, "Shift Hrs": o.shiftHrs,
        "PH Credit Hrs": o.phHrs, "Total Hrs": o.totalHrs, "Weekly OT (>54h)": o.weeklyOt,
        D1: o.mix.D1, D2: o.mix.D2, S3: o.mix.S3, S4: o.mix.S4, PH: o.mix.PH, OFF: o.mix.OFF
      })));
      window.XLSX.utils.book_append_sheet(wb, wsOp, "Operator Workload");
    }

    const wsFair = window.XLSX.utils.json_to_sheet(fairnessRows.map(f => ({
      Staff: f.name, "UAT Primary": f.uatPri, "UAT Backup": f.uatBak,
      "PROD Primary": f.prdPri, "PROD Backup": f.prdBak,
      "Saturday PROD": f.satPrd, "Month-End": f.monthEnd, "Total Slots": f.totalAssigned
    })));
    window.XLSX.utils.book_append_sheet(wb, wsFair, "Shift Fairness");

    const wsRoster = window.XLSX.utils.json_to_sheet(rosterRange.map(r => ({
      Date: r.date || r.id, "UAT Primary": r.uatPrimary || "", "UAT Backup": r.uatBackup || "",
      "PROD Primary": r.prdPrimary || "", "PROD Backup": r.prdBackup || "",
      "Office Duty": r.officeDuty || "", Remarks: r.remarks || ""
    })));
    window.XLSX.utils.book_append_sheet(wb, wsRoster, "Roster Schedule");

    window.XLSX.writeFile(wb, `TWS_Roster_OT_Report_${ui.startMonth}_to_${ui.endMonth}.xlsx`);
    showToast("Excel report downloaded!", "success");
  });
}
