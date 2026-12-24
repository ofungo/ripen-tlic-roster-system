import { esc, getMonthDates, getUnavailableForDate, detectConflicts, getCompOffBadgeInfo } from "./roster.js";
import { icon, avatarBadge } from "./icons.js";

/**
 * Renders the Compact Visual Calendar View (Desktop 7-column Grid + Mobile Daily Agenda Cards)
 * designed to sit comfortably beneath the Staff Matrix inside the unified Schedule workspace.
 */
export function renderCalendarView(container, ctx) {
  const { state, getHKToday, onOpenDayInspector } = ctx;
  const yearMonth = state.selectedMonth;
  const todayStr = getHKToday();
  const dates = getMonthDates(yearMonth);
  const firstDow = dates[0].dow;
  const myName = state.user.name;

  if (!state.calFilters) {
    state.calFilters = { myOnly: false, showUat: true, showPrd: true, showLeave: true, showRemarks: true };
  }
  const f = state.calFilters;

  const otByDate = new Map();
  for (const r of (state.otRecords || [])) {
    if (r.month === yearMonth && r.type === "EARN" && r.status !== "REJECTED") {
      if (!otByDate.has(r.date)) otByDate.set(r.date, []);
      otByDate.get(r.date).push(r);
    }
  }

  const desktopCells = [];
  for (let i = 0; i < firstDow; i++) {
    desktopCells.push(`<div class="cal-day-empty min-h-[86px]"></div>`);
  }

  const mobileCards = [];

  for (const { dateStr, dayNum, dow, dayName } of dates) {
    const row = state.rosterMap[dateStr] || {};
    const ph = state.holidays[dateStr];
    const special = state.settings.customSpecialDays?.[dateStr];
    const unavail = getUnavailableForDate(dateStr, state.availabilityList);
    const warnings = detectConflicts(dateStr, row, state.availabilityList, ph);
    const dayOt = otByDate.get(dateStr) || [];

    const isToday = dateStr === todayStr;
    const isWeekend = dow === 0 || dow === 6;

    const involvesMe = [row.uatPrimary, row.uatBackup, row.prdPrimary, row.prdBackup].includes(myName)
      || (row.officeDuty || "").includes(myName)
      || unavail.some(u => u.userName === myName)
      || dayOt.some(o => o.userName === myName);

    const dimmed = f.myOnly && !involvesMe && !ph;

    let cellTone = "";
    if (ph) cellTone = "cal-day-ph";
    else if (isWeekend) cellTone = "cal-day-weekend";

    const pills = [];
    if (ph) {
      pills.push(`<div class="px-1.5 py-0.5 rounded bg-rose-100/90 text-rose-800 text-[10px] leading-tight font-semibold truncate" title="${esc(ph.nameEn)}">HK PH · ${esc(ph.nameEn)}</div>`);
    }
    if (special) {
      pills.push(`<div class="px-1.5 py-0.5 rounded bg-amber-100 text-amber-900 text-[10px] leading-tight font-semibold truncate">★ ${esc(special.nameTc || special.nameEn)}</div>`);
    }
    if (f.showUat && row.uatPrimary) {
      const mine = row.uatPrimary === myName || row.uatBackup === myName;
      pills.push(`<div class="px-1.5 py-0.5 rounded ${mine ? "bg-sky-600 text-white" : "bg-sky-50 text-sky-900 border border-sky-200/80"} text-[10px] leading-tight truncate font-medium"><span class="font-bold">UAT</span> ${esc(row.uatPrimary)}${row.uatBackup ? ` / ${esc(row.uatBackup)}` : ""}</div>`);
    }
    if (f.showPrd && row.prdPrimary) {
      const mine = row.prdPrimary === myName || row.prdBackup === myName;
      pills.push(`<div class="px-1.5 py-0.5 rounded ${mine ? "bg-indigo-600 text-white" : "bg-indigo-50 text-indigo-900 border border-indigo-200/80"} text-[10px] leading-tight truncate font-medium"><span class="font-bold">PRD</span> ${esc(row.prdPrimary)}${row.prdBackup ? ` / ${esc(row.prdBackup)}` : ""}</div>`);
    }
    if (f.showLeave && unavail.length) {
      for (const u of unavail) {
        const badge = getCompOffBadgeInfo(u);
        pills.push(`<div class="px-1.5 py-0.5 rounded border ${badge.pillCls} text-[10px] leading-tight truncate"><span class="font-bold">${esc(badge.label)}:</span> ${esc(u.userName)}</div>`);
      }
    }
    if (f.showRemarks && row.remarks) {
      pills.push(`<div class="px-1.5 py-0.5 rounded bg-orange-50 border border-orange-200/80 text-orange-800 text-[10px] leading-tight truncate" title="${esc(row.remarks)}">${esc(row.remarks)}</div>`);
    }
    if (f.showRemarks && dayOt.length) {
      pills.push(`<div class="px-1.5 py-0.5 rounded bg-violet-50 border border-violet-200 text-violet-800 text-[10px] leading-tight truncate font-mono">OT ${dayOt.map(o => `${esc(o.userName)} +${o.hours}h`).join(", ")}</div>`);
    }

    desktopCells.push(`
      <div data-cal-day="${dateStr}" class="cal-day-cell ${cellTone} ${dimmed ? "opacity-30" : ""} ${isToday ? "ring-2 ring-inset ring-emerald-500/80" : ""} min-h-[86px] p-1.5 cursor-pointer relative flex flex-col gap-1 group">
        <div class="flex items-center justify-between">
          <span class="text-[11px] font-bold font-mono ${isToday ? "bg-emerald-600 text-white w-5 h-5 rounded-full inline-flex items-center justify-center shadow-xs" : dow === 0 || ph ? "text-rose-600" : dow === 6 ? "text-indigo-600" : "text-slate-700"}">${dayNum}</span>
          <div class="flex items-center gap-1">
            ${warnings.length ? `<span class="inline-flex items-center gap-0.5 px-1 py-0.5 rounded-full bg-rose-100 text-rose-700 text-[9px] font-bold" title="${esc(warnings.join("; "))}">${icon("alert", "w-2.5 h-2.5")}${warnings.length}</span>` : ""}
            <span class="opacity-0 group-hover:opacity-100 px-1.5 py-0.5 rounded bg-indigo-600 text-white text-[9px] font-bold transition-opacity">Edit</span>
          </div>
        </div>
        <div class="space-y-0.5 overflow-hidden">${pills.join("")}</div>
      </div>
    `);

    if (!(f.myOnly && !involvesMe && !ph)) {
      const hasAny = pills.length > 0 || row.officeDuty;
      mobileCards.push(`
        <div data-cal-day="${dateStr}" class="app-card p-3 cursor-pointer active:scale-[0.99] transition-transform ${isToday ? "ring-2 ring-emerald-500/70" : ""} ${ph ? "bg-rose-50/40" : ""}">
          <div class="flex items-center justify-between gap-2 mb-1.5">
            <div class="flex items-center gap-2">
              <span class="font-mono text-xs font-bold ${isToday ? "text-emerald-700" : dow === 0 || ph ? "text-rose-600" : "text-slate-900"}">${dateStr}</span>
              <span class="px-1.5 py-0.5 rounded text-[10px] font-bold ${dow === 0 ? "bg-rose-100 text-rose-700" : dow === 6 ? "bg-indigo-100 text-indigo-700" : "bg-slate-100 text-slate-600"}">${dayName}</span>
              ${isToday ? `<span class="px-1.5 py-0.5 rounded bg-emerald-600 text-white text-[9px] font-bold">TODAY</span>` : ""}
            </div>
            <div class="flex items-center gap-1.5">
              ${warnings.length ? `<span class="px-1.5 py-0.5 rounded-full bg-rose-100 text-rose-700 text-[10px] font-bold">${warnings.length} alert</span>` : ""}
              <span class="text-slate-400">${icon("chevronRight", "w-3.5 h-3.5")}</span>
            </div>
          </div>
          ${hasAny
            ? `<div class="space-y-1">${pills.join("")}${row.officeDuty ? `<div class="text-[11px] text-slate-500 flex items-center gap-1.5">${avatarBadge(row.officeDuty.split("/")[0].trim(), "xs")}<span>Office: ${esc(row.officeDuty)}</span></div>` : ""}</div>`
            : `<div class="text-xs text-slate-400">No shifts scheduled — tap to assign</div>`}
        </div>
      `);
    }
  }

  const filterChips = [
    { key: "myOnly", label: "My Shifts Only", activeCls: "bg-indigo-600 text-white border-indigo-600 shadow-xs" },
    { key: "showUat", label: "UAT", activeCls: "bg-sky-50 text-sky-800 border-sky-300" },
    { key: "showPrd", label: "PROD", activeCls: "bg-indigo-50 text-indigo-800 border-indigo-300" },
    { key: "showLeave", label: "Leave & Comp-Off", activeCls: "bg-emerald-50 text-emerald-800 border-emerald-300" },
    { key: "showRemarks", label: "OT & Notes", activeCls: "bg-amber-50 text-amber-800 border-amber-300" }
  ];

  container.innerHTML = `
    <!-- Framed Monthly Calendar Workspace Card -->
    <div id="calendar-section-anchor" class="app-card overflow-hidden">
      <!-- Dedicated Calendar Section Header Band -->
      <div class="section-header-calendar px-4 py-3 flex flex-wrap items-center justify-between gap-2.5">
        <div class="flex items-center gap-2.5">
          <span class="w-8 h-8 rounded-xl bg-gradient-to-br from-emerald-500 to-teal-600 text-white flex items-center justify-center shadow-sm shrink-0">${icon("calendar", "w-4 h-4")}</span>
          <div>
            <div class="flex items-center gap-2">
              <h3 class="text-xs sm:text-sm font-extrabold text-slate-900 tracking-tight">Monthly Visual Calendar</h3>
              <span class="px-2 py-0.5 rounded-full bg-teal-100 text-teal-800 text-[10px] font-bold font-mono">${esc(yearMonth)}</span>
            </div>
            <p class="text-[11px] text-slate-500">Click any date tile to inspect or edit UAT/PROD shifts, leave &amp; OT</p>
          </div>
        </div>

        <div class="flex flex-wrap items-center gap-1.5">
          ${filterChips.map(c => {
            const on = Boolean(f[c.key]);
            return `
              <button type="button" data-cal-chip="${c.key}" class="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-semibold border transition-all ${on ? c.activeCls : "bg-white text-slate-600 border-slate-300 hover:bg-slate-50"}">
                ${on ? icon("check", "w-3 h-3") : ""}
                <span>${c.label}</span>
              </button>`;
          }).join("")}
          <button type="button" id="cal-jump-matrix" class="hidden sm:inline-flex items-center gap-1 ml-1 px-2.5 py-1 rounded-lg bg-white hover:bg-slate-100 border border-slate-300 text-slate-700 text-[11px] font-bold transition-colors" title="Scroll back to Staff Matrix">
            ${icon("arrowUp", "w-3 h-3")}<span>Matrix</span>
          </button>
        </div>
      </div>

      <!-- Desktop Compact 7-Column Calendar Grid -->
      <div class="hidden md:block">
        <div class="grid grid-cols-7 bg-slate-100 border-b-2 border-slate-300 text-center text-[11px] font-extrabold uppercase tracking-wider text-slate-600">
          <div class="py-2 text-rose-600 border-r border-slate-200">Sun</div>
          <div class="py-2 border-r border-slate-200">Mon</div>
          <div class="py-2 border-r border-slate-200">Tue</div>
          <div class="py-2 border-r border-slate-200">Wed</div>
          <div class="py-2 border-r border-slate-200">Thu</div>
          <div class="py-2 border-r border-slate-200">Fri</div>
          <div class="py-2 text-indigo-600">Sat</div>
        </div>
        <div class="grid grid-cols-7 cal-grid-wrap">
          ${desktopCells.join("")}
        </div>
      </div>

      <!-- Mobile Responsive Agenda View -->
      <div class="md:hidden p-3 space-y-2">
        ${mobileCards.length ? mobileCards.join("") : `<div class="p-6 text-center text-xs text-slate-400">No matching shifts found for this filter.</div>`}
      </div>
    </div>
  `;

  document.getElementById("cal-jump-matrix")?.addEventListener("click", () => {
    document.getElementById("matrix-section-anchor")?.scrollIntoView({ behavior: "smooth", block: "start" });
  });

  container.querySelectorAll("[data-cal-chip]").forEach(btn => {
    btn.addEventListener("click", () => {
      const key = btn.dataset.calChip;
      state.calFilters[key] = !state.calFilters[key];
      renderCalendarView(container, ctx);
    });
  });

  container.querySelectorAll("[data-cal-day]").forEach(el => {
    el.addEventListener("click", () => {
      onOpenDayInspector?.(el.dataset.calDay);
    });
  });
}

// Backward-compatible alias
export const renderCalendarPage = renderCalendarView;
