import { doc, setDoc, addDoc, collection, serverTimestamp } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";
import { db } from "./firebase-config.js";
import {
  esc, getMonthDates, shiftMonth, getUnavailableForDate, detectConflicts,
  parseOfficeDutyNames, serializeOfficeDutyNames, getCompOffBadgeInfo, renderRosterBulkGrid
} from "./roster.js";
import { renderCalendarView } from "./calendar.js";
import {
  OP_SHIFT_META, isShiftOperatorProfile, getOperatorProfiles,
  getOperatorShiftCode, renderOperatorShiftsView
} from "./operators.js";
import {
  buildRosterDayEvents, buildMonthEvents,
  syncSharedCalendarEvents, syncPersonalGoogleCalendar, downloadIcsFile
} from "./gcal.js";
import { icon, avatarBadge, openDrawer, confirmModal, attachTableCrosshairHover } from "./icons.js";

/**
 * Unified Day Inspector Slide-Over Drawer (opens from Calendar or Staff Matrix).
 */
export function openDayInspector(dateStr, ctx) {
  const { state, showToast, tryAutoSyncShared, onDataChanged, onOpenLogOt, onOpenTimeOff } = ctx;
  const canEdit = state.user.active === true;
  const row = state.rosterMap[dateStr] || {};
  const ph = state.holidays[dateStr];
  const special = state.settings.customSpecialDays?.[dateStr];
  const unavail = getUnavailableForDate(dateStr, state.availabilityList);
  const unavailMap = new Map(unavail.map(u => [u.userName, getCompOffBadgeInfo(u).label]));
  const warnings = detectConflicts(dateStr, row, state.availabilityList, ph);
  const dayOt = (state.otRecords || []).filter(r => r.date === dateStr && r.type === "EARN" && r.status !== "REJECTED");

  const operators = getOperatorProfiles(state);
  const opDayCodes = operators
    .map(op => ({ name: op.name, code: getOperatorShiftCode(row, op.name, dateStr) }))
    .filter(x => x.code);

  const activeStaff = state.employees.filter(e => e.active);
  const staffNames = [...new Set(activeStaff.map(e => e.name))];
  if (!staffNames.includes("Oper")) staffNames.push("Oper");

  const [y, m, d] = dateStr.split("-").map(Number);
  const prettyDate = new Date(y, m - 1, d).toLocaleDateString("en-US", { weekday: "long", month: "short", day: "numeric", year: "numeric" });

  const buildOpts = (selected) => {
    const opts = [`<option value="">— Unassigned —</option>`].concat(
      staffNames.map(n => {
        const off = unavailMap.get(n);
        return `<option value="${esc(n)}" ${selected === n ? "selected" : ""}>${esc(off ? `${n} (${off})` : n)}</option>`;
      })
    );
    if (selected && !staffNames.includes(selected)) {
      opts.push(`<option value="${esc(selected)}" selected>${esc(selected)}</option>`);
    }
    return opts.join("");
  };

  const selectedOffice = new Set(parseOfficeDutyNames(row.officeDuty));

  const bodyHtml = `
    <div class="space-y-5">
      <!-- Contextual Alerts -->
      ${(ph || special || warnings.length) ? `
        <div class="space-y-2">
          ${ph ? `<div class="p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-800 text-xs font-semibold flex items-center gap-2">${icon("calendar", "w-4 h-4 text-rose-500")}<span>HK Public Holiday: ${esc(ph.nameEn)} ${ph.nameTc ? `(${esc(ph.nameTc)})` : ""}</span></div>` : ""}
          ${special ? `<div class="p-3 rounded-xl bg-amber-50 border border-amber-200 text-amber-900 text-xs font-semibold flex items-center gap-2">${icon("sparkles", "w-4 h-4 text-amber-500")}<span>Special Day: ${esc(special.nameEn)} ${special.nameTc ? `(${esc(special.nameTc)})` : ""}</span></div>` : ""}
          ${warnings.length ? `<div class="p-3 rounded-xl bg-rose-50 border border-rose-300 text-rose-700 text-xs space-y-1">${warnings.map(w => `<div class="flex items-center gap-1.5 font-medium">${icon("alert", "w-3.5 h-3.5 text-rose-500")}<span>${esc(w)}</span></div>`).join("")}</div>` : ""}
        </div>` : ""}

      <!-- Active Operator Shift Pills (if scheduled) -->
      ${opDayCodes.length ? `
        <div class="p-3 rounded-2xl bg-slate-50 border border-slate-200 flex flex-wrap items-center justify-between gap-2 text-xs">
          <span class="font-bold text-slate-600 text-[11px] uppercase tracking-wider">Operator Shifts</span>
          <div class="flex flex-wrap gap-1.5">
            ${opDayCodes.map(x => {
              const m = OP_SHIFT_META[x.code];
              return `<span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-md font-mono font-bold text-[11px] ${m?.badgeCls || "bg-slate-200 text-slate-700"}">${esc(x.name)}: ${esc(x.code)}</span>`;
            }).join("")}
          </div>
        </div>` : ""}

      <!-- Quick Actions for This Day -->
      <div class="grid grid-cols-3 gap-2">
        <button type="button" id="insp-log-ot" class="flex items-center justify-center gap-1.5 px-3 py-2 rounded-xl bg-indigo-50 hover:bg-indigo-100 border border-indigo-200 text-indigo-700 text-xs font-semibold transition-colors">
          ${icon("plus", "w-3.5 h-3.5")}<span>Log OT</span>
        </button>
        <button type="button" id="insp-mark-leave" class="flex items-center justify-center gap-1.5 px-3 py-2 rounded-xl bg-emerald-50 hover:bg-emerald-100 border border-emerald-200 text-emerald-700 text-xs font-semibold transition-colors">
          ${icon("palmTree", "w-3.5 h-3.5")}<span>Time Off</span>
        </button>
        <button type="button" id="insp-export-ics" class="flex items-center justify-center gap-1.5 px-3 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-semibold transition-colors">
          ${icon("download", "w-3.5 h-3.5")}<span>Day .ics</span>
        </button>
      </div>

      <!-- Shift Assignment Form -->
      <form id="day-inspector-form" class="space-y-4 text-xs">
        <div class="p-4 rounded-2xl bg-sky-50/60 border border-sky-200/70 space-y-3">
          <div class="flex items-center justify-between">
            <span class="font-bold text-sky-900 uppercase tracking-wider text-[11px]">UAT Batch Shift</span>
            <span class="font-mono text-[11px] text-sky-700">16:30 – 22:30</span>
          </div>
          <div class="grid grid-cols-2 gap-3">
            <div>
              <label class="block font-semibold text-slate-600 mb-1">UAT Primary</label>
              <select name="uatPrimary" ${!canEdit ? "disabled" : ""} class="app-input text-xs py-2">${buildOpts(row.uatPrimary || "")}</select>
            </div>
            <div>
              <label class="block font-semibold text-slate-600 mb-1">UAT Backup</label>
              <select name="uatBackup" ${!canEdit ? "disabled" : ""} class="app-input text-xs py-2">${buildOpts(row.uatBackup || "")}</select>
            </div>
          </div>
        </div>

        <div class="p-4 rounded-2xl bg-indigo-50/60 border border-indigo-200/70 space-y-3">
          <div class="flex items-center justify-between">
            <span class="font-bold text-indigo-900 uppercase tracking-wider text-[11px]">PROD Batch Shift</span>
            <span class="font-mono text-[11px] text-indigo-700">20:00 – 03:30</span>
          </div>
          <div class="grid grid-cols-2 gap-3">
            <div>
              <label class="block font-semibold text-slate-600 mb-1">PROD Primary</label>
              <select name="prdPrimary" ${!canEdit ? "disabled" : ""} class="app-input text-xs py-2">${buildOpts(row.prdPrimary || "")}</select>
            </div>
            <div>
              <label class="block font-semibold text-slate-600 mb-1">PROD Backup</label>
              <select name="prdBackup" ${!canEdit ? "disabled" : ""} class="app-input text-xs py-2">${buildOpts(row.prdBackup || "")}</select>
            </div>
          </div>
        </div>

        <!-- Clickable Office Duty Staff Chips -->
        <div>
          <label class="block font-semibold text-slate-700 mb-1.5">On Duty in Office (Click chips or type)</label>
          <div id="insp-office-chips" class="flex flex-wrap gap-1.5 mb-2">
            ${activeStaff.filter(e => !isShiftOperatorProfile(e)).map(e => {
              const on = selectedOffice.has(e.name);
              return `<button type="button" data-office-chip="${esc(e.name)}" ${!canEdit ? "disabled" : ""} class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-semibold border transition-all ${on ? "bg-slate-900 text-white border-slate-900" : "bg-white text-slate-600 border-slate-200 hover:bg-slate-50"}">${esc(e.name)}</button>`;
            }).join("")}
          </div>
          <input id="insp-office-input" name="officeDuty" type="text" value="${esc(row.officeDuty || "")}" ${!canEdit ? "disabled" : ""} placeholder="e.g. Fung / Andy" class="app-input text-xs py-2" />
        </div>

        <div>
          <label class="block font-semibold text-slate-700 mb-1">Remarks / Maintenance / CHG</label>
          <input name="remarks" type="text" value="${esc(row.remarks || "")}" ${!canEdit ? "disabled" : ""} placeholder="CHG / Reboot / MonthEnd..." class="app-input text-xs py-2" />
        </div>
      </form>

      <!-- Day Activity Summary -->
      ${(dayOt.length || unavail.length) ? `
        <div class="pt-4 border-t border-slate-200 space-y-3 text-xs">
          ${unavail.length ? `
            <div>
              <div class="text-[11px] font-bold uppercase tracking-wider text-slate-400 mb-1.5">Leave &amp; Comp-Off</div>
              <div class="space-y-1.5">
                ${unavail.map(u => {
                  const badge = getCompOffBadgeInfo(u);
                  return `
                  <div class="flex items-center justify-between p-2 rounded-xl border ${badge.pillCls}">
                    <div class="flex items-center gap-2">${avatarBadge(u.userName, "xs")}<span class="font-semibold">${esc(u.userName)}</span></div>
                    <span class="font-bold">${esc(badge.label)} ${u.note ? `· ${esc(u.note)}` : ""}</span>
                  </div>`;
                }).join("")}
              </div>
            </div>` : ""}
          ${dayOt.length ? `
            <div>
              <div class="text-[11px] font-bold uppercase tracking-wider text-slate-400 mb-1.5">Logged Overtime</div>
              <div class="space-y-1.5">
                ${dayOt.map(o => `
                  <div class="flex items-center justify-between p-2 rounded-xl bg-violet-50 border border-violet-200 text-violet-900">
                    <div class="flex items-center gap-2">${avatarBadge(o.userName, "xs")}<span class="font-semibold">${esc(o.userName)}</span><span class="text-violet-700">${esc(o.category)}</span></div>
                    <span class="font-mono font-bold">+${o.hours}h (${o.status})</span>
                  </div>`).join("")}
              </div>
            </div>` : ""}
        </div>` : ""}
    </div>
  `;

  const footerHtml = `
    <button type="button" id="insp-cancel-btn" class="px-4 py-2 rounded-xl border border-slate-200 text-slate-600 hover:bg-slate-100 text-xs font-semibold">Close</button>
    ${canEdit ? `<button type="submit" form="day-inspector-form" id="insp-save-btn" class="inline-flex items-center gap-1.5 px-5 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-bold shadow-sm">${icon("check", "w-3.5 h-3.5")}<span>Save Schedule</span></button>` : ""}
  `;

  openDrawer({
    title: prettyDate,
    subtitle: `Date key: ${dateStr} · HKT Operations`,
    badgeHtml: ph ? `<span class="px-2 py-0.5 rounded-full bg-rose-100 text-rose-700 text-[10px] font-bold">HK PH</span>` : "",
    bodyHtml,
    footerHtml,
    maxWidth: "max-w-lg",
    onMount: ({ bodyEl, close }) => {
      document.getElementById("insp-cancel-btn")?.addEventListener("click", close);

      document.getElementById("insp-log-ot")?.addEventListener("click", () => {
        close();
        onOpenLogOt?.({ prefillDate: dateStr });
      });

      document.getElementById("insp-mark-leave")?.addEventListener("click", () => {
        close();
        onOpenTimeOff?.({ mode: "leave", date: dateStr });
      });

      document.getElementById("insp-export-ics")?.addEventListener("click", () => {
        const evs = buildRosterDayEvents(dateStr, row, state.holidays).filter(e => !e.delete);
        const ok = downloadIcsFile(evs, `RIPEN_TLIC_${dateStr}.ics`);
        showToast(ok ? `Downloaded .ics for ${dateStr}!` : "No shifts/notes on this date to export.", ok ? "success" : "info");
      });

      const officeInput = document.getElementById("insp-office-input");
      bodyEl.querySelectorAll("[data-office-chip]").forEach(btn => {
        btn.addEventListener("click", () => {
          const name = btn.dataset.officeChip;
          const current = new Set(parseOfficeDutyNames(officeInput.value));
          if (current.has(name)) current.delete(name);
          else current.add(name);
          officeInput.value = serializeOfficeDutyNames([...current]);
          btn.className = current.has(name)
            ? "inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-semibold border transition-all bg-slate-900 text-white border-slate-900"
            : "inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-semibold border transition-all bg-white text-slate-600 border-slate-200 hover:bg-slate-50";
        });
      });

      document.getElementById("day-inspector-form")?.addEventListener("submit", async (e) => {
        e.preventDefault();
        const btn = document.getElementById("insp-save-btn");
        if (btn) { btn.disabled = true; btn.textContent = "Saving..."; }
        const fd = new FormData(e.target);
        const payload = {
          date: dateStr,
          month: dateStr.slice(0, 7),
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
          await setDoc(doc(db, "roster", dateStr), payload, { merge: true });
          await addDoc(collection(db, "audit_logs"), {
            actorEmail: state.user.email,
            actorName: state.user.name,
            action: "CALENDAR_DAY_UPDATE",
            targetCollection: "roster",
            targetId: dateStr,
            details: `Updated ${dateStr} via Schedule (UAT: ${payload.uatPrimary || "-"}, PRD: ${payload.prdPrimary || "-"})`,
            timestamp: serverTimestamp()
          });
          await tryAutoSyncShared?.(buildRosterDayEvents(dateStr, payload, state.holidays));
          close();
          showToast(`Saved schedule for ${dateStr}!`, "success");
          await onDataChanged(state.selectedMonth);
        } catch (err) {
          showToast(`Save failed: ${err.message}`, "error");
          if (btn) { btn.disabled = false; btn.textContent = "Save Schedule"; }
        }
      });
    }
  });
}

/**
 * Grouped Staff Matrix View (Top half of Matrix & Calendar):
 * Group 1: Frontline Shift Operators (OP1 / OP2 / OP3) showing D1 / D2 / S3 / S4 / PH / OFF
 * Group 2: Engineers & Backup showing U1 / U2 / P1 / P2 + split CO / CO-AM / CO-PM / AL / SL
 */
function renderStaffMatrixView(container, ctx) {
  const { state, getHKToday, onOpenDayInspector, onSwitchToOperators } = ctx;
  const yearMonth = state.selectedMonth;
  const todayStr = getHKToday();
  const dates = getMonthDates(yearMonth);

  const operatorRows = getOperatorProfiles(state);
  const opNames = new Set(operatorRows.map(o => o.name));

  const engineerRows = state.employees
    .filter(e => e.active !== false && !opNames.has(e.name) && !isShiftOperatorProfile(e))
    .map(e => ({ name: e.name, team: e.team || "Engineer" }));

  const known = new Set([...opNames, ...engineerRows.map(s => s.name)]);
  for (const r of Object.values(state.rosterMap)) {
    for (const n of [r.uatPrimary, r.uatBackup, r.prdPrimary, r.prdBackup]) {
      if (n && !known.has(n) && !/^opers?$/i.test(n)) {
        known.add(n);
        engineerRows.push({ name: n, team: "Team" });
      }
    }
  }

  const colSpanAll = dates.length + 2;

  container.innerHTML = `
    <!-- Framed Team Duty Matrix Card -->
    <div id="matrix-section-anchor" class="app-card overflow-hidden">
      <!-- Dedicated Matrix Section Header Band -->
      <div class="section-header-matrix px-4 py-3 flex flex-wrap items-center justify-between gap-2.5">
        <div class="flex items-center gap-2.5">
          <span class="w-8 h-8 rounded-xl bg-gradient-to-br from-indigo-600 to-sky-500 text-white flex items-center justify-center shadow-sm shrink-0">${icon("users", "w-4 h-4")}</span>
          <div>
            <div class="flex items-center gap-2">
              <h3 class="text-xs sm:text-sm font-extrabold text-slate-900 tracking-tight">Team Duty Matrix</h3>
              <span class="px-2 py-0.5 rounded-full bg-indigo-100 text-indigo-800 text-[10px] font-bold font-mono">${operatorRows.length + engineerRows.length} staff</span>
            </div>
            <p class="text-[11px] text-slate-500">Hover any cell to trace staff row &amp; date column · Click to edit</p>
          </div>
        </div>

        <div class="flex flex-wrap items-center gap-1.5 text-[10px]">
          <span class="px-1.5 py-0.5 rounded bg-sky-600 text-white font-bold">D1/U1</span>
          <span class="px-1.5 py-0.5 rounded bg-indigo-600 text-white font-bold">D2/P1</span>
          <span class="px-1.5 py-0.5 rounded bg-purple-600 text-white font-bold">S4</span>
          <span class="px-1.5 py-0.5 rounded bg-violet-600 text-white font-bold">S3</span>
          <span class="px-1.5 py-0.5 rounded bg-emerald-600 text-white font-bold">CO</span>
          <span class="px-1.5 py-0.5 rounded bg-teal-600 text-white font-bold">CO-AM</span>
          <span class="px-1.5 py-0.5 rounded bg-cyan-600 text-white font-bold">CO-PM</span>
          <span class="px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 font-bold border border-amber-200">AL/OFF</span>
          <button type="button" id="matrix-jump-cal" class="hidden sm:inline-flex items-center gap-1 ml-1 px-2.5 py-1 rounded-lg bg-white hover:bg-slate-100 border border-slate-300 text-slate-700 text-[11px] font-bold transition-colors" title="Scroll to Monthly Calendar">
            ${icon("arrowDown", "w-3 h-3")}<span>Calendar</span>
          </button>
          <button type="button" id="matrix-open-op-tab" class="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-[11px] font-bold shadow-xs transition-colors">
            <span>OP1/OP2 Board →</span>
          </button>
        </div>
      </div>

      <div class="overflow-x-auto">
        <table id="staff-matrix-table" class="roster-table w-full text-[11px]">
          <thead>
            <tr>
              <th class="sticky-col-left px-3 py-2 text-left font-extrabold text-slate-700 min-w-[154px]">Staff Member</th>
              ${dates.map(({ dateStr, dayNum, dow, dayName }, colIdx) => {
                const ph = state.holidays[dateStr];
                const isToday = dateStr === todayStr;
                const colTint = isToday
                  ? "bg-emerald-100 text-emerald-900"
                  : ph || dow === 0
                    ? "bg-rose-50 text-rose-700"
                    : dow === 6
                      ? "bg-indigo-50 text-indigo-700"
                      : "text-slate-700";
                return `
                  <th data-col-idx="${colIdx}" class="px-1 py-1.5 text-center min-w-[38px] transition-colors ${colTint}" title="${esc(ph ? `${dateStr} · ${ph.nameEn}` : dateStr)}">
                    <div class="text-[9px] uppercase font-bold opacity-80">${dayName.slice(0, 2)}</div>
                    <div class="font-mono font-extrabold text-[11px] ${isToday ? "underline decoration-2" : ""}">${dayNum}</div>
                  </th>`;
              }).join("")}
              <th data-col-idx="total" class="px-2.5 py-1.5 text-right font-extrabold text-slate-700 min-w-[60px]">Shifts</th>
            </tr>
          </thead>
          <tbody>
            <!-- Group 1: Frontline Shift Operators (OP1 / OP2 / OP3) -->
            <tr class="bg-indigo-50/80">
              <td colspan="${colSpanAll}" class="px-3 py-1.5 text-[10px] font-extrabold uppercase tracking-wider text-indigo-800">
                Frontline Shift Operators · D1 (1500–2300) · D2 (2200–0800) · S3 (1400–2000) · S4 (1900–0600) · PH (9h)
              </td>
            </tr>
            ${operatorRows.map(op => {
              let workCount = 0;
              const cellsHtml = dates.map(({ dateStr, dow }, colIdx) => {
                const row = state.rosterMap[dateStr] || {};
                const ph = state.holidays[dateStr];
                const isToday = dateStr === todayStr;
                const code = getOperatorShiftCode(row, op.name, dateStr);
                const meta = OP_SHIFT_META[code];
                if (meta?.working) workCount++;

                const cellBg = isToday
                  ? "bg-emerald-50/70"
                  : ph || dow === 0
                    ? "bg-rose-50/45"
                    : dow === 6
                      ? "bg-indigo-50/40"
                      : "bg-white cell-base-normal";

                return `
                  <td data-col-idx="${colIdx}" data-matrix-op-day="${dateStr}" class="px-0.5 py-1 text-center cursor-pointer ${cellBg}" title="${esc(meta ? `${op.name}: ${code} (${meta.window})` : `${op.name}: unassigned`)}">
                    <div class="flex items-center justify-center min-h-[24px]">
                      ${code && meta
                        ? `<span class="px-1.5 py-0.5 rounded font-mono font-bold text-[9px] leading-none shadow-2xs ${meta.badgeCls}">${esc(code)}</span>`
                        : `<span class="text-slate-300 text-[10px]">·</span>`}
                    </div>
                  </td>`;
              }).join("");

              return `
                <tr data-hover-row="1">
                  <td class="sticky-col-left bg-white cell-base-normal px-3 py-1.5">
                    <div class="flex items-center gap-2">
                      ${avatarBadge(op.name, "xs")}
                      <div class="min-w-0">
                        <div class="font-bold text-slate-900 truncate leading-tight">${esc(op.name)}</div>
                        <div class="text-[9px] font-semibold leading-tight ${op.isSubstitute ? "text-amber-600" : "text-indigo-600"}">${op.isSubstitute ? "Substitute" : "Shift Operator"}</div>
                      </div>
                    </div>
                  </td>
                  ${cellsHtml}
                  <td data-col-idx="total" class="px-2.5 py-1.5 text-right font-mono font-extrabold text-indigo-700 bg-slate-50/80">${workCount}</td>
                </tr>`;
            }).join("")}

            <!-- Group 2: Engineers & Backup -->
            <tr class="bg-slate-100">
              <td colspan="${colSpanAll}" class="px-3 py-1.5 text-[10px] font-extrabold uppercase tracking-wider text-slate-700">
                Engineers &amp; Backup · U1/U2 (UAT) · P1/P2 (PROD) · CO / CO-AM / CO-PM (Comp-Off)
              </td>
            </tr>
            ${engineerRows.map(staff => {
              let shiftCount = 0;
              const cellsHtml = dates.map(({ dateStr, dow }, colIdx) => {
                const row = state.rosterMap[dateStr] || {};
                const ph = state.holidays[dateStr];
                const isToday = dateStr === todayStr;
                const unavails = getUnavailableForDate(dateStr, state.availabilityList).filter(u => u.userName === staff.name);

                const tags = [];
                if (row.uatPrimary === staff.name) { tags.push(`<span class="px-1 py-0.5 rounded bg-sky-600 text-white font-bold text-[9px] leading-none">U1</span>`); shiftCount++; }
                if (row.uatBackup === staff.name) { tags.push(`<span class="px-1 py-0.5 rounded bg-sky-100 text-sky-800 font-bold text-[9px] leading-none">U2</span>`); }
                if (row.prdPrimary === staff.name) { tags.push(`<span class="px-1 py-0.5 rounded bg-indigo-600 text-white font-bold text-[9px] leading-none">P1</span>`); shiftCount++; }
                if (row.prdBackup === staff.name) { tags.push(`<span class="px-1 py-0.5 rounded bg-indigo-100 text-indigo-800 font-bold text-[9px] leading-none">P2</span>`); }
                for (const u of unavails) {
                  const b = getCompOffBadgeInfo(u);
                  tags.push(`<span class="px-1 py-0.5 rounded font-bold text-[8.5px] leading-none whitespace-nowrap ${b.matrixCls}" title="${esc(b.label)}">${esc(b.shortCode)}</span>`);
                }

                const cellBg = isToday
                  ? "bg-emerald-50/70"
                  : ph || dow === 0
                    ? "bg-rose-50/45"
                    : dow === 6
                      ? "bg-indigo-50/40"
                      : "bg-white cell-base-normal";

                return `
                  <td data-col-idx="${colIdx}" data-matrix-day="${dateStr}" class="px-0.5 py-1 text-center cursor-pointer ${cellBg}">
                    <div class="flex flex-col items-center justify-center gap-0.5 min-h-[24px]">
                      ${tags.join("")}
                    </div>
                  </td>`;
              }).join("");

              return `
                <tr data-hover-row="1">
                  <td class="sticky-col-left bg-white cell-base-normal px-3 py-1.5">
                    <div class="flex items-center gap-2">
                      ${avatarBadge(staff.name, "xs")}
                      <div class="min-w-0">
                        <div class="font-bold text-slate-900 truncate leading-tight">${esc(staff.name)}</div>
                        <div class="text-[9px] text-slate-500 truncate leading-tight">${esc(staff.team)}</div>
                      </div>
                    </div>
                  </td>
                  ${cellsHtml}
                  <td data-col-idx="total" class="px-2.5 py-1.5 text-right font-mono font-extrabold text-slate-800 bg-slate-50/80">${shiftCount}</td>
                </tr>`;
            }).join("")}
          </tbody>
        </table>
      </div>
    </div>
  `;

  attachTableCrosshairHover(document.getElementById("staff-matrix-table"));

  document.getElementById("matrix-jump-cal")?.addEventListener("click", () => {
    document.getElementById("calendar-section-anchor")?.scrollIntoView({ behavior: "smooth", block: "start" });
  });
  document.getElementById("matrix-open-op-tab")?.addEventListener("click", () => onSwitchToOperators?.());
  container.querySelectorAll("[data-matrix-op-day]").forEach(td => {
    td.addEventListener("click", () => onSwitchToOperators?.());
  });
  container.querySelectorAll("[data-matrix-day]").forEach(td => {
    td.addEventListener("click", () => onOpenDayInspector?.(td.dataset.matrixDay));
  });
}

/**
 * Unified Schedule & Roster Page:
 * - Default ("combined"): Grouped Staff Matrix (Operators + Engineers) on top + Compact Calendar below
 * - "operators": Dedicated OP1 / OP2 / OP3 Shift Board (D1/D2/S3/S4/PH dropdowns, weekly >54h OT, shift mix)
 * - "bulk": Full monthly Bulk Roster Grid spreadsheet editor
 */
export function renderSchedulePage(container, ctx) {
  const { state, showToast, getHKToday, onDataChanged } = ctx;
  const yearMonth = state.selectedMonth;
  const todayStr = getHKToday();
  const canEdit = state.user.active === true;
  const myName = state.user.name;

  if (!["combined", "operators", "bulk"].includes(state.scheduleView)) {
    state.scheduleView = "combined";
  }
  const activeView = state.scheduleView;

  const gcal = state.settings.gcal || {};
  const hasShared = Boolean(gcal.webhookUrl && gcal.webhookToken);
  const hasOAuth = Boolean(gcal.oauthClientId);

  const [y, m] = yearMonth.split("-").map(Number);
  const monthLabel = new Date(y, m - 1, 1).toLocaleString("en-US", { month: "long", year: "numeric" });

  let bulkToolsApi = null;
  let opToolsApi = null;

  container.innerHTML = `
    <!-- Unified Schedule Toolbar -->
    <div class="app-card p-3.5 sm:p-4 mb-5 flex flex-wrap items-center justify-between gap-3">
      <!-- Month Navigation -->
      <div class="flex items-center gap-1.5">
        <button id="sched-prev" class="p-2 rounded-xl border border-slate-200 hover:bg-slate-50 text-slate-600 transition-colors" title="Previous Month">${icon("chevronLeft", "w-4 h-4")}</button>
        <div class="relative">
          <input id="sched-month-picker" type="month" value="${yearMonth}" class="border border-slate-200 rounded-xl px-3 py-1.5 text-xs sm:text-sm font-bold text-slate-800 bg-white focus:outline-none focus:border-indigo-500 cursor-pointer" title="${monthLabel}" />
        </div>
        <button id="sched-next" class="p-2 rounded-xl border border-slate-200 hover:bg-slate-50 text-slate-600 transition-colors" title="Next Month">${icon("chevronRight", "w-4 h-4")}</button>
        <button id="sched-today" class="px-3 py-1.5 rounded-xl bg-emerald-50 hover:bg-emerald-100 border border-emerald-200 text-emerald-700 text-xs font-semibold transition-colors">Today</button>
      </div>

      <!-- 3-Tab View Mode Switcher -->
      <div class="segmented-control overflow-x-auto max-w-full">
        <button type="button" data-sched-view="combined" class="segmented-btn ${activeView === "combined" ? "is-active" : ""}">
          ${icon("calendar", "w-3.5 h-3.5")}<span>Matrix &amp; Calendar</span>
        </button>
        <button type="button" data-sched-view="operators" class="segmented-btn ${activeView === "operators" ? "is-active" : ""}">
          ${icon("clock", "w-3.5 h-3.5")}<span>Operator Shifts</span>
        </button>
        <button type="button" data-sched-view="bulk" class="segmented-btn ${activeView === "bulk" ? "is-active" : ""}">
          ${icon("table", "w-3.5 h-3.5")}<span>Bulk Grid</span>
        </button>
      </div>

      <!-- Contextual Actions & Sync Dropdown -->
      <div class="flex flex-wrap items-center gap-2">
        ${activeView === "bulk" && canEdit ? `
          <div class="relative">
            <button type="button" id="btn-autofill-menu" class="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-indigo-50 hover:bg-indigo-100 border border-indigo-200 text-indigo-700 text-xs font-semibold transition-colors">
              ${icon("sparkles", "w-3.5 h-3.5")}<span>Auto-Fill</span>${icon("chevronDown", "w-3.5 h-3.5")}
            </button>
            <div id="autofill-dropdown" class="hidden absolute right-0 mt-2 w-64 bg-white rounded-2xl dropdown-menu py-1.5 z-30 text-xs">
              <button type="button" id="af-uat-prd" class="w-full text-left px-3.5 py-2 hover:bg-slate-50 font-medium text-slate-700 flex items-center gap-2">${icon("copy", "w-3.5 h-3.5 text-sky-600")}<span>Fill Blank PROD from UAT</span></button>
              <button type="button" id="af-week1" class="w-full text-left px-3.5 py-2 hover:bg-slate-50 font-medium text-slate-700 flex items-center gap-2">${icon("layers", "w-3.5 h-3.5 text-indigo-600")}<span>Copy Week 1 → Rest of Month</span></button>
              <button type="button" id="af-autotag" class="w-full text-left px-3.5 py-2 hover:bg-slate-50 font-medium text-slate-700 flex items-center gap-2">${icon("sparkles", "w-3.5 h-3.5 text-amber-600")}<span>Auto-Tag 3rd Sun &amp; Month-End</span></button>
            </div>
          </div>` : ""}

        <div class="relative">
          <button type="button" id="btn-sync-menu" class="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-white hover:bg-slate-50 border border-slate-200 text-slate-700 text-xs font-semibold transition-colors">
            ${icon("refresh", "w-3.5 h-3.5 text-indigo-600")}<span>Calendar Sync</span>${icon("chevronDown", "w-3.5 h-3.5")}
          </button>
          <div id="sync-dropdown" class="hidden absolute right-0 mt-2 w-64 bg-white rounded-2xl dropdown-menu py-1.5 z-30 text-xs">
            ${hasShared ? `<button type="button" id="sync-shared-btn" class="w-full text-left px-3.5 py-2.5 hover:bg-indigo-50/70 font-semibold text-indigo-700 flex items-center gap-2">${icon("refresh", "w-3.5 h-3.5")}<span>Sync Month → Shared Calendar</span></button>` : ""}
            ${hasOAuth ? `<button type="button" id="sync-personal-btn" class="w-full text-left px-3.5 py-2.5 hover:bg-emerald-50/70 font-semibold text-emerald-700 flex items-center gap-2">${icon("calendar", "w-3.5 h-3.5")}<span>Sync My Shifts → Google Cal</span></button>` : ""}
            <button type="button" id="sync-ics-all" class="w-full text-left px-3.5 py-2 hover:bg-slate-50 font-medium text-slate-700 flex items-center gap-2">${icon("download", "w-3.5 h-3.5 text-slate-500")}<span>Export Month .ics (All Team)</span></button>
            <button type="button" id="sync-ics-mine" class="w-full text-left px-3.5 py-2 hover:bg-slate-50 font-medium text-slate-700 flex items-center gap-2">${icon("download", "w-3.5 h-3.5 text-slate-500")}<span>Export Month .ics (My Shifts)</span></button>
          </div>
        </div>
      </div>
    </div>

    <div id="schedule-view-body"></div>
  `;

  const syncDrop = document.getElementById("sync-dropdown");
  const afDrop = document.getElementById("autofill-dropdown");
  const closeMenus = () => { syncDrop?.classList.add("hidden"); afDrop?.classList.add("hidden"); };

  document.getElementById("btn-sync-menu")?.addEventListener("click", (e) => {
    e.stopPropagation();
    afDrop?.classList.add("hidden");
    syncDrop?.classList.toggle("hidden");
  });
  document.getElementById("btn-autofill-menu")?.addEventListener("click", (e) => {
    e.stopPropagation();
    syncDrop?.classList.add("hidden");
    afDrop?.classList.toggle("hidden");
  });
  if (window.__schedOutsideClick) {
    document.removeEventListener("click", window.__schedOutsideClick);
  }
  window.__schedOutsideClick = closeMenus;
  document.addEventListener("click", window.__schedOutsideClick);

  async function guardUnsaved(fn) {
    if (bulkToolsApi?.hasUnsaved?.() || opToolsApi?.hasUnsaved?.()) {
      const ok = await confirmModal({
        title: "Unsaved Shift Changes",
        message: "You have unsaved edits. Switch view or month and discard them?",
        confirmText: "Discard & Continue",
        tone: "danger"
      });
      if (!ok) return;
    }
    fn();
  }

  document.getElementById("sched-prev").addEventListener("click", () => guardUnsaved(() => onDataChanged(shiftMonth(yearMonth, -1))));
  document.getElementById("sched-next").addEventListener("click", () => guardUnsaved(() => onDataChanged(shiftMonth(yearMonth, 1))));
  document.getElementById("sched-today").addEventListener("click", () => guardUnsaved(() => onDataChanged(todayStr.slice(0, 7))));
  document.getElementById("sched-month-picker").addEventListener("change", (e) => {
    if (e.target.value) guardUnsaved(() => onDataChanged(e.target.value));
  });

  container.querySelectorAll("[data-sched-view]").forEach(btn => {
    btn.addEventListener("click", () => {
      const nextView = btn.dataset.schedView;
      if (nextView === state.scheduleView) return;
      guardUnsaved(() => {
        state.scheduleView = nextView;
        renderSchedulePage(container, ctx);
      });
    });
  });

  document.getElementById("sync-shared-btn")?.addEventListener("click", async () => {
    closeMenus();
    try {
      showToast("Syncing month to Shared Calendar...", "info");
      const events = buildMonthEvents(state, { onlyForUserName: null, includeDeletes: true });
      const res = await syncSharedCalendarEvents(events, gcal);
      showToast(`Shared Calendar synced! Created: ${res.created}, Updated: ${res.updated}, Removed: ${res.deleted}`, "success");
    } catch (err) {
      showToast(`Shared sync failed: ${err.message}`, "error");
    }
  });

  document.getElementById("sync-personal-btn")?.addEventListener("click", async () => {
    closeMenus();
    try {
      showToast("Syncing your shifts to Google Calendar...", "info");
      const events = buildMonthEvents(state, { onlyForUserName: myName, includeDeletes: false });
      if (events.length === 0) {
        showToast(`No shifts or approved comp-off found for ${myName} in ${yearMonth}.`, "info");
      } else {
        const res = await syncPersonalGoogleCalendar(events, gcal.oauthClientId);
        showToast(`Personal Google Calendar synced! Created: ${res.created}, Updated: ${res.updated}`, "success");
      }
    } catch (err) {
      showToast(`Personal sync failed: ${err.message}`, "error");
    }
  });

  document.getElementById("sync-ics-all")?.addEventListener("click", () => {
    closeMenus();
    const events = buildMonthEvents(state, { onlyForUserName: null, includeDeletes: false });
    const ok = downloadIcsFile(events, `RIPEN_TLIC_${yearMonth}.ics`);
    showToast(ok ? "Team .ics file downloaded!" : "No events to export for this month.", ok ? "success" : "info");
  });

  document.getElementById("sync-ics-mine")?.addEventListener("click", () => {
    closeMenus();
    const events = buildMonthEvents(state, { onlyForUserName: myName, includeDeletes: false });
    const ok = downloadIcsFile(events, `RIPEN_TLIC_${yearMonth}_${myName}.ics`);
    showToast(ok ? `Downloaded .ics for ${myName}!` : `No shifts found for ${myName} in ${yearMonth}.`, ok ? "success" : "info");
  });

  const body = document.getElementById("schedule-view-body");
  const childCtx = {
    ...ctx,
    onOpenDayInspector: (dateStr) => openDayInspector(dateStr, ctx),
    onSwitchToOperators: () => { state.scheduleView = "operators"; renderSchedulePage(container, ctx); },
    onRegisterBulkTools: (api) => { bulkToolsApi = api; },
    onRegisterOpTools: (api) => { opToolsApi = api; }
  };

  if (activeView === "combined") {
    body.innerHTML = `
      <div>
        <div id="sched-matrix-slot"></div>
        <div class="workspace-divider" aria-hidden="true">
          <span class="workspace-divider-pill">
            ${icon("calendar", "w-3.5 h-3.5 text-teal-600")}
            <span>Monthly Visual Calendar</span>
          </span>
        </div>
        <div id="sched-calendar-slot"></div>
      </div>
    `;
    renderStaffMatrixView(document.getElementById("sched-matrix-slot"), childCtx);
    renderCalendarView(document.getElementById("sched-calendar-slot"), childCtx);
  } else if (activeView === "operators") {
    renderOperatorShiftsView(body, childCtx);
  } else if (activeView === "bulk") {
    renderRosterBulkGrid(body, childCtx);
    document.getElementById("af-uat-prd")?.addEventListener("click", () => { closeMenus(); bulkToolsApi?.copyUatToPrd(); });
    document.getElementById("af-week1")?.addEventListener("click", () => { closeMenus(); bulkToolsApi?.copyWeek1ToRest(); });
    document.getElementById("af-autotag")?.addEventListener("click", () => { closeMenus(); bulkToolsApi?.autoTagMonthly(); });
  }
}
