import {
  collection, doc, getDocs, addDoc, query, orderBy, limit,
  writeBatch, serverTimestamp
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";
import { db } from "./firebase-config.js";
import { esc } from "./roster.js";
import { icon, confirmModal } from "./icons.js";

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function makePendingEmail(name) {
  const slug = String(name || "staff").toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "") || "staff";
  return `pending_${slug}@unassigned.local`;
}

const MONTH_ABBR = {
  jan: "01", feb: "02", mar: "03", apr: "04", may: "05", jun: "06",
  jul: "07", aug: "08", sep: "09", oct: "10", nov: "11", dec: "12"
};

function excelDateToYMD(val, defaultYear = "2026") {
  if (val === null || val === undefined || val === "") return null;
  if (typeof val === "number" && val > 35000 && val < 70000 && window.XLSX?.SSF) {
    const d = window.XLSX.SSF.parse_date_code(val);
    if (d && d.y && d.m && d.d) {
      return `${d.y}-${String(d.m).padStart(2, "0")}-${String(d.d).padStart(2, "0")}`;
    }
  }
  if (typeof val === "string") {
    const s = val.trim();
    const m1 = s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
    if (m1) return `${m1[1]}-${m1[2].padStart(2, "0")}-${m1[3].padStart(2, "0")}`;
    // Supports strings like "17Dec PM", "17 Dec", "17-Dec-2026"
    const m2 = s.match(/^(\d{1,2})[\s-]*(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)(?:[\s-]*(\d{4}))?/i);
    if (m2) {
      const yr = m2[3] || defaultYear;
      const mo = MONTH_ABBR[m2[2].toLowerCase()];
      return `${yr}-${mo}-${m2[1].padStart(2, "0")}`;
    }
  }
  return null;
}

function parseClaimDateCell(val, defaultYear = "2026") {
  const date = excelDateToYMD(val, defaultYear);
  if (!date) return null;
  const raw = String(val || "");
  let halfHint = null;
  if (/\bPM\b/i.test(raw)) halfHint = "HALF_PM";
  else if (/\bAM\b/i.test(raw)) halfHint = "HALF_AM";
  return { date, halfHint };
}

function inferCategory(remarks, hours, isSatOrSun) {
  const txt = String(remarks || "");
  if (/dr\s*drill/i.test(txt)) return "DR Drill";
  if (/chg[-\s]*\d+/i.test(txt)) return "CHG";
  if (/patch|os\s*upgrade/i.test(txt)) return "Windows Patching";
  if (/reboot/i.test(txt)) return "System Reboot";
  if (/incident|troobl|troubleshoot/i.test(txt)) return "Incident";
  if (/healthc|down/i.test(txt)) return "Healthcheck";
  if (/observe|learning/i.test(txt)) return "Training / Observe";
  return isSatOrSun && hours <= 2 ? "Other" : "TWS Batch";
}

function extractTicketRef(remarks) {
  const m = String(remarks || "").match(/CHG[-\s]?\d+/i);
  return m ? m[0].toUpperCase() : "";
}

function splitStaffTokens(raw) {
  if (!raw || raw === "-") return [];
  return String(raw)
    .split(/[\/&,]+/)
    .map(s => s.trim())
    .filter(s => s && s !== "-" && !/^opers?$/i.test(s));
}

