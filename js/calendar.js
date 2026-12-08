import { esc, getMonthDates, shiftMonth, getUnavailableForDate, detectConflicts } from "./roster.js";

export function renderCalendarPage(container, ctx) {
  const { state, getHKToday, onMonthChange, onJumpToRoster } = ctx;
  const yearMonth = state.selectedMonth;
  const todayStr = getHKToday();
  const dates = getMonthDates(yearMonth);
  const firstDow = dates[0].dow; // 0 = Sun
  const myName = state.user.name;

  // Persist filter preferences in state
  if (!state.calFilters) {
    state.calFilters = { myOnly: false, showUat: true, showPrd: true, showLeave: true, showRemarks: true };
  }
  const f = state.calFilters;

  const [y, m] = yearMonth.split("-").map(Number);
  const monthLabel = new Date(y, m - 1, 1).toLocaleString("en-US", { month: "long", year: "numeric" });

  // Build calendar cells (leading blanks + days of month)
  const cells = [];
  for (let i = 0; i < firstDow; i++) {
    cells.push(`<div class="bg-slate-50/70 border-b border-r border-slate-200 min-h-[115px]"></div>`);
  }

  for (const { dateStr, dayNum, dow } of dates) {
    const row = state.rosterMap[dateStr] || {};
    const ph = state.holidays[dateStr];
    const special = state.settings.customSpecialDays?.[dateStr];
    const unavail = getUnavailableForDate(dateStr, state.availabilityList);
    const warnings = detectConflicts(dateStr, row, state.availabilityList, ph);

    const isToday = dateStr === todayStr;
    const isWeekend = dow === 0 || dow === 6;

    const involvesMe = [row.uatPrimary, row.uatBackup, row.prdPrimary, row.prdBackup].includes(myName)
      || (row.officeDuty || "").includes(myName)
      || unavail.some(u => u.userName === myName);

    const dimmed = f.myOnly && !involvesMe && !ph;

    let bg = "bg-white";
    if (ph) bg = "bg-rose-50/60";
    else if (isWeekend) bg = "bg-slate-50/80";

    const pills = [];

    if (ph) {
      pills.push(`<div class="px-1.5 py-0.5 rounded bg-rose-100 text-rose-800 text-[10px] font-semibold truncate" title="${esc(ph.nameEn)}">🇭🇰 ${esc(ph.nameEn)}</div>`);
    }
    if (special) {
      pills.push(`<div class="px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 text-[10px] font-semibold truncate">★ ${esc(special.nameTc || special.nameEn)}</div>`);
    }
    if (f.showUat && row.uatPrimary) {
      const mine = row.uatPrimary === myName || row.uatBackup === myName;
      pills.push(`<div class="px-1.5 py-0.5 rounded ${mine ? "bg-blue-600 text-white" : "bg-blue-50 text-blue-800 border border-blue-200"} text-[10px] truncate">
        <b>UAT:</b> ${esc(row.uatPrimary)}${row.uatBackup ? ` / ${esc(row.uatBackup)}` : ""}
      </div>`);
    }
    if (f.showPrd && row.prdPrimary) {
      const mine = row.prdPrimary === myName || row.prdBackup === myName;
      pills.push(`<div class="px-1.5 py-0.5 rounded ${mine ? "bg-indigo-600 text-white" : "bg-indigo-50 text-indigo-800 border border-indigo-200"} text-[10px] truncate">
        <b>PRD:</b> ${esc(row.prdPrimary)}${row.prdBackup ? ` / ${esc(row.prdBackup)}` : ""}
      </div>`);
    }
    if (f.showLeave && unavail.length) {
      for (const u of unavail) {
        pills.push(`<div class="px-1.5 py-0.5 rounded bg-amber-50 border border-amber-200 text-amber-800 text-[10px] truncate">
          Off: ${esc(u.userName)} (${esc(u.type)})
        </div>`);
      }
    }
    if (f.showRemarks && row.remarks) {
      pills.push(`<div class="px-1.5 py-0.5 rounded bg-orange-50 border border-orange-200 text-orange-800 text-[10px] truncate" title="${esc(row.remarks)}">
        🛠 ${esc(row.remarks)}
      </div>`);
    }

    cells.push(`
      <div data-cal-day="${dateStr}" class="${bg} ${dimmed ? "opacity-35" : ""} border-b border-r border-slate-200 min-h-[115px] p-1.5 cursor-pointer hover:bg-indigo-50/40 transition-colors flex flex-col gap-1">
        <div class="flex items-center justify-between">
          <span class="text-xs font-bold ${isToday ? "bg-emerald-600 text-white w-6 h-6 rounded-full inline-flex items-center justify-center" : dow === 0 || ph ? "text-rose-600" : "text-slate-700"}">${dayNum}</span>
          ${warnings.length ? `<span class="text-[10px] text-rose-600 font-bold" title="${esc(warnings.join("; "))}">⚠ ${warnings.length}</span>` : ""}
        </div>
        <div class="space-y-1 overflow-hidden">${pills.join("")}</div>
      </div>
    `);
  }

  container.innerHTML = `
    <!-- Calendar Controls -->
    <div class="bg-white rounded-xl border border-slate-200 p-4 mb-4 flex flex-wrap items-center justify-between gap-3">
      <div class="flex items-center gap-2">
        <button id="cal-prev" class="px-2.5 py-1.5 border rounded-lg text-sm hover:bg-slate-50">◀</button>
        <span class="text-base font-bold text-slate-800 min-w-[155px] text-center">${monthLabel}</span>
        <button id="cal-next" class="px-2.5 py-1.5 border rounded-lg text-sm hover:bg-slate-50">▶</button>
        <button id="cal-today" class="px-3 py-1.5 bg-emerald-50 border border-emerald-200 text-emerald-700 hover:bg-emerald-100 rounded-lg text-xs font-semibold">Today</button>
      </div>

      <div class="flex flex-wrap items-center gap-3 text-xs">
        <label class="inline-flex items-center gap-1.5 font-semibold text-indigo-700 cursor-pointer">
          <input type="checkbox" data-cal-filter="myOnly" ${f.myOnly ? "checked" : ""} class="rounded" /> My Shifts Only
        </label>
        <label class="inline-flex items-center gap-1.5 text-slate-600 cursor-pointer">
          <input type="checkbox" data-cal-filter="showUat" ${f.showUat ? "checked" : ""} class="rounded" /> UAT
        </label>
        <label class="inline-flex items-center gap-1.5 text-slate-600 cursor-pointer">
          <input type="checkbox" data-cal-filter="showPrd" ${f.showPrd ? "checked" : ""} class="rounded" /> PROD
        </label>
        <label class="inline-flex items-center gap-1.5 text-slate-600 cursor-pointer">
          <input type="checkbox" data-cal-filter="showLeave" ${f.showLeave ? "checked" : ""} class="rounded" /> Leave
        </label>
        <label class="inline-flex items-center gap-1.5 text-slate-600 cursor-pointer">
          <input type="checkbox" data-cal-filter="showRemarks" ${f.showRemarks ? "checked" : ""} class="rounded" /> Maintenance / Notes
        </label>
      </div>
    </div>

    <!-- Calendar Grid -->
    <div class="bg-white rounded-xl border border-slate-200 overflow-x-auto">
      <div class="min-w-[760px]">
        <div class="grid grid-cols-7 bg-slate-50 border-b border-slate-200 text-center text-xs font-bold text-slate-600">
          <div class="py-2 text-rose-600">Sun</div>
          <div class="py-2">Mon</div>
          <div class="py-2">Tue</div>
          <div class="py-2">Wed</div>
          <div class="py-2">Thu</div>
          <div class="py-2">Fri</div>
          <div class="py-2 text-indigo-600">Sat</div>
        </div>
        <div class="grid grid-cols-7 border-l border-slate-200">
          ${cells.join("")}
        </div>
      </div>
    </div>

    <!-- Day Detail Modal -->
    <div id="cal-day-modal" class="hidden fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4">
      <div class="bg-white rounded-2xl shadow-xl max-w-md w-full p-6">
        <div class="flex justify-between items-center mb-3">
          <h3 id="cal-modal-title" class="font-bold text-slate-800 text-base"></h3>
          <button id="cal-modal-close" class="text-slate-400 hover:text-slate-600">✕</button>
        </div>
        <div id="cal-modal-body" class="space-y-3 text-sm"></div>
        <div class="flex justify-end gap-2 mt-5">
          <button id="cal-modal-edit" class="px-4 py-2 rounded-lg bg-indigo-600 text-white text-xs font-medium hover:bg-indigo-700">Open in Roster</button>
          <button id="cal-modal-ok" class="px-4 py-2 rounded-lg border text-slate-600 text-xs">Close</button>
        </div>
      </div>
    </div>
  `;

  // Wire Month Navigation
  document.getElementById("cal-prev").addEventListener("click", () => onMonthChange(shiftMonth(yearMonth, -1)));
  document.getElementById("cal-next").addEventListener("click", () => onMonthChange(shiftMonth(yearMonth, 1)));
  document.getElementById("cal-today").addEventListener("click", () => onMonthChange(todayStr.slice(0, 7)));

  // Wire Filters
  container.querySelectorAll("[data-cal-filter]").forEach(cb => {
    cb.addEventListener("change", () => {
      state.calFilters[cb.dataset.calFilter] = cb.checked;
      renderCalendarPage(container, ctx);
    });
  });

  // Wire Day Click -> Modal
  const modal = document.getElementById("cal-day-modal");
  const closeModal = () => modal.classList.add("hidden");
  document.getElementById("cal-modal-close").addEventListener("click", closeModal);
  document.getElementById("cal-modal-ok").addEventListener("click", closeModal);
  document.getElementById("cal-modal-edit").addEventListener("click", () => {
    closeModal();
    onJumpToRoster();
  });

  container.querySelectorAll("[data-cal-day]").forEach(el => {
    el.addEventListener("click", () => {
      const dateStr = el.dataset.calDay;
      const row = state.rosterMap[dateStr] || {};
      const ph = state.holidays[dateStr];
      const special = state.settings.customSpecialDays?.[dateStr];
      const unavail = getUnavailableForDate(dateStr, state.availabilityList);
      const warnings = detectConflicts(dateStr, row, state.availabilityList, ph);

      document.getElementById("cal-modal-title").textContent = dateStr;
      document.getElementById("cal-modal-body").innerHTML = `
        ${ph ? `<div class="p-2.5 rounded-lg bg-rose-50 border border-rose-200 text-rose-800 text-xs font-semibold">🇭🇰 Public Holiday: ${esc(ph.nameEn)} ${ph.nameTc ? `(${esc(ph.nameTc)})` : ""}</div>` : ""}
        ${special ? `<div class="p-2.5 rounded-lg bg-amber-50 border border-amber-200 text-amber-800 text-xs font-semibold">★ Special Day: ${esc(special.nameEn)} ${special.nameTc ? `(${esc(special.nameTc)})` : ""}</div>` : ""}
        ${warnings.length ? `<div class="p-2.5 rounded-lg bg-rose-50 border border-rose-300 text-rose-700 text-xs">${warnings.map(w => `<div>⚠ ${esc(w)}</div>`).join("")}</div>` : ""}
        <div class="grid grid-cols-2 gap-3 bg-slate-50 p-3 rounded-xl text-xs">
          <div>
            <div class="text-slate-400 font-semibold uppercase text-[10px]">TWS UAT (16:30)</div>
            <div class="mt-1">Primary: <b>${esc(row.uatPrimary || "—")}</b></div>
            <div>Backup: <b>${esc(row.uatBackup || "—")}</b></div>
          </div>
          <div>
            <div class="text-slate-400 font-semibold uppercase text-[10px]">TWS PROD (20:00)</div>
            <div class="mt-1">Primary: <b>${esc(row.prdPrimary || "—")}</b></div>
            <div>Backup: <b>${esc(row.prdBackup || "—")}</b></div>
          </div>
        </div>
        ${row.officeDuty ? `<div class="text-xs"><span class="text-slate-500">On Duty in Office:</span> <b>${esc(row.officeDuty)}</b></div>` : ""}
        ${row.remarks ? `<div class="text-xs"><span class="text-slate-500">Remarks / CHG:</span> <span class="text-slate-800">${esc(row.remarks)}</span></div>` : ""}
        ${unavail.length ? `
          <div class="text-xs">
            <div class="text-slate-500 mb-1">Leave / Unavailable:</div>
            ${unavail.map(u => `<div class="text-amber-800">• <b>${esc(u.userName)}</b> — ${esc(u.type)} ${u.note ? `(${esc(u.note)})` : ""}</div>`).join("")}
          </div>` : ""}
      `;
      modal.classList.remove("hidden");
    });
  });
}
