import { doc, setDoc, addDoc, collection, serverTimestamp } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";
import { db } from "./firebase-config.js";
import { esc, getMonthDates, shiftMonth, getUnavailableForDate, detectConflicts } from "./roster.js";
import {
  buildRosterDayEvents, buildMonthEvents,
  syncSharedCalendarEvents, syncPersonalGoogleCalendar, downloadIcsFile
} from "./gcal.js";

export function renderCalendarPage(container, ctx) {
  const { state, showToast, getHKToday, tryAutoSyncShared, onMonthChange, onJumpToRoster, onLogOtForDate } = ctx;
  const yearMonth = state.selectedMonth;
  const todayStr = getHKToday();
  const dates = getMonthDates(yearMonth);
  const firstDow = dates[0].dow;
  const myName = state.user.name;

  const staffNames = [...new Set(state.employees.filter(e => e.active).map(e => e.name))];
  if (!staffNames.includes("Oper")) staffNames.push("Oper");

  if (!state.calFilters) {
    state.calFilters = { myOnly: false, showUat: true, showPrd: true, showLeave: true, showRemarks: true };
  }
  const f = state.calFilters;

  const [y, m] = yearMonth.split("-").map(Number);
  const monthLabel = new Date(y, m - 1, 1).toLocaleString("en-US", { month: "long", year: "numeric" });

  const otByDate = new Map();
  for (const r of (state.otRecords || [])) {
    if (r.month === yearMonth && r.type === "EARN" && r.status !== "REJECTED") {
      if (!otByDate.has(r.date)) otByDate.set(r.date, []);
      otByDate.get(r.date).push(r);
    }
  }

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
    const dayOt = otByDate.get(dateStr) || [];

    const isToday = dateStr === todayStr;
    const isWeekend = dow === 0 || dow === 6;

    const involvesMe = [row.uatPrimary, row.uatBackup, row.prdPrimary, row.prdBackup].includes(myName)
      || (row.officeDuty || "").includes(myName)
      || unavail.some(u => u.userName === myName)
      || dayOt.some(o => o.userName === myName);

    const dimmed = f.myOnly && !involvesMe && !ph;

    let bg = "bg-white";
    if (ph) bg = "bg-rose-50/60";
    else if (isWeekend) bg = "bg-slate-50/80";

    const pills = [];
    if (ph) pills.push(`<div class="px-1.5 py-0.5 rounded bg-rose-100 text-rose-800 text-[10px] font-semibold truncate" title="${esc(ph.nameEn)}">🇭🇰 ${esc(ph.nameEn)}</div>`);
    if (special) pills.push(`<div class="px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 text-[10px] font-semibold truncate">★ ${esc(special.nameTc || special.nameEn)}</div>`);
    if (f.showUat && row.uatPrimary) {
      const mine = row.uatPrimary === myName || row.uatBackup === myName;
      pills.push(`<div class="px-1.5 py-0.5 rounded ${mine ? "bg-blue-600 text-white" : "bg-blue-50 text-blue-800 border border-blue-200"} text-[10px] truncate"><b>UAT:</b> ${esc(row.uatPrimary)}${row.uatBackup ? ` / ${esc(row.uatBackup)}` : ""}</div>`);
    }
    if (f.showPrd && row.prdPrimary) {
      const mine = row.prdPrimary === myName || row.prdBackup === myName;
      pills.push(`<div class="px-1.5 py-0.5 rounded ${mine ? "bg-indigo-600 text-white" : "bg-indigo-50 text-indigo-800 border border-indigo-200"} text-[10px] truncate"><b>PRD:</b> ${esc(row.prdPrimary)}${row.prdBackup ? ` / ${esc(row.prdBackup)}` : ""}</div>`);
    }
    if (f.showLeave && unavail.length) {
      for (const u of unavail) {
        const style = u.isOtClaim ? "bg-emerald-50 border-emerald-200 text-emerald-800" : "bg-amber-50 border-amber-200 text-amber-800";
        pills.push(`<div class="px-1.5 py-0.5 rounded border ${style} text-[10px] truncate">${u.isOtClaim ? "OT Off:" : "Off:"} ${esc(u.userName)} ${u.isOtClaim && u.note ? `(${esc(u.note)})` : ""}</div>`);
      }
    }
    if (f.showRemarks && row.remarks) {
      pills.push(`<div class="px-1.5 py-0.5 rounded bg-orange-50 border border-orange-200 text-orange-800 text-[10px] truncate" title="${esc(row.remarks)}">🛠 ${esc(row.remarks)}</div>`);
    }
    if (f.showRemarks && dayOt.length) {
      pills.push(`<div class="px-1.5 py-0.5 rounded bg-purple-50 border border-purple-200 text-purple-800 text-[10px] truncate">⏱ OT: ${dayOt.map(o => `${esc(o.userName)} ${o.hours}h`).join(", ")}</div>`);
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

  const buildOpts = (selected) => {
    const opts = [`<option value="">—</option>`]
      .concat(staffNames.map(n => `<option value="${esc(n)}" ${selected === n ? "selected" : ""}>${esc(n)}</option>`));
    if (selected && !staffNames.includes(selected)) {
      opts.push(`<option value="${esc(selected)}" selected>${esc(selected)}</option>`);
    }
    return opts.join("");
  };

  const gcal = state.settings.gcal || {};
  const hasShared = Boolean(gcal.webhookUrl && gcal.webhookToken);
  const hasOAuth = Boolean(gcal.oauthClientId);

  container.innerHTML = `
    <div class="bg-white rounded-xl border border-slate-200 p-4 mb-4 space-y-3">
      <div class="flex flex-wrap items-center justify-between gap-3">
        <div class="flex items-center gap-2">
          <button id="cal-prev" class="px-2.5 py-1.5 border rounded-lg text-sm hover:bg-slate-50">◀</button>
          <span class="text-base font-bold text-slate-800 min-w-[155px] text-center">${monthLabel}</span>
          <button id="cal-next" class="px-2.5 py-1.5 border rounded-lg text-sm hover:bg-slate-50">▶</button>
          <button id="cal-today" class="px-3 py-1.5 bg-emerald-50 border border-emerald-200 text-emerald-700 hover:bg-emerald-100 rounded-lg text-xs font-semibold">Today</button>
        </div>

        <div class="flex flex-wrap items-center gap-2 text-xs">
          ${hasShared ? `
            <button id="btn-sync-shared-month" class="px-3 py-1.5 bg-indigo-600 hover:bg-indigo-700 text-white font-semibold rounded-lg">
              🔄 Sync Month → Shared Cal
            </button>` : ""}
          ${hasOAuth ? `
            <button id="btn-sync-personal-month" class="px-3 py-1.5 bg-emerald-600 hover:bg-emerald-700 text-white font-semibold rounded-lg">
              📅 Sync My Shifts → Google Cal
            </button>` : ""}
          <button id="btn-export-ics" class="px-3 py-1.5 bg-slate-100 hover:bg-slate-200 text-slate-700 font-semibold rounded-lg" title="Works with Google Calendar, Apple Calendar & Outlook">
            ⬇ Export .ics ${f.myOnly ? "(Mine)" : "(All)"}
          </button>
        </div>
      </div>

      <div class="flex flex-wrap items-center gap-3 text-xs pt-2 border-t border-slate-100">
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
          <input type="checkbox" data-cal-filter="showLeave" ${f.showLeave ? "checked" : ""} class="rounded" /> Leave / Comp-Off
        </label>
        <label class="inline-flex items-center gap-1.5 text-slate-600 cursor-pointer">
          <input type="checkbox" data-cal-filter="showRemarks" ${f.showRemarks ? "checked" : ""} class="rounded" /> OT & Notes
        </label>
      </div>
    </div>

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

    <!-- Day Detail & Quick-Edit Modal -->
    <div id="cal-day-modal" class="hidden fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4">
      <div class="bg-white rounded-2xl shadow-xl max-w-lg w-full p-6 max-h-[90vh] overflow-y-auto">
        <div class="flex justify-between items-center mb-3">
          <h3 id="cal-modal-title" class="font-bold text-slate-800 text-base"></h3>
          <button id="cal-modal-close" class="text-slate-400 hover:text-slate-600">✕</button>
        </div>
        <div id="cal-modal-alerts" class="space-y-2 mb-3"></div>
        <form id="cal-quick-edit-form" class="space-y-3 text-xs">
          <div class="grid grid-cols-2 gap-3">
            <div>
              <label class="block font-semibold text-blue-700 mb-1">UAT Primary</label>
              <select name="uatPrimary" class="w-full border rounded-lg px-2.5 py-1.5"></select>
            </div>
            <div>
              <label class="block font-semibold text-blue-700 mb-1">UAT Backup</label>
              <select name="uatBackup" class="w-full border rounded-lg px-2.5 py-1.5"></select>
            </div>
            <div>
              <label class="block font-semibold text-indigo-700 mb-1">PROD Primary</label>
              <select name="prdPrimary" class="w-full border rounded-lg px-2.5 py-1.5"></select>
            </div>
            <div>
              <label class="block font-semibold text-indigo-700 mb-1">PROD Backup</label>
              <select name="prdBackup" class="w-full border rounded-lg px-2.5 py-1.5"></select>
            </div>
          </div>
          <div>
            <label class="block font-semibold text-slate-600 mb-1">On Duty in Office</label>
            <input name="officeDuty" type="text" placeholder="e.g. Fung / Andy" class="w-full border rounded-lg px-2.5 py-1.5" />
          </div>
          <div>
            <label class="block font-semibold text-slate-600 mb-1">Remarks / Maintenance / CHG</label>
            <input name="remarks" type="text" placeholder="CHG / Reboot / MonthEnd..." class="w-full border rounded-lg px-2.5 py-1.5" />
          </div>
          <div id="cal-modal-extra" class="space-y-2 pt-1"></div>
          <div class="flex flex-wrap justify-between items-center gap-2 pt-3 border-t">
            <div class="flex flex-wrap gap-1.5">
              <button type="button" id="cal-modal-logot" class="px-2.5 py-2 rounded-lg bg-emerald-50 border border-emerald-200 text-emerald-800 font-semibold hover:bg-emerald-100">+ Log OT</button>
              <button type="button" id="cal-modal-ics" class="px-2.5 py-2 rounded-lg bg-slate-100 text-slate-700 font-semibold hover:bg-slate-200">⬇ .ics</button>
              <button type="button" id="cal-modal-edit" class="px-2.5 py-2 rounded-lg bg-slate-100 text-slate-700 font-semibold hover:bg-slate-200">Roster</button>
            </div>
            <div class="flex gap-2">
              <button type="button" id="cal-modal-ok" class="px-3.5 py-2 rounded-lg border text-slate-600">Cancel</button>
              <button type="submit" class="px-4 py-2 rounded-lg bg-indigo-600 text-white font-semibold hover:bg-indigo-700">Save Day</button>
            </div>
          </div>
        </form>
      </div>
    </div>
  `;

  document.getElementById("cal-prev").addEventListener("click", () => onMonthChange(shiftMonth(yearMonth, -1)));
  document.getElementById("cal-next").addEventListener("click", () => onMonthChange(shiftMonth(yearMonth, 1)));
  document.getElementById("cal-today").addEventListener("click", () => onMonthChange(todayStr.slice(0, 7)));

  // Calendar Sync Buttons
  document.getElementById("btn-sync-shared-month")?.addEventListener("click", async () => {
    const btn = document.getElementById("btn-sync-shared-month");
    btn.disabled = true;
    btn.textContent = "Syncing...";
    try {
      const events = buildMonthEvents(state, { onlyForUserName: null, includeDeletes: true });
      const res = await syncSharedCalendarEvents(events, gcal);
      showToast(`Shared Calendar synced! Created: ${res.created}, Updated: ${res.updated}, Removed: ${res.deleted}`, "success");
    } catch (err) {
      showToast(`Shared sync failed: ${err.message}`, "error");
    } finally {
      btn.disabled = false;
      btn.textContent = "🔄 Sync Month → Shared Cal";
    }
  });

  document.getElementById("btn-sync-personal-month")?.addEventListener("click", async () => {
    const btn = document.getElementById("btn-sync-personal-month");
    btn.disabled = true;
    btn.textContent = "Syncing...";
    try {
      const events = buildMonthEvents(state, { onlyForUserName: myName, includeDeletes: false });
      if (events.length === 0) {
        showToast(`No shifts or approved comp-off found for ${myName} in ${yearMonth}.`, "info");
      } else {
        const res = await syncPersonalGoogleCalendar(events, gcal.oauthClientId);
        showToast(`Personal Google Calendar synced! Created: ${res.created}, Updated: ${res.updated}`, "success");
      }
    } catch (err) {
      showToast(`Personal sync failed: ${err.message}`, "error");
    } finally {
      btn.disabled = false;
      btn.textContent = "📅 Sync My Shifts → Google Cal";
    }
  });

  document.getElementById("btn-export-ics")?.addEventListener("click", () => {
    const events = buildMonthEvents(state, {
      onlyForUserName: f.myOnly ? myName : null,
      includeDeletes: false
    });
    const ok = downloadIcsFile(events, `RIPEN_TLIC_${yearMonth}${f.myOnly ? `_${myName}` : ""}.ics`);
    showToast(ok ? "Calendar .ics file downloaded!" : "No events to export for this selection.", ok ? "success" : "info");
  });

  container.querySelectorAll("[data-cal-filter]").forEach(cb => {
    cb.addEventListener("change", () => {
      state.calFilters[cb.dataset.calFilter] = cb.checked;
      renderCalendarPage(container, ctx);
    });
  });

  let selectedModalDate = todayStr;
  const modal = document.getElementById("cal-day-modal");
  const form = document.getElementById("cal-quick-edit-form");
  const closeModal = () => modal.classList.add("hidden");

  document.getElementById("cal-modal-close").addEventListener("click", closeModal);
  document.getElementById("cal-modal-ok").addEventListener("click", closeModal);
  document.getElementById("cal-modal-edit").addEventListener("click", () => { closeModal(); onJumpToRoster(); });
  document.getElementById("cal-modal-logot").addEventListener("click", () => { closeModal(); onLogOtForDate?.(selectedModalDate); });
  document.getElementById("cal-modal-ics").addEventListener("click", () => {
    const row = state.rosterMap[selectedModalDate] || {};
    const evs = buildRosterDayEvents(selectedModalDate, row, state.holidays).filter(e => !e.delete);
    const ok = downloadIcsFile(evs, `RIPEN_TLIC_${selectedModalDate}.ics`);
    showToast(ok ? `Downloaded .ics for ${selectedModalDate}!` : "No shifts/notes on this date to export.", ok ? "success" : "info");
  });

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const fd = new FormData(form);
    const payload = {
      date: selectedModalDate,
      month: selectedModalDate.slice(0, 7),
      uatPrimary: fd.get("uatPrimary") || "",
      uatBackup: fd.get("uatBackup") || "",
      prdPrimary: fd.get("prdPrimary") || "",
      prdBackup: fd.get("prdBackup") || "",
      officeDuty: fd.get("officeDuty").toString().trim(),
      remarks: fd.get("remarks").toString().trim(),
      updatedBy: state.user.email,
      updatedAt: serverTimestamp()
    };
    try {
      await setDoc(doc(db, "roster", selectedModalDate), payload, { merge: true });
      await addDoc(collection(db, "audit_logs"), {
        actorEmail: state.user.email,
        actorName: state.user.name,
        action: "CALENDAR_DAY_UPDATE",
        targetCollection: "roster",
        targetId: selectedModalDate,
        details: `Updated ${selectedModalDate} via Calendar (UAT: ${payload.uatPrimary || "-"}, PRD: ${payload.prdPrimary || "-"})`,
        timestamp: serverTimestamp()
      });
      await tryAutoSyncShared?.(buildRosterDayEvents(selectedModalDate, payload, state.holidays));
      closeModal();
      showToast?.(`Saved schedule for ${selectedModalDate}!`, "success");
      await onMonthChange(yearMonth);
    } catch (err) {
      showToast?.(`Save failed: ${err.message}`, "error");
    }
  });

  container.querySelectorAll("[data-cal-day]").forEach(el => {
    el.addEventListener("click", () => {
      const dateStr = el.dataset.calDay;
      selectedModalDate = dateStr;
      const row = state.rosterMap[dateStr] || {};
      const ph = state.holidays[dateStr];
      const special = state.settings.customSpecialDays?.[dateStr];
      const unavail = getUnavailableForDate(dateStr, state.availabilityList);
      const warnings = detectConflicts(dateStr, row, state.availabilityList, ph);
      const dayOt = otByDate.get(dateStr) || [];

      document.getElementById("cal-modal-title").textContent = `Schedule — ${dateStr}`;
      document.getElementById("cal-modal-alerts").innerHTML = `
        ${ph ? `<div class="p-2 rounded-lg bg-rose-50 border border-rose-200 text-rose-800 text-xs font-semibold">🇭🇰 Public Holiday: ${esc(ph.nameEn)} ${ph.nameTc ? `(${esc(ph.nameTc)})` : ""}</div>` : ""}
        ${special ? `<div class="p-2 rounded-lg bg-amber-50 border border-amber-200 text-amber-800 text-xs font-semibold">★ Special Day: ${esc(special.nameEn)} ${special.nameTc ? `(${esc(special.nameTc)})` : ""}</div>` : ""}
        ${warnings.length ? `<div class="p-2 rounded-lg bg-rose-50 border border-rose-300 text-rose-700 text-xs">${warnings.map(w => `<div>⚠ ${esc(w)}</div>`).join("")}</div>` : ""}
      `;

      form.elements.uatPrimary.innerHTML = buildOpts(row.uatPrimary || "");
      form.elements.uatBackup.innerHTML = buildOpts(row.uatBackup || "");
      form.elements.prdPrimary.innerHTML = buildOpts(row.prdPrimary || "");
      form.elements.prdBackup.innerHTML = buildOpts(row.prdBackup || "");
      form.elements.officeDuty.value = row.officeDuty || "";
      form.elements.remarks.value = row.remarks || "";

      document.getElementById("cal-modal-extra").innerHTML = `
        ${dayOt.length ? `<div><div class="text-slate-500 mb-0.5">Logged OT:</div>${dayOt.map(o => `<div class="text-purple-800">• <b>${esc(o.userName)}</b>: +${o.hours}h (${esc(o.category)} · ${o.status})</div>`).join("")}</div>` : ""}
        ${unavail.length ? `<div><div class="text-slate-500 mb-0.5">Leave / Comp-Off:</div>${unavail.map(u => `<div class="${u.isOtClaim ? "text-emerald-800" : "text-amber-800"}">• <b>${esc(u.userName)}</b> — ${esc(u.type)} ${u.note ? `(${esc(u.note)})` : ""}</div>`).join("")}</div>` : ""}
      `;
      modal.classList.remove("hidden");
    });
  });
}