// =========================================================================
// Parser 1: TWS Roster & OT Workbook (e.g. TWS_Roster_for_Sep_to_Nov_2026.xlsx)
// =========================================================================
function parseTwsWorkbook(wb) {
  const sheetName = wb.SheetNames.find(n => /unix_tws|tws\s*roster/i.test(n)) || wb.SheetNames[0];
  const ws = wb.Sheets[sheetName];
  const rows = window.XLSX.utils.sheet_to_json(ws, { header: 1, raw: true, defval: null });

  const headerIdx = rows.findIndex(r =>
    r && String(r[0] || "").trim().toLowerCase() === "date" &&
    String(r[2] || "").trim().toLowerCase() === "primary"
  );
  if (headerIdx < 0) return null;

  const headerRow = rows[headerIdx];
  const staffCols = [];
  for (let c = 12; c < headerRow.length; c++) {
    const label = String(headerRow[c] || "").replace(/\s+/g, " ").trim();
    if (!label) continue;
    const cleanName = label.replace(/\bOT\b/i, "").trim();
    if (cleanName) staffCols.push({ colIdx: c, name: cleanName });
  }

  let claimedRowIdx = -1;
  let dateClaimedHeaderIdx = -1;
  for (let r = headerIdx + 1; r < rows.length; r++) {
    const colL = String(rows[r]?.[11] || "").trim().toLowerCase();
    const colM = String(rows[r]?.[12] || "").trim().toLowerCase();
    if (colL.startsWith("claimed")) claimedRowIdx = r;
    if (colM.includes("date claimed")) dateClaimedHeaderIdx = r;
  }

  const rosterRows = [];
  const earnEntries = [];
  const staffStats = new Map();
  const ensureStaff = (name, defaultTeam = "Engineer") => {
    if (!staffStats.has(name)) {
      staffStats.set(name, { name, defaultTeam, earned: 0, claimed: 0, balance: 0, claimDates: [] });
    }
    return staffStats.get(name);
  };
  for (const sc of staffCols) ensureStaff(sc.name, "Engineer");

  const stopRow = claimedRowIdx > 0 ? claimedRowIdx - 1 : rows.length;
  let inferredYear = "2026";

  for (let r = headerIdx + 1; r < stopRow; r++) {
    const row = rows[r];
    if (!row) continue;
    const dateStr = excelDateToYMD(row[0]);
    if (!dateStr) continue;
    inferredYear = dateStr.slice(0, 4);

    const cleanVal = (v) => {
      const s = String(v ?? "").trim();
      return s === "-" ? "" : s;
    };

    const uatPrimary = cleanVal(row[2]);
    const uatBackup = cleanVal(row[3]);
    const prdPrimary = cleanVal(row[8]);
    const prdBackup = cleanVal(row[9]);
    const officeDuty = cleanVal(row[11]);
    const uatRem = cleanVal(row[4]);
    const prdRem = cleanVal(row[10]);
    const mergedRemarks = [uatRem, prdRem]
      .filter(Boolean)
      .filter((v, i, arr) => arr.indexOf(v) === i)
      .join(" | ");

    for (const nm of [...splitStaffTokens(uatPrimary), ...splitStaffTokens(uatBackup), ...splitStaffTokens(prdPrimary), ...splitStaffTokens(prdBackup)]) {
      ensureStaff(nm, "Engineer");
    }

    rosterRows.push({
      date: dateStr,
      month: dateStr.slice(0, 7),
      uatPrimary, uatBackup, prdPrimary, prdBackup,
      officeDuty,
      remarks: mergedRemarks
    });

    const dow = new Date(`${dateStr}T00:00:00`).getDay();
    for (const sc of staffCols) {
      const hrs = Number(row[sc.colIdx]);
      if (!isNaN(hrs) && hrs > 0) {
        const rounded = round2(hrs);
        ensureStaff(sc.name).earned = round2(ensureStaff(sc.name).earned + rounded);
        earnEntries.push({
          staffName: sc.name,
          date: dateStr,
          month: dateStr.slice(0, 7),
          hours: rounded,
          category: inferCategory(mergedRemarks, rounded, dow === 0 || dow === 6),
          ticketRef: extractTicketRef(mergedRemarks),
          reason: mergedRemarks || "Legacy TWS Roster OT"
        });
      }
    }
  }

  const claimEntries = [];
  if (claimedRowIdx > 0) {
    for (const sc of staffCols) {
      const claimedHrs = round2(Number(rows[claimedRowIdx]?.[sc.colIdx]) || 0);
      const parsedDates = [];
      if (dateClaimedHeaderIdx > 0) {
        for (let r = dateClaimedHeaderIdx + 1; r < rows.length; r++) {
          const hit = parseClaimDateCell(rows[r]?.[sc.colIdx], inferredYear);
          if (hit) parsedDates.push(hit);
        }
      }
      const st = ensureStaff(sc.name);
      st.claimed = claimedHrs;
      st.claimDates = parsedDates.map(d => d.date);
      st.balance = round2(st.earned - claimedHrs);

      if (claimedHrs <= 0) continue;

      if (parsedDates.length > 0 && round2(parsedDates.length * 9) === claimedHrs) {
        for (const item of parsedDates) {
          claimEntries.push({
            staffName: sc.name, date: item.date, month: item.date.slice(0, 7),
            hours: 9, dayType: "FULL", reason: "Legacy OT Claim (Full Day)"
          });
        }
      } else if (parsedDates.length === 1) {
        const item = parsedDates[0];
        const dt = item.halfHint || (claimedHrs === 4 ? "HALF_AM" : claimedHrs === 9 ? "FULL" : "CUSTOM");
        claimEntries.push({
          staffName: sc.name, date: item.date, month: item.date.slice(0, 7),
          hours: claimedHrs, dayType: dt, reason: `Legacy OT Claim (${claimedHrs}h)`
        });
      } else if (parsedDates.length > 1) {
        const first = parsedDates[0];
        const others = parsedDates.slice(1).map(d => d.date).join(", ");
        claimEntries.push({
          staffName: sc.name, date: first.date, month: first.date.slice(0, 7),
          hours: claimedHrs, dayType: claimedHrs === 9 ? "FULL" : "CUSTOM",
          reason: `Legacy OT Claim (${claimedHrs}h; Excel also listed ${others})`
        });
      } else {
        const fallbackDate = rosterRows[rosterRows.length - 1]?.date || `${inferredYear}-12-31`;
        claimEntries.push({
          staffName: sc.name, date: fallbackDate, month: fallbackDate.slice(0, 7),
          hours: claimedHrs, dayType: "CUSTOM", reason: "Legacy OT Claim (No date listed in Excel)"
        });
      }
    }
  }

  return {
    kind: "tws",
    sheetNames: [sheetName],
    rosterRows,
    earnEntries,
    claimEntries,
    availabilityEntries: [],
    operatorWeeklyOt: [],
    staffList: [...staffStats.values()]
  };
}

// =========================================================================
// Parser 2: Operator Shift Roster Workbook (e.g. Operator_Roster_2027_v2.xlsm)
// =========================================================================
const OP_SHIFT_HOURS = { D1: 8, D2: 10, S3: 8, S4: 11, S5: 12 };

