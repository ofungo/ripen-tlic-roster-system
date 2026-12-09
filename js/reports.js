import {
  collection, getDocs, query, where
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";
import { db } from "./firebase-config.js";
import { esc } from "./roster.js";
import { computeBalances } from "./ot.js";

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

    for (const n of splitNames(r.uatPrimary)) {
      const s = ensure(n);
      s.uatPri++;
      s.totalAssigned++;
    }
    for (const n of splitNames(r.uatBackup)) {
      const s = ensure(n);
      s.uatBak++;
      s.totalAssigned++;
    }
    for (const n of splitNames(r.prdPrimary)) {
      const s = ensure(n);
      s.prdPri++;
      s.totalAssigned++;
      if (isSat) s.satPrd++;
      if (isMonthEnd) s.monthEnd++;
    }
    for (const n of splitNames(r.prdBackup)) {
      const s = ensure(n);
      s.prdBak++;
      s.totalAssigned++;
    }
  }

  return [...map.values()].sort((a, b) => b.prdPri - a.prdPri || b.totalAssigned - a.totalAssigned);
}

export async function renderReportsPage(container, ctx) {
  const { state, showToast, getHKToday } = ctx;
  const todayStr = getHKToday();
  const fullDayHrs = Number(state.settings.fullDayHours || 9.0);
  const alertHrs = Number(state.settings.highBalanceAlertHrs || 45);

  if (!state.reportUi) {
    const curYear = todayStr.slice(0, 4);
    state.reportUi = {
      startMonth: `${curYear}-09`,
      endMonth: todayStr.slice(0, 7),
      staffEmail: "ALL",
      includePending: false
    };
    if (state.reportUi.startMonth > state.reportUi.endMonth) {
      state.reportUi.startMonth = `${curYear}-01`;
    }
  }

  const ui = state.reportUi;
  container.innerHTML = `<div class="bg-white rounded-xl border border-slate-200 p-8 text-center text-sm text-slate-500">Loading reports & shift analytics...</div>`;

  let rosterRange = [];
  try {
    rosterRange = await fetchRosterRange(ui.startMonth, ui.endMonth);
  } catch (err) {
    showToast(`Failed to load roster data: ${err.message}`, "error");
  }

  // Filter OT records for selected period
  const allowedStatuses = ui.includePending ? ["APPROVED", "PENDING"] : ["APPROVED"];
  const periodOt = state.otRecords.filter(r => {
    if (!allowedStatuses.includes(r.status)) return false;
    if (r.month < ui.startMonth || r.month > ui.endMonth) return false;
    if (ui.staffEmail !== "ALL" && r.userEmail !== ui.staffEmail) return false;
    return true;
  });

  // Overall live balances (all-time approved)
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

  // Category aggregation
  const catTotals = {};
  for (const r of periodOt) {
    if (r.type !== "EARN") continue;
    const cat = r.category || "Other";
    catTotals[cat] = round2((catTotals[cat] || 0) + Number(r.hours || 0));
  }

  // Monthly trend aggregation
  const monthMap = {};
  for (const r of periodOt) {
    if (!monthMap[r.month]) monthMap[r.month] = { earn: 0, claim: 0 };
    if (r.type === "EARN") monthMap[r.month].earn = round2(monthMap[r.month].earn + Number(r.hours || 0));
    if (r.type === "CLAIM") monthMap[r.month].claim = round2(monthMap[r.month].claim + Number(r.hours || 0));
  }
  const sortedMonths = Object.keys(monthMap).sort();

  // Shift Fairness
  const fairnessRows = computeFairness(rosterRange);

  container.innerHTML = `
    <!-- Filter & Export Bar -->
    <div class="no-print bg-white rounded-xl border border-slate-200 p-4 mb-5 flex flex-wrap items-center justify-between gap-3 text-xs">
      <div class="flex flex-wrap items-center gap-2">
        <label class="text-slate-500 font-semibold">From</label>
        <input id="rep-start" type="month" value="${esc(ui.startMonth)}" class="border rounded-lg px-2.5 py-1.5" />
        <label class="text-slate-500 font-semibold">To</label>
        <input id="rep-end" type="month" value="${esc(ui.endMonth)}" class="border rounded-lg px-2.5 py-1.5" />
        <select id="rep-staff" class="border rounded-lg px-2.5 py-1.5">
          <option value="ALL" ${ui.staffEmail === "ALL" ? "selected" : ""}>All Staff</option>
          ${state.employees.map(e => `<option value="${esc(e.email)}" ${ui.staffEmail === e.email ? "selected" : ""}>${esc(e.name)}</option>`).join("")}
        </select>
        <label class="inline-flex items-center gap-1.5 text-slate-600 cursor-pointer ml-1">
          <input id="rep-pending" type="checkbox" ${ui.includePending ? "checked" : ""} class="rounded" /> Include Pending
        </label>
        <button id="rep-apply" class="px-3 py-1.5 bg-indigo-600 hover:bg-indigo-700 text-white font-semibold rounded-lg">Apply</button>
      </div>

      <div class="flex flex-wrap items-center gap-2">
        <button id="btn-export-xlsx" class="px-3 py-1.5 bg-emerald-600 hover:bg-emerald-700 text-white font-semibold rounded-lg">
          ⬇ Export Excel (.xlsx)
        </button>
        <button id="btn-export-csv" class="px-3 py-1.5 bg-slate-100 hover:bg-slate-200 text-slate-700 font-semibold rounded-lg">
          ⬇ Ledger CSV
        </button>
        <button id="btn-print-rep" class="px-3 py-1.5 border border-slate-300 hover:bg-slate-50 text-slate-700 font-semibold rounded-lg">
          🖨 Print / PDF
        </button>
      </div>
    </div>

    <!-- Print Header -->
    <div class="hidden print:block mb-4">
      <h1 class="text-xl font-bold">RIPEN-TLIC Shift Roster & OT Report</h1>
      <p class="text-xs text-slate-600">Period: ${esc(ui.startMonth)} to ${esc(ui.endMonth)} · Generated on ${todayStr}</p>
    </div>

    <!-- KPI Summary -->
    <div class="grid grid-cols-2 lg:grid-cols-4 gap-4 mb-6">
      <div class="bg-white rounded-xl border border-slate-200 p-4">
        <div class="text-[11px] font-semibold text-slate-500 uppercase">Period Earned OT</div>
        <div class="text-2xl font-bold text-emerald-700 mt-1">+${totalPeriodEarned}h</div>
        <div class="text-xs text-slate-400">${periodOt.filter(r => r.type === "EARN").length} entries (${ui.startMonth} → ${ui.endMonth})</div>
      </div>
      <div class="bg-white rounded-xl border border-slate-200 p-4">
        <div class="text-[11px] font-semibold text-slate-500 uppercase">Period Claimed OT</div>
        <div class="text-2xl font-bold text-rose-700 mt-1">-${totalPeriodClaimed}h</div>
        <div class="text-xs text-slate-400">${periodOt.filter(r => r.type === "CLAIM").length} claims (${round2(totalPeriodClaimed / fullDayHrs)} days)</div>
      </div>
      <div class="bg-white rounded-xl border border-slate-200 p-4">
        <div class="text-[11px] font-semibold text-slate-500 uppercase">Period Net Change</div>
        <div class="text-2xl font-bold ${totalPeriodEarned - totalPeriodClaimed >= 0 ? "text-indigo-700" : "text-emerald-700"} mt-1">
          ${totalPeriodEarned - totalPeriodClaimed >= 0 ? "+" : ""}${round2(totalPeriodEarned - totalPeriodClaimed)}h
        </div>
        <div class="text-xs text-slate-400">Earned minus Claimed</div>
      </div>
      <div class="bg-white rounded-xl border border-amber-200 p-4">
        <div class="text-[11px] font-semibold text-amber-700 uppercase">Current Unconsumed Liability</div>
        <div class="text-2xl font-bold text-slate-800 mt-1">${totalLiveLiability}h</div>
        <div class="text-xs text-slate-500">${round2(totalLiveLiability / fullDayHrs)} days total across team</div>
      </div>
    </div>

    <!-- Charts Row -->
    <div class="grid grid-cols-1 lg:grid-cols-3 gap-5 mb-6">
      <div class="bg-white rounded-xl border border-slate-200 p-5 print-break">
        <h3 class="font-bold text-slate-800 text-sm mb-3">Earned OT by Category</h3>
        <div class="h-56 relative">
          ${Object.keys(catTotals).length ? `<canvas id="chart-cat"></canvas>` : `<p class="text-xs text-slate-400 pt-16 text-center">No earned OT in selected period.</p>`}
        </div>
      </div>

      <div class="bg-white rounded-xl border border-slate-200 p-5 print-break">
        <h3 class="font-bold text-slate-800 text-sm mb-3">Monthly Earned vs. Claimed (hrs)</h3>
        <div class="h-56 relative">
          ${sortedMonths.length ? `<canvas id="chart-monthly"></canvas>` : `<p class="text-xs text-slate-400 pt-16 text-center">No monthly OT data in range.</p>`}
        </div>
      </div>

      <div class="bg-white rounded-xl border border-slate-200 p-5 print-break">
        <h3 class="font-bold text-slate-800 text-sm mb-3">Current OT Balance by Staff</h3>
        <div class="h-56 relative">
          ${staffSummaryRows.length ? `<canvas id="chart-balance"></canvas>` : `<p class="text-xs text-slate-400 pt-16 text-center">No staff balance data.</p>`}
        </div>
      </div>
    </div>

    <!-- Management Balance Table -->
    <div class="bg-white rounded-xl border border-slate-200 overflow-x-auto mb-6 print-break">
      <div class="px-5 py-3.5 border-b border-slate-100 flex items-center justify-between">
        <h3 class="font-bold text-slate-800 text-sm">Staff OT Balance Summary</h3>
        <span class="text-xs text-slate-400">1 Full Day = ${fullDayHrs}h · Alert ≥ ${alertHrs}h</span>
      </div>
      <table class="w-full text-xs text-left min-w-[700px]">
        <thead class="bg-slate-50 text-slate-600 border-b">
          <tr>
            <th class="px-4 py-2.5">Staff</th>
            <th class="px-4 py-2.5">Team</th>
            <th class="px-4 py-2.5 text-right">Opening (h)</th>
            <th class="px-4 py-2.5 text-right">Period Earned (h)</th>
            <th class="px-4 py-2.5 text-right">Period Claimed (h)</th>
            <th class="px-4 py-2.5 text-right">All-Time Earned</th>
            <th class="px-4 py-2.5 text-right">All-Time Claimed</th>
            <th class="px-4 py-2.5 text-right">Current Balance</th>
            <th class="px-4 py-2.5 text-right">Equiv. Days</th>
          </tr>
        </thead>
        <tbody class="divide-y divide-slate-100">
          ${staffSummaryRows.map(b => `
            <tr class="hover:bg-slate-50">
              <td class="px-4 py-2.5 font-semibold text-slate-800">${esc(b.name)}</td>
              <td class="px-4 py-2.5 text-slate-500">${esc(b.team || "-")}</td>
              <td class="px-4 py-2.5 text-right font-mono">${b.opening}</td>
              <td class="px-4 py-2.5 text-right font-mono text-emerald-700">+${b.periodEarned}</td>
              <td class="px-4 py-2.5 text-right font-mono text-rose-700">-${b.periodClaimed}</td>
              <td class="px-4 py-2.5 text-right font-mono">${b.earnedApproved}</td>
              <td class="px-4 py-2.5 text-right font-mono">${b.claimedApproved}</td>
              <td class="px-4 py-2.5 text-right font-mono font-bold ${b.balance >= alertHrs ? "text-rose-700" : "text-slate-900"}">${b.balance}h</td>
              <td class="px-4 py-2.5 text-right font-mono text-slate-600">${b.equivDays} d</td>
            </tr>
          `).join("")}
        </tbody>
      </table>
    </div>

    <!-- Operator Shift Fairness Table -->
    <div class="bg-white rounded-xl border border-slate-200 overflow-x-auto print-break">
      <div class="px-5 py-3.5 border-b border-slate-100 flex items-center justify-between">
        <h3 class="font-bold text-slate-800 text-sm">Shift Fairness Analytics (${esc(ui.startMonth)} → ${esc(ui.endMonth)})</h3>
        <span class="text-xs text-slate-400">${rosterRange.length} rostered day(s) analyzed</span>
      </div>
      <table class="w-full text-xs text-left min-w-[680px]">
        <thead class="bg-slate-50 text-slate-600 border-b">
          <tr>
            <th class="px-4 py-2.5">Staff</th>
            <th class="px-4 py-2.5 text-right">UAT Primary</th>
            <th class="px-4 py-2.5 text-right">UAT Backup</th>
            <th class="px-4 py-2.5 text-right">PROD Primary</th>
            <th class="px-4 py-2.5 text-right">PROD Backup</th>
            <th class="px-4 py-2.5 text-right text-indigo-700">Sat PROD</th>
            <th class="px-4 py-2.5 text-right text-amber-700">Month-End</th>
            <th class="px-4 py-2.5 text-right">Total Slots</th>
          </tr>
        </thead>
        <tbody class="divide-y divide-slate-100">
          ${fairnessRows.length === 0
            ? `<tr><td colspan="8" class="px-4 py-6 text-center text-slate-400">No roster data found in this date range.</td></tr>`
            : fairnessRows.map(f => `
              <tr class="hover:bg-slate-50">
                <td class="px-4 py-2.5 font-semibold text-slate-800">${esc(f.name)}</td>
                <td class="px-4 py-2.5 text-right font-mono">${f.uatPri}</td>
                <td class="px-4 py-2.5 text-right font-mono text-slate-500">${f.uatBak}</td>
                <td class="px-4 py-2.5 text-right font-mono font-bold text-indigo-700">${f.prdPri}</td>
                <td class="px-4 py-2.5 text-right font-mono text-slate-500">${f.prdBak}</td>
                <td class="px-4 py-2.5 text-right font-mono font-bold text-purple-700">${f.satPrd}</td>
                <td class="px-4 py-2.5 text-right font-mono font-bold text-amber-700">${f.monthEnd}</td>
                <td class="px-4 py-2.5 text-right font-mono font-semibold">${f.totalAssigned}</td>
              </tr>
            `).join("")}
        </tbody>
      </table>
    </div>
  `;

  // --- Render Charts (Chart.js) ---
  destroyCharts();
  if (window.Chart) {
    const palette = ["#4f46e5", "#2563eb", "#f59e0b", "#ef4444", "#10b981", "#8b5cf6", "#ec4899", "#06b6d4", "#64748b"];

    if (Object.keys(catTotals).length) {
      activeCharts.push(new window.Chart(document.getElementById("chart-cat"), {
        type: "doughnut",
        data: {
          labels: Object.keys(catTotals),
          datasets: [{ data: Object.values(catTotals), backgroundColor: palette }]
        },
        options: { responsive: true, maintainAspectRatio: false, plugins: { legend: { position: "bottom", labels: { boxWidth: 10, font: { size: 10 } } } } }
      }));
    }

    if (sortedMonths.length) {
      activeCharts.push(new window.Chart(document.getElementById("chart-monthly"), {
        type: "bar",
        data: {
          labels: sortedMonths,
          datasets: [
            { label: "Earned (h)", data: sortedMonths.map(m => monthMap[m].earn), backgroundColor: "#10b981", borderRadius: 4 },
            { label: "Claimed (h)", data: sortedMonths.map(m => monthMap[m].claim), backgroundColor: "#f43f5e", borderRadius: 4 }
          ]
        },
        options: { responsive: true, maintainAspectRatio: false, plugins: { legend: { position: "bottom", labels: { boxWidth: 10, font: { size: 10 } } } }, scales: { y: { beginAtZero: true } } }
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
            backgroundColor: staffSummaryRows.map(b => b.balance >= alertHrs * 1.6 ? "#ef4444" : b.balance >= alertHrs ? "#f59e0b" : "#4f46e5"),
            borderRadius: 4
          }]
        },
        options: { indexAxis: "y", responsive: true, maintainAspectRatio: false, plugins: { legend: { display: false } }, scales: { x: { beginAtZero: true } } }
      }));
    }
  }

  // --- Wire Controls & Exports ---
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
      Staff: b.name,
      Email: b.email,
      Team: b.team,
      "Opening Bal (h)": b.opening,
      "Period Earned (h)": b.periodEarned,
      "Period Claimed (h)": b.periodClaimed,
      "All-Time Earned (h)": b.earnedApproved,
      "All-Time Claimed (h)": b.claimedApproved,
      "Current Balance (h)": b.balance,
      "Equiv Days (9h)": b.equivDays
    })));
    window.XLSX.utils.book_append_sheet(wb, wsSummary, "Balance Summary");

    const wsLedger = window.XLSX.utils.json_to_sheet(periodOt.map(r => ({
      Date: r.date,
      Staff: r.userName,
      Type: r.type,
      Category: r.category || r.dayType || "",
      "Ticket Ref": r.ticketRef || "",
      Start: r.startTime || "",
      End: r.endTime || "",
      "Hours (+/-)": r.type === "CLAIM" ? -Math.abs(r.hours) : r.hours,
      Status: r.status,
      "Approved By": r.approvedByName || "",
      Remarks: r.reason || ""
    })));
    window.XLSX.utils.book_append_sheet(wb, wsLedger, "OT Ledger");

    const wsFair = window.XLSX.utils.json_to_sheet(fairnessRows.map(f => ({
      Staff: f.name,
      "UAT Primary": f.uatPri,
      "UAT Backup": f.uatBak,
      "PROD Primary": f.prdPri,
      "PROD Backup": f.prdBak,
      "Saturday PROD": f.satPrd,
      "Month-End": f.monthEnd,
      "Total Slots": f.totalAssigned
    })));
    window.XLSX.utils.book_append_sheet(wb, wsFair, "Shift Fairness");

    const wsRoster = window.XLSX.utils.json_to_sheet(rosterRange.map(r => ({
      Date: r.date || r.id,
      "UAT Primary": r.uatPrimary || "",
      "UAT Backup": r.uatBackup || "",
      "PROD Primary": r.prdPrimary || "",
      "PROD Backup": r.prdBackup || "",
      "Office Duty": r.officeDuty || "",
      Remarks: r.remarks || ""
    })));
    window.XLSX.utils.book_append_sheet(wb, wsRoster, "Roster Schedule");

    window.XLSX.writeFile(wb, `TWS_Roster_OT_Report_${ui.startMonth}_to_${ui.endMonth}.xlsx`);
    showToast("4-sheet Excel report downloaded!", "success");
  });
}