function parseOperatorRosterWorkbook(wb) {
  const rosterSheets = wb.SheetNames.filter(n => /roster/i.test(n) && !/unix_tws/i.test(n));
  if (!rosterSheets.length) return null;

  const dayMap = new Map();
  const availEntries = [];
  const weeklyOtEntries = [];
  const staffStats = new Map();
  const usedSheets = [];

  for (const sName of rosterSheets) {
    const ws = wb.Sheets[sName];
    const rows = window.XLSX.utils.sheet_to_json(ws, { header: 1, raw: true, defval: null });

    // Locate "Operator" header row (typically row index 3 -> Excel Row 4)
    const opHdrIdx = rows.findIndex(r => r && String(r[0] || "").trim().toLowerCase() === "operator");
    if (opHdrIdx < 0) continue;

    // Locate calendar date row right below it (Excel Row 5)
    let dateRowIdx = -1;
    for (let r = opHdrIdx + 1; r <= opHdrIdx + 3 && r < rows.length; r++) {
      if (excelDateToYMD(rows[r]?.[2])) {
        dateRowIdx = r;
        break;
      }
    }
    if (dateRowIdx < 0) continue;

    usedSheets.push(sName);
    const dateCols = [];
    for (let c = 2; c < (rows[dateRowIdx]?.length || 0); c++) {
      const d = excelDateToYMD(rows[dateRowIdx][c]);
      if (d) dateCols.push({ col: c, date: d });
    }
    if (!dateCols.length) continue;

    // Optional notes row (Row 7: Xmas, 3rd Sun, M-End, NYD)
    const notesRowIdx = dateRowIdx + 2;
    const notesRow = rows[notesRowIdx] || [];

    // Operator rows start at dateRowIdx + 3 (Row 8) until "On-Duty Staff" or empty col 0
    for (let r = dateRowIdx + 3; r < rows.length; r++) {
      const row = rows[r];
      if (!row) break;
      const opName = String(row[0] || "").trim();
      if (!opName || /on-duty|coverage|weekly/i.test(opName)) break;
      const roleNote = String(row[1] || "").trim();

      if (!staffStats.has(opName)) {
        staffStats.set(opName, {
          name: opName,
          defaultTeam: "Operator",
          isSubstitute: /sub/i.test(roleNote),
          earned: 0,
          claimed: 0,
          balance: 0,
          claimDates: []
        });
      }

      // Evaluate 4 weekly blocks of 7 days for weekly OT > 54h
      for (let w = 0; w < dateCols.length; w += 7) {
        const weekSlice = dateCols.slice(w, w + 7);
        let wkHrs = 0;
        let otDate = null;
        for (const dc of weekSlice) {
          const code = String(row[dc.col] || "").trim().toUpperCase();
          if (OP_SHIFT_HOURS[code]) {
            wkHrs += OP_SHIFT_HOURS[code];
            if (code === "S3" || code === "S4" || !otDate) otDate = dc.date;
          }
        }
        if (wkHrs > 54 && otDate) {
          const otHrs = round2(wkHrs - 54);
          weeklyOtEntries.push({
            staffName: opName,
            date: otDate,
            month: otDate.slice(0, 7),
            hours: otHrs,
            category: "System Reboot",
            ticketRef: "",
            reason: `Operator weekly shift hours (${wkHrs}h vs 54h target · ${sName})`
          });
        }
      }

      for (const dc of dateCols) {
        const code = String(row[dc.col] || "").trim().toUpperCase();
        const dayNote = String(notesRow[dc.col] || "").trim();
        if (!code) continue;

        if (!dayMap.has(dc.date)) {
          dayMap.set(dc.date, {
            date: dc.date,
            month: dc.date.slice(0, 7),
            uatPrimary: "",
            uatBackup: "",
            prdPrimary: "",
            prdBackup: "",
            officeDuty: "",
            remarks: "",
            operatorShifts: {}
          });
        }
        const entry = dayMap.get(dc.date);
        entry.operatorShifts[opName] = code;

        if (code === "D1") {
          entry.uatPrimary = entry.uatPrimary ? `${entry.uatPrimary} / ${opName}` : opName;
        } else if (code === "D2" || code === "S4" || code === "S5") {
          entry.prdPrimary = entry.prdPrimary ? `${entry.prdPrimary} / ${opName}` : opName;
        } else if (code === "S3") {
          entry.prdPrimary = entry.prdPrimary ? `${entry.prdPrimary} / ${opName}` : opName;
          const tag = `3rd Sunday Shift (S3): ${opName}`;
          if (!entry.remarks.includes(tag)) entry.remarks = entry.remarks ? `${entry.remarks} | ${tag}` : tag;
        } else if (code === "AL" || code === "SL") {
          availEntries.push({
            staffName: opName,
            startDate: dc.date,
            endDate: dc.date,
            type: code === "AL" ? "Annual Leave" : "Sick Leave",
            note: `Imported from ${sName}`
          });
        }

        if (dayNote && /m-end/i.test(dayNote) && !/monthend|month\s*end/i.test(entry.remarks)) {
          entry.remarks = entry.remarks ? `${entry.remarks} | MonthEnd extended tasks` : "MonthEnd extended tasks";
        }
      }
    }
  }

  if (!usedSheets.length) return null;

  const rosterRows = [...dayMap.values()]
    .filter(r => r.uatPrimary || r.prdPrimary || r.remarks || Object.keys(r.operatorShifts || {}).length > 0)
    .sort((a, b) => a.date.localeCompare(b.date));

  return {
    kind: "operator",
    sheetNames: usedSheets,
    rosterRows,
    earnEntries: [],
    claimEntries: [],
    availabilityEntries: availEntries,
    operatorWeeklyOt: weeklyOtEntries,
    staffList: [...staffStats.values()]
  };
}

function mergeParsedWorkbooks(results) {
  const rosterByDate = new Map();
  const earnEntries = [];
  const claimEntries = [];
  const availabilityEntries = [];
  const operatorWeeklyOt = [];
  const staffMap = new Map();
  const sourceLabels = [];

  // Process TWS workbooks first so Operator Roster can enrich "Opers" slots on overlapping dates
  const ordered = [...results].sort((a, b) => (a.kind === "tws" ? -1 : 1) - (b.kind === "tws" ? -1 : 1));

  for (const res of ordered) {
    sourceLabels.push(`${res.fileName} (${res.sheetNames.join(", ")})`);
    for (const st of res.staffList) {
      if (!staffMap.has(st.name)) {
        staffMap.set(st.name, { ...st });
      } else {
        const cur = staffMap.get(st.name);
        cur.earned = round2(cur.earned + st.earned);
        cur.claimed = round2(cur.claimed + st.claimed);
        cur.balance = round2(cur.earned - cur.claimed);
      }
    }

    earnEntries.push(...res.earnEntries);
    claimEntries.push(...res.claimEntries);
    availabilityEntries.push(...res.availabilityEntries);
    operatorWeeklyOt.push(...res.operatorWeeklyOt);

    for (const r of res.rosterRows) {
      if (!rosterByDate.has(r.date)) {
        rosterByDate.set(r.date, { ...r, operatorShifts: r.operatorShifts ? { ...r.operatorShifts } : undefined });
      } else {
        const existing = rosterByDate.get(r.date);
        // Enrich generic "Opers" / "Oper" or blank slots with specific Operator Roster assignment
        if (r.uatPrimary && (!existing.uatPrimary || /^opers?$/i.test(existing.uatPrimary))) {
          existing.uatPrimary = r.uatPrimary;
        }
        if (r.prdPrimary && (!existing.prdPrimary || /^opers?$/i.test(existing.prdPrimary))) {
          existing.prdPrimary = r.prdPrimary;
        }
        if (r.remarks && !existing.remarks.includes(r.remarks)) {
          existing.remarks = existing.remarks ? `${existing.remarks} | ${r.remarks}` : r.remarks;
        }
        if (r.operatorShifts) {
          existing.operatorShifts = { ...(existing.operatorShifts || {}), ...r.operatorShifts };
        }
      }
    }
  }

  const rosterRows = [...rosterByDate.values()].sort((a, b) => a.date.localeCompare(b.date));
  const hasOperatorShifts = rosterRows.some(r => r.operatorShifts && Object.keys(r.operatorShifts).length > 0);
  return {
    sourceLabels,
    hasOperatorShifts,
    dateRange: rosterRows.length ? `${rosterRows[0].date} → ${rosterRows[rosterRows.length - 1].date}` : "-",
    rosterRows,
    earnEntries,
    claimEntries,
    availabilityEntries,
    operatorWeeklyOt,
    staffList: [...staffMap.values()]
  };
}

async function commitBatchedWrites(ops) {
  const CHUNK = 400;
  for (let i = 0; i < ops.length; i += CHUNK) {
    const batch = writeBatch(db);
    for (const op of ops.slice(i, i + CHUNK)) {
      if (op.type === "delete") batch.delete(op.ref);
      else batch.set(op.ref, op.data, { merge: op.merge !== false });
    }
    await batch.commit();
  }
}

async function clearCollectionDocs(colName) {
  const snap = await getDocs(collection(db, colName));
  const ops = snap.docs.map(d => ({ type: "delete", ref: d.ref }));
  if (ops.length) await commitBatchedWrites(ops);
  return ops.length;
}

export async function renderMigrationAndAuditSection(container, ctx) {
  const { state, showToast, onMigrationComplete } = ctx;
  const isAdmin = state.user.role === "admin";
  const isApprover = ["admin", "approver"].includes(state.user.role);
  if (!isApprover) return;

  let merged = null;
  let auditLogs = [];
  try {
    const snap = await getDocs(query(collection(db, "audit_logs"), orderBy("timestamp", "desc"), limit(100)));
    auditLogs = snap.docs.map(d => ({ id: d.id, ...d.data() }));
  } catch (err) {
    console.warn("Audit log load note:", err.message);
  }

  const fmtTs = (ts) => {
    if (!ts?.seconds) return "-";
    return new Date(ts.seconds * 1000).toLocaleString("en-GB", {
      timeZone: "Asia/Hong_Kong", hour12: false
    });
  };

  container.innerHTML = `
    ${isAdmin ? `
    <!-- Multi-Workbook Excel Cutover & Replace Tool -->
    <div class="app-card p-6 mb-6">
      <div class="flex flex-wrap items-center justify-between gap-2 mb-2">
        <div>
          <h3 class="font-bold text-slate-900 text-sm">Excel Roster &amp; OT Import / Full Replace</h3>
          <p class="text-xs text-slate-500 mt-0.5">Supports selecting <b>one or multiple</b> workbooks together (TWS Roster <code>.xlsx</code> + Operator Roster <code>.xlsm</code>).</p>
        </div>
        <span class="px-2.5 py-0.5 rounded-full bg-indigo-50 text-indigo-700 text-[11px] font-semibold">100% Client-Side · Dual Format</span>
      </div>

      <div class="mt-4 p-4 rounded-2xl border border-dashed border-indigo-300 bg-indigo-50/40">
        <input id="excel-file-input" type="file" accept=".xlsx,.xlsm,.xls" multiple
          class="block w-full text-xs text-slate-700 file:mr-4 file:py-2 file:px-4 file:rounded-xl file:border-0 file:text-xs file:font-bold file:bg-indigo-600 file:text-white hover:file:bg-indigo-700 cursor-pointer" />
        <p class="text-[11px] text-slate-500 mt-2">
          Tip: Hold <b>Ctrl / Cmd</b> to select both <b>TWS Roster (.xlsx)</b> and <b>Operator Roster (.xlsm)</b> at once. Missing staff can be auto-created without an email address and linked later in Team Directory.
        </p>
      </div>

      <div id="migration-preview" class="hidden space-y-4 mt-5"></div>
    </div>` : ""}

    <!-- Audit Log Viewer -->
    <div class="app-card p-6">
      <div class="flex flex-wrap items-center justify-between gap-3 mb-4">
        <div>
          <h3 class="font-bold text-slate-900 text-sm">System Audit Log</h3>
          <p class="text-xs text-slate-500">Latest ${auditLogs.length} immutable actions recorded in Firestore</p>
        </div>
        <div class="flex flex-wrap items-center gap-2">
          <select id="audit-action-filter" class="border border-slate-200 rounded-xl px-2.5 py-1.5 text-xs bg-white">
            <option value="ALL">All Actions</option>
            <option value="ROSTER">Roster / Calendar</option>
            <option value="OT_">OT &amp; Claims</option>
            <option value="LEGACY">Excel Import</option>
          </select>
          <input id="audit-search" type="text" placeholder="Filter by staff, action, or date..." class="border border-slate-200 rounded-xl px-3 py-1.5 text-xs w-56 sm:w-64 focus:outline-none focus:border-indigo-500" />
        </div>
      </div>
      <div class="overflow-x-auto max-h-[420px] overflow-y-auto border border-slate-100 rounded-xl">
        <table class="w-full text-xs text-left min-w-[650px]">
          <thead class="bg-slate-50 text-slate-500 border-b border-slate-200 sticky top-0">
            <tr>
              <th class="px-3.5 py-2.5 font-bold">Time (HKT)</th>
              <th class="px-3.5 py-2.5 font-bold">Actor</th>
              <th class="px-3.5 py-2.5 font-bold">Action</th>
              <th class="px-3.5 py-2.5 font-bold">Details</th>
            </tr>
          </thead>
          <tbody id="audit-tbody" class="divide-y divide-slate-100"></tbody>
        </table>
      </div>
    </div>
  `;

  // Audit Log Filter
  function renderAuditRows() {
    const q = (document.getElementById("audit-search")?.value || "").trim().toLowerCase();
    const act = document.getElementById("audit-action-filter")?.value || "ALL";
    const list = auditLogs.filter(a => {
      if (act !== "ALL") {
        const ac = String(a.action || "");
        if (act === "ROSTER" && !ac.includes("ROSTER") && !ac.includes("CALENDAR")) return false;
        if (act === "OT_" && !ac.startsWith("OT_")) return false;
        if (act === "LEGACY" && !ac.includes("EXCEL") && !ac.includes("LEGACY")) return false;
      }
      if (q && !`${a.actorName} ${a.actorEmail} ${a.action} ${a.details}`.toLowerCase().includes(q)) return false;
      return true;
    });

    document.getElementById("audit-tbody").innerHTML = list.length === 0
      ? `<tr><td colspan="4" class="px-4 py-8 text-center text-slate-400">No audit log entries match your filter.</td></tr>`
      : list.map(a => `
        <tr class="hover:bg-slate-50/80 transition-colors">
          <td class="px-3.5 py-2.5 font-mono text-[11px] text-slate-500 whitespace-nowrap">${fmtTs(a.timestamp)}</td>
          <td class="px-3.5 py-2.5 font-semibold text-slate-800 whitespace-nowrap">${esc(a.actorName || a.actorEmail || "-")}</td>
          <td class="px-3.5 py-2.5 whitespace-nowrap"><span class="px-2 py-0.5 rounded-md bg-slate-100 font-mono text-[10px] font-semibold text-slate-700">${esc(a.action)}</span></td>
          <td class="px-3.5 py-2.5 text-slate-600">${esc(a.details || "")}</td>
        </tr>
      `).join("");
  }
  renderAuditRows();
  document.getElementById("audit-search").addEventListener("input", renderAuditRows);
  document.getElementById("audit-action-filter").addEventListener("change", renderAuditRows);

  // Wire Multi-File Excel Preview & Import
  const fileInput = document.getElementById("excel-file-input");
  const previewEl = document.getElementById("migration-preview");

  fileInput?.addEventListener("change", async (e) => {
    const files = [...(e.target.files || [])];
    if (!files.length) return;
    if (!window.XLSX) return showToast("SheetJS not loaded. Check index.html.", "error");

    try {
      const parsedList = [];
      for (const file of files) {
        const buf = await file.arrayBuffer();
        const wb = window.XLSX.read(buf, { type: "array", cellDates: false });
        const tws = parseTwsWorkbook(wb);
        const op = parseOperatorRosterWorkbook(wb);
        if (tws) parsedList.push({ ...tws, fileName: file.name });
        if (op) parsedList.push({ ...op, fileName: file.name });
        if (!tws && !op) throw new Error(`Unrecognized workbook layout in "${file.name}".`);
      }

      merged = mergeParsedWorkbooks(parsedList);

      const matchEmail = (excelName) => {
        const hit = state.employees.find(emp => (emp.name || "").trim().toLowerCase() === excelName.trim().toLowerCase());
        return hit ? hit.email : "__AUTO_CREATE__";
      };

      previewEl.classList.remove("hidden");
      previewEl.innerHTML = `
        <div class="p-4 rounded-xl bg-emerald-50 border border-emerald-200 text-xs text-emerald-900 space-y-1">
          <div class="font-bold">Parsed ${files.length} workbook(s) · Range: <span class="font-mono">${esc(merged.dateRange)}</span></div>
          <div>
            <b>${merged.rosterRows.length}</b> roster days ·
            <b>${merged.earnEntries.length}</b> OT earn records ·
            <b>${merged.claimEntries.length}</b> OT claim records
            ${merged.operatorWeeklyOt.length ? ` · <b>${merged.operatorWeeklyOt.length}</b> operator >54h/wk OT detected` : ""}
            ${merged.availabilityEntries.length ? ` · <b>${merged.availabilityEntries.length}</b> leave notices` : ""}
          </div>
          <div class="text-[11px] opacity-80">Sources: ${merged.sourceLabels.map(esc).join(" + ")}</div>
        </div>

        <!-- Staff Mapping Table -->
        <div class="overflow-x-auto border border-slate-200 rounded-xl">
          <table class="w-full text-xs text-left">
            <thead class="bg-slate-50 text-slate-600 border-b">
              <tr>
                <th class="px-3 py-2.5 font-bold">Excel Staff</th>
                <th class="px-3 py-2.5 font-bold">Team</th>
                <th class="px-3 py-2.5 text-right font-bold">Earned</th>
                <th class="px-3 py-2.5 text-right font-bold">Claimed</th>
                <th class="px-3 py-2.5 text-right font-bold">Balance</th>
                <th class="px-3 py-2.5 font-bold">Target Profile in Firestore</th>
              </tr>
            </thead>
            <tbody class="divide-y divide-slate-100">
              ${merged.staffList.map(st => {
                const matched = matchEmail(st.name);
                return `
                  <tr>
                    <td class="px-3 py-2 font-bold text-slate-800">${esc(st.name)}</td>
                    <td class="px-3 py-2 text-slate-500">${esc(st.defaultTeam)}</td>
                    <td class="px-3 py-2 text-right font-mono text-emerald-700">+${st.earned}h</td>
                    <td class="px-3 py-2 text-right font-mono text-rose-600">-${st.claimed}h</td>
                    <td class="px-3 py-2 text-right font-mono font-bold">${st.balance}h</td>
                    <td class="px-3 py-2">
                      <select data-map-staff="${esc(st.name)}" data-default-team="${esc(st.defaultTeam)}" class="w-full border border-slate-200 rounded-lg px-2 py-1.5 text-xs bg-white">
                        <option value="__AUTO_CREATE__" ${matched === "__AUTO_CREATE__" ? "selected" : ""}>+ Auto-create profile without email (link later)</option>
                        <option value="">-- Skip this person --</option>
                        ${state.employees.map(emp => `
                          <option value="${esc(emp.email)}" ${matched === emp.email ? "selected" : ""}>
                            ${esc(emp.name)} (${emp.emailPending || String(emp.email).endsWith("@unassigned.local") ? "No email yet" : esc(emp.email)})
                          </option>`).join("")}
                      </select>
                    </td>
                  </tr>`;
              }).join("")}
            </tbody>
          </table>
        </div>

        <!-- Import Options -->
        <div class="p-4 rounded-xl bg-slate-50 border border-slate-200 space-y-2.5 text-xs">
          <label class="flex items-start gap-2.5 cursor-pointer">
            <input id="opt-clear-replace" type="checkbox" checked class="mt-0.5 rounded text-rose-600" />
            <span><b class="text-rose-700">Clear ALL existing Roster, OT Records &amp; Availability before importing (Full Replace)</b> — removes all old test/legacy schedule &amp; OT entries and resets mapped users' Opening Balance to 0h so live balances match Excel exactly. (Your Admin account is never deleted.)</span>
          </label>
          ${merged.operatorWeeklyOt.length ? `
          <label class="flex items-start gap-2.5 cursor-pointer">
            <input id="opt-include-op-ot" type="checkbox" checked class="mt-0.5 rounded text-indigo-600" />
            <span><b>Include Operator Weekly OT (&gt;54h/wk):</b> Import ${merged.operatorWeeklyOt.length} operator overtime entries (${merged.operatorWeeklyOt.map(o => `${esc(o.staffName)} +${o.hours}h on ${o.date}`).join(", ")}).</span>
          </label>` : ""}
        </div>

        <div class="flex flex-wrap items-center gap-3 pt-1">
          <button id="btn-import-full" class="inline-flex items-center gap-1.5 px-4 py-2.5 bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-bold rounded-xl shadow-sm transition-colors">
            ${icon("upload", "w-3.5 h-3.5")}<span>Import Roster, OT &amp; Auto-Create Staff</span>
          </button>
          ${merged.hasOperatorShifts ? `
            <button id="btn-import-op-only" class="inline-flex items-center gap-1.5 px-4 py-2.5 bg-sky-600 hover:bg-sky-700 text-white text-xs font-bold rounded-xl shadow-sm transition-colors">
              ${icon("clock", "w-3.5 h-3.5")}<span>Import Operator Shifts Only (Keep Engineer OT)</span>
            </button>` : ""}
          <button id="btn-import-opening" class="px-4 py-2.5 bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold rounded-xl shadow-sm transition-colors">
            Apply Closing Balances as Opening Balance Only
          </button>
        </div>
      `;

      function getStaffMapping() {
        const map = {};
        const autoCreates = [];
        previewEl.querySelectorAll("[data-map-staff]").forEach(sel => {
          const excelName = sel.dataset.mapStaff;
          const team = sel.dataset.defaultTeam || "Engineer";
          if (sel.value === "__AUTO_CREATE__") {
            const placeholder = makePendingEmail(excelName);
            map[excelName] = placeholder;
            autoCreates.push({ name: excelName, email: placeholder, team });
          } else if (sel.value) {
            map[excelName] = sel.value;
          }
        });
        return { map, autoCreates };
      }

      // Option 0: Non-destructive Operator Shifts Only Import (populates D1/D2/S3/S4/PH/OFF without clearing Engineer OT!)
      document.getElementById("btn-import-op-only")?.addEventListener("click", async () => {
        const opRows = merged.rosterRows.filter(r => r.operatorShifts && Object.keys(r.operatorShifts).length > 0);
        const { autoCreates } = getStaffMapping();
        const opCreates = autoCreates.filter(u => u.team === "Operator" || /^OP\d+$/i.test(u.name));
        const ok = await confirmModal({
          title: `Import ${opRows.length} Operator Shift Days Only?`,
          message: `This merges exact D1/D2/S3/S4/PH/OFF shift codes onto ${opRows.length} roster dates (and ensures OP1/OP2/OP3 profiles exist) WITHOUT modifying or clearing any existing Engineer OT records.`,
          confirmText: "Import Operator Shifts",
          tone: "emerald"
        });
        if (!ok) return;

        const btn = document.getElementById("btn-import-op-only");
        btn.disabled = true;
        btn.textContent = "Importing...";
        try {
          const ops = [];
          for (const u of opCreates) {
            ops.push({
              ref: doc(db, "users", u.email),
              data: {
                name: u.name, email: u.email, emailPending: true,
                team: "Operator", role: "staff", openingBalanceHrs: 0, active: true,
                updatedAt: serverTimestamp()
              }
            });
          }
          for (const r of opRows) {
            const patch = {
              date: r.date,
              month: r.month,
              operatorShifts: r.operatorShifts,
              updatedBy: state.user.email,
              updatedAt: serverTimestamp()
            };
            if (r.uatPrimary) patch.uatPrimary = r.uatPrimary;
            if (r.prdPrimary) patch.prdPrimary = r.prdPrimary;
            ops.push({ ref: doc(db, "roster", r.date), data: patch, merge: true });
          }
          await commitBatchedWrites(ops);
          await addDoc(collection(db, "audit_logs"), {
            actorEmail: state.user.email,
            actorName: state.user.name,
            action: "OPERATOR_EXCEL_IMPORT",
            targetCollection: "roster",
            details: `Imported exact D1/D2/S3/S4/PH/OFF shift codes for ${opRows.length} day(s) (kept Engineer OT intact)`,
            timestamp: serverTimestamp()
          });
          showToast(`Imported Operator Shifts for ${opRows.length} day(s)!`, "success");
          await onMigrationComplete();
        } catch (err) {
          showToast(`Import failed: ${err.message}`, "error");
          btn.disabled = false;
          btn.textContent = "Import Operator Shifts Only (Keep Engineer OT)";
        }
      });

      // Option A: Full History Import (with optional Clear & Replace + Auto-Create Email-less Users)
      document.getElementById("btn-import-full").addEventListener("click", async () => {
        const { map: mapping, autoCreates } = getStaffMapping();
        if (Object.keys(mapping).length === 0) {
          return showToast("Map or auto-create at least one staff member first.", "error");
        }
        const clearAll = document.getElementById("opt-clear-replace")?.checked === true;
        const includeOpOt = document.getElementById("opt-include-op-ot")?.checked === true;

        const ok = await confirmModal({
          title: clearAll ? "Clear Existing Data & Replace from Excel?" : "Import Roster & OT History?",
          message: clearAll
            ? `This will DELETE all existing Roster, OT Records, and Availability notices in Firestore, auto-create ${autoCreates.length} email-less staff profile(s), and import ${merged.rosterRows.length} roster days + ${merged.earnEntries.length + (includeOpOt ? merged.operatorWeeklyOt.length : 0)} OT earns + ${merged.claimEntries.length} OT claims.`
            : `Merge ${merged.rosterRows.length} roster days and OT records for ${Object.keys(mapping).length} staff member(s) (creating ${autoCreates.length} new email-less profile(s))?`,
          confirmText: clearAll ? "Clear & Replace All" : "Import Now",
          tone: clearAll ? "danger" : "emerald"
        });
        if (!ok) return;

        const btn = document.getElementById("btn-import-full");
        btn.disabled = true;
        btn.textContent = clearAll ? "Clearing old data..." : "Importing...";

        try {
          let clearedSummary = "";
          if (clearAll) {
            const [cRos, cOt, cAv] = await Promise.all([
              clearCollectionDocs("roster"),
              clearCollectionDocs("ot_records"),
              clearCollectionDocs("availability")
            ]);
            clearedSummary = `Cleared ${cRos} roster, ${cOt} OT, ${cAv} avail; `;
          }

          btn.textContent = "Writing new data...";
          const ops = [];

          // 1. Auto-create missing email-less users & reset openingBalanceHrs=0 on Full Replace
          for (const u of autoCreates) {
            ops.push({
              ref: doc(db, "users", u.email),
              data: {
                name: u.name,
                email: u.email,
                emailPending: true,
                team: u.team,
                role: "staff",
                openingBalanceHrs: 0,
                active: true,
                updatedAt: serverTimestamp()
              }
            });
          }
          if (clearAll) {
            const autoSet = new Set(autoCreates.map(u => u.email));
            for (const email of Object.values(mapping)) {
              if (!autoSet.has(email)) {
                ops.push({
                  ref: doc(db, "users", email),
                  data: { openingBalanceHrs: 0, updatedAt: serverTimestamp() }
                });
              }
            }
          }

          // 2. Roster rows
          for (const r of merged.rosterRows) {
            ops.push({
              ref: doc(db, "roster", r.date),
              data: { ...r, updatedBy: state.user.email, updatedAt: serverTimestamp() },
              merge: !clearAll
            });
          }

          // 3. Earned OT rows
          const allEarns = includeOpOt ? [...merged.earnEntries, ...merged.operatorWeeklyOt] : merged.earnEntries;
          let earnCount = 0;
          for (const e of allEarns) {
            const email = mapping[e.staffName];
            if (!email) continue;
            const emp = state.employees.find(u => u.email === email);
            const safeKey = email.replace(/[^a-z0-9]/gi, "_");
            ops.push({
              ref: doc(db, "ot_records", `legacy_earn_${e.date}_${safeKey}`),
              data: {
                userEmail: email,
                userName: emp?.name || e.staffName,
                date: e.date,
                month: e.month,
                type: "EARN",
                category: e.category,
                ticketRef: e.ticketRef || "",
                startTime: "",
                endTime: "",
                hours: e.hours,
                reason: e.reason,
                status: "APPROVED",
                submittedBy: state.user.email,
                approvedBy: state.user.email,
                approvedByName: `${state.user.name} (Import)`,
                approvedAt: serverTimestamp(),
                rejectReason: "",
                createdAt: serverTimestamp()
              }
            });
            earnCount++;
          }

          // 4. Claimed OT rows
          let claimCount = 0;
          for (const c of merged.claimEntries) {
            const email = mapping[c.staffName];
            if (!email) continue;
            const emp = state.employees.find(u => u.email === email);
            const safeKey = email.replace(/[^a-z0-9]/gi, "_");
            ops.push({
              ref: doc(db, "ot_records", `legacy_claim_${c.date}_${safeKey}`),
              data: {
                userEmail: email,
                userName: emp?.name || c.staffName,
                date: c.date,
                month: c.month,
                type: "CLAIM",
                category: "OT Consumption",
                dayType: c.dayType,
                ticketRef: "",
                startTime: "",
                endTime: "",
                hours: c.hours,
                reason: c.reason,
                status: "APPROVED",
                submittedBy: state.user.email,
                approvedBy: state.user.email,
                approvedByName: `${state.user.name} (Import)`,
                approvedAt: serverTimestamp(),
                rejectReason: "",
                createdAt: serverTimestamp()
              }
            });
            claimCount++;
          }

          // 5. Availability / Leave rows from Operator Roster (AL/SL)
          for (const av of merged.availabilityEntries) {
            const email = mapping[av.staffName];
            if (!email) continue;
            const safeKey = email.replace(/[^a-z0-9]/gi, "_");
            ops.push({
              ref: doc(db, "availability", `legacy_avail_${av.startDate}_${safeKey}`),
              data: {
                userEmail: email,
                userName: av.staffName,
                startDate: av.startDate,
                endDate: av.endDate,
                type: av.type,
                note: av.note || "",
                createdBy: state.user.email,
                createdAt: serverTimestamp()
              }
            });
          }

          await commitBatchedWrites(ops);
          await addDoc(collection(db, "audit_logs"), {
            actorEmail: state.user.email,
            actorName: state.user.name,
            action: clearAll ? "LEGACY_EXCEL_FULL_REPLACE" : "LEGACY_EXCEL_IMPORT",
            targetCollection: "roster+ot_records+users",
            details: `${clearedSummary}Imported ${merged.rosterRows.length} roster days, ${earnCount} earns, ${claimCount} claims, created ${autoCreates.length} staff profiles (${files.map(f => f.name).join(", ")})`,
            timestamp: serverTimestamp()
          });

          showToast(`Import complete: ${merged.rosterRows.length} roster days, ${earnCount} earns, ${claimCount} claims, ${autoCreates.length} new staff!`, "success");
          await onMigrationComplete();
        } catch (err) {
          showToast(`Import failed: ${err.message}`, "error");
          btn.disabled = false;
          btn.textContent = "Import Roster, OT & Auto-Create Staff";
        }
      });

      // Option B: Closing Balances Only
      document.getElementById("btn-import-opening").addEventListener("click", async () => {
        const { map: mapping, autoCreates } = getStaffMapping();
        if (Object.keys(mapping).length === 0) {
          return showToast("Map or auto-create at least one staff member first.", "error");
        }
        const ok = await confirmModal({
          title: "Apply Closing Balances as Opening Balance?",
          message: `Set Opening OT Balance (hours) for ${Object.keys(mapping).length} staff member(s) from Excel Closing Balances?`,
          confirmText: "Apply Balances",
          tone: "emerald"
        });
        if (!ok) return;

        try {
          const ops = [];
          const autoByEmail = new Map(autoCreates.map(u => [u.email, u]));
          for (const st of merged.staffList) {
            const email = mapping[st.name];
            if (!email) continue;
            const auto = autoByEmail.get(email);
            ops.push({
              ref: doc(db, "users", email),
              data: auto
                ? { name: auto.name, email, emailPending: true, team: auto.team, role: "staff", active: true, openingBalanceHrs: st.balance, updatedAt: serverTimestamp() }
                : { openingBalanceHrs: st.balance, updatedAt: serverTimestamp() }
            });
          }
          await commitBatchedWrites(ops);
          await addDoc(collection(db, "audit_logs"), {
            actorEmail: state.user.email,
            actorName: state.user.name,
            action: "LEGACY_OPENING_BALANCES",
            targetCollection: "users",
            details: `Applied Excel closing balances as opening balances for ${ops.length} staff`,
            timestamp: serverTimestamp()
          });
          showToast(`Updated Opening Balances for ${ops.length} staff!`, "success");
          await onMigrationComplete();
        } catch (err) {
          showToast(`Update failed: ${err.message}`, "error");
        }
      });
    } catch (err) {
      showToast(`Could not parse Excel: ${err.message}`, "error");
    }
  });
}
