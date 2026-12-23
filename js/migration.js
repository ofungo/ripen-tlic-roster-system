import {
  collection, doc, getDocs, addDoc, query, orderBy, limit,
  writeBatch, serverTimestamp
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";
import { db } from "./firebase-config.js";
import { esc } from "./roster.js";

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function excelDateToYMD(val) {
  if (val === null || val === undefined || val === "") return null;
  if (typeof val === "number" && val > 35000 && val < 70000 && window.XLSX?.SSF) {
    const d = window.XLSX.SSF.parse_date_code(val);
    if (d && d.y && d.m && d.d) {
      return `${d.y}-${String(d.m).padStart(2, "0")}-${String(d.d).padStart(2, "0")}`;
    }
  }
  if (typeof val === "string") {
    const m = val.trim().match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
    if (m) return `${m[1]}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")}`;
  }
  return null;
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

function parseLegacyWorkbook(arrayBuffer) {
  const wb = window.XLSX.read(arrayBuffer, { type: "array", cellDates: false });
  const sheetName = wb.SheetNames.includes("Unix_TWS Roster") ? "Unix_TWS Roster" : wb.SheetNames[0];
  const ws = wb.Sheets[sheetName];
  const rows = window.XLSX.utils.sheet_to_json(ws, { header: 1, raw: true, defval: null });

  // Locate header row (contains "Date" and "Primary")
  const headerIdx = rows.findIndex(r =>
    r && String(r[0] || "").trim().toLowerCase() === "date" &&
    String(r[2] || "").trim().toLowerCase() === "primary"
  );
  if (headerIdx < 0) throw new Error("Could not locate 'Date / Primary' header row in sheet.");

  const headerRow = rows[headerIdx];
  const staffCols = [];
  for (let c = 12; c < headerRow.length; c++) {
    const label = String(headerRow[c] || "").replace(/\s+/g, " ").trim();
    if (!label) continue;
    const cleanName = label.replace(/\bOT\b/i, "").trim();
    if (cleanName) staffCols.push({ colIdx: c, name: cleanName });
  }

  // Locate Total / Claimed / Date Claimed summary rows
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
  for (const sc of staffCols) {
    staffStats.set(sc.name, { name: sc.name, earned: 0, claimed: 0, balance: 0, claimDates: [] });
  }

  // Parse daily roster + OT earned rows (including Row 4!)
  const stopRow = claimedRowIdx > 0 ? claimedRowIdx - 1 : rows.length;
  for (let r = headerIdx + 1; r < stopRow; r++) {
    const row = rows[r];
    if (!row) continue;
    const dateStr = excelDateToYMD(row[0]);
    if (!dateStr) continue;

    const cleanVal = (v) => {
      const s = String(v ?? "").trim();
      return s === "-" ? "" : s;
    };

    const uatRem = cleanVal(row[4]);
    const prdRem = cleanVal(row[10]);
    const mergedRemarks = [uatRem, prdRem]
      .filter(Boolean)
      .filter((v, i, arr) => arr.indexOf(v) === i)
      .join(" | ");

    rosterRows.push({
      date: dateStr,
      month: dateStr.slice(0, 7),
      uatPrimary: cleanVal(row[2]),
      uatBackup: cleanVal(row[3]),
      prdPrimary: cleanVal(row[8]),
      prdBackup: cleanVal(row[9]),
      officeDuty: cleanVal(row[11]),
      remarks: mergedRemarks
    });

    const dow = new Date(`${dateStr}T00:00:00`).getDay();
    for (const sc of staffCols) {
      const hrs = Number(row[sc.colIdx]);
      if (!isNaN(hrs) && hrs > 0) {
        const rounded = round2(hrs);
        staffStats.get(sc.name).earned = round2(staffStats.get(sc.name).earned + rounded);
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

  // Parse Claimed totals & Date Claimed rows
  const claimEntries = [];
  if (claimedRowIdx > 0) {
    for (const sc of staffCols) {
      const claimedHrs = round2(Number(rows[claimedRowIdx]?.[sc.colIdx]) || 0);
      const dates = [];
      if (dateClaimedHeaderIdx > 0) {
        for (let r = dateClaimedHeaderIdx + 1; r < rows.length; r++) {
          const dStr = excelDateToYMD(rows[r]?.[sc.colIdx]);
          if (dStr) dates.push(dStr);
        }
      }
      const st = staffStats.get(sc.name);
      st.claimed = claimedHrs;
      st.claimDates = dates;
      st.balance = round2(st.earned - claimedHrs);

      if (claimedHrs <= 0) continue;

      if (dates.length > 0 && round2(dates.length * 9) === claimedHrs) {
        for (const d of dates) {
          claimEntries.push({
            staffName: sc.name, date: d, month: d.slice(0, 7),
            hours: 9, dayType: "FULL", reason: "Legacy OT Claim (Full Day)"
          });
        }
      } else if (dates.length === 1) {
        const dt = claimedHrs === 4 ? "HALF_AM" : claimedHrs === 9 ? "FULL" : "CUSTOM";
        claimEntries.push({
          staffName: sc.name, date: dates[0], month: dates[0].slice(0, 7),
          hours: claimedHrs, dayType: dt, reason: `Legacy OT Claim (${claimedHrs}h)`
        });
      } else if (dates.length > 1) {
        // E.g. Alex: 9h claimed with 2 dates listed — keep total strictly at Excel Claimed (9h)
        claimEntries.push({
          staffName: sc.name, date: dates[0], month: dates[0].slice(0, 7),
          hours: claimedHrs, dayType: claimedHrs === 9 ? "FULL" : "CUSTOM",
          reason: `Legacy OT Claim (${claimedHrs}h; Excel also listed ${dates.slice(1).join(", ")})`
        });
      } else {
        const fallbackDate = rosterRows[rosterRows.length - 1]?.date || "2026-12-31";
        claimEntries.push({
          staffName: sc.name, date: fallbackDate, month: fallbackDate.slice(0, 7),
          hours: claimedHrs, dayType: "CUSTOM", reason: "Legacy OT Claim (No date listed in Excel)"
        });
      }
    }
  }

  return {
    sheetName,
    dateRange: rosterRows.length ? `${rosterRows[0].date} → ${rosterRows[rosterRows.length - 1].date}` : "-",
    rosterRows,
    earnEntries,
    claimEntries,
    staffList: [...staffStats.values()]
  };
}

async function commitBatchedWrites(ops) {
  const CHUNK = 400; // Firestore max is 500 per batch
  for (let i = 0; i < ops.length; i += CHUNK) {
    const batch = writeBatch(db);
    for (const op of ops.slice(i, i + CHUNK)) {
      batch.set(op.ref, op.data, { merge: true });
    }
    await batch.commit();
  }
}

export async function renderMigrationAndAuditSection(container, ctx) {
  const { state, showToast, onMigrationComplete } = ctx;
  const isAdmin = state.user.role === "admin";
  const isApprover = ["admin", "approver"].includes(state.user.role);
  if (!isApprover) return;

  let parsed = null;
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
    <!-- Legacy Excel Migration Tool -->
    <div class="app-card p-6 mb-6">
      <div class="flex flex-wrap items-center justify-between gap-2 mb-2">
        <h3 class="font-bold text-slate-900 text-sm">Legacy Excel Migration (Cutover Utility)</h3>
        <span class="px-2.5 py-0.5 rounded-full bg-indigo-50 text-indigo-700 text-[11px] font-semibold">100% Client-Side · Idempotent</span>
      </div>
      <p class="text-xs text-slate-500 mb-4">
        Select your existing <b>TWS Roster .xlsx</b> file to preview and migrate directly into Firestore.
        Safe to re-run: deterministic IDs prevent duplicate OT records.
      </p>

      <input id="excel-file-input" type="file" accept=".xlsx,.xls"
        class="block w-full text-xs text-slate-600 file:mr-4 file:py-2 file:px-4 file:rounded-xl file:border-0 file:text-xs file:font-semibold file:bg-indigo-50 file:text-indigo-700 hover:file:bg-indigo-100 mb-4 cursor-pointer" />

      <div id="migration-preview" class="hidden space-y-4"></div>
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
            <option value="LEGACY">Excel Migration</option>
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

  // Render Audit Log table with search + action filter
  function renderAuditRows() {
    const q = (document.getElementById("audit-search")?.value || "").trim().toLowerCase();
    const act = document.getElementById("audit-action-filter")?.value || "ALL";
    const list = auditLogs.filter(a => {
      if (act !== "ALL") {
        const ac = String(a.action || "");
        if (act === "ROSTER" && !ac.includes("ROSTER") && !ac.includes("CALENDAR")) return false;
        if (act === "OT_" && !ac.startsWith("OT_")) return false;
        if (act === "LEGACY" && !ac.startsWith("LEGACY")) return false;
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

  // Wire Legacy Excel File Upload & Preview
  const fileInput = document.getElementById("excel-file-input");
  const previewEl = document.getElementById("migration-preview");

  fileInput?.addEventListener("change", async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (!window.XLSX) return showToast("SheetJS not loaded. Check index.html.", "error");

    try {
      const buf = await file.arrayBuffer();
      parsed = parseLegacyWorkbook(buf);

      // Auto-match Excel column names to existing Firestore users
      const matchEmail = (excelName) => {
        const hit = state.employees.find(emp => emp.name.toLowerCase() === excelName.toLowerCase());
        return hit ? hit.email : "";
      };

      previewEl.classList.remove("hidden");
      previewEl.innerHTML = `
        <div class="p-3 rounded-lg bg-emerald-50 border border-emerald-200 text-xs text-emerald-900">
          Parsed sheet <b>${esc(parsed.sheetName)}</b> (${esc(parsed.dateRange)}):
          <b>${parsed.rosterRows.length}</b> roster days ·
          <b>${parsed.earnEntries.length}</b> OT earn records ·
          <b>${parsed.claimEntries.length}</b> OT claim records.
        </div>

        <div class="overflow-x-auto border border-slate-200 rounded-lg">
          <table class="w-full text-xs text-left">
            <thead class="bg-slate-50 text-slate-600 border-b">
              <tr>
                <th class="px-3 py-2">Excel Staff</th>
                <th class="px-3 py-2 text-right">Earned</th>
                <th class="px-3 py-2 text-right">Claimed</th>
                <th class="px-3 py-2 text-right">Closing Bal</th>
                <th class="px-3 py-2">Map to Firestore Employee Account</th>
              </tr>
            </thead>
            <tbody class="divide-y divide-slate-100">
              ${parsed.staffList.map(st => {
                const matched = matchEmail(st.name);
                return `
                  <tr>
                    <td class="px-3 py-2 font-bold text-slate-800">${esc(st.name)}</td>
                    <td class="px-3 py-2 text-right font-mono text-emerald-700">+${st.earned}h</td>
                    <td class="px-3 py-2 text-right font-mono text-rose-700">-${st.claimed}h</td>
                    <td class="px-3 py-2 text-right font-mono font-bold">${st.balance}h</td>
                    <td class="px-3 py-2">
                      <select data-map-staff="${esc(st.name)}" class="w-full border rounded px-2 py-1 text-xs">
                        <option value="">-- Skip (Not registered in Employees yet) --</option>
                        ${state.employees.map(emp => `
                          <option value="${esc(emp.email)}" ${matched === emp.email ? "selected" : ""}>
                            ${esc(emp.name)} (${esc(emp.email)})
                          </option>`).join("")}
                      </select>
                    </td>
                  </tr>`;
              }).join("")}
            </tbody>
          </table>
        </div>

        <div class="flex flex-wrap items-center gap-3 pt-1">
          <button id="btn-import-full" class="px-4 py-2 bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-semibold rounded-lg">
            Option A: Import Full History (Roster + OT Records)
          </button>
          <button id="btn-import-opening" class="px-4 py-2 bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold rounded-lg">
            Option B: Apply Closing Balances as Opening Balance Only
          </button>
          <span class="text-[11px] text-slate-500">Tip: Register all 7 staff in <b>Employees</b> first so every column maps cleanly.</span>
        </div>
      `;

      function getStaffMapping() {
        const map = {};
        previewEl.querySelectorAll("[data-map-staff]").forEach(sel => {
          if (sel.value) map[sel.dataset.mapStaff] = sel.value;
        });
        return map;
      }

      // Option A: Full History Import
      document.getElementById("btn-import-full").addEventListener("click", async () => {
        const mapping = getStaffMapping();
        if (Object.keys(mapping).length === 0) {
          return showToast("Map at least one staff member to a registered Employee first.", "error");
        }
        if (!confirm(`Import ${parsed.rosterRows.length} roster days + OT records for ${Object.keys(mapping).length} mapped staff?`)) return;

        const btn = document.getElementById("btn-import-full");
        btn.disabled = true;
        btn.textContent = "Importing...";

        try {
          const ops = [];

          // 1. Roster rows
          for (const r of parsed.rosterRows) {
            ops.push({
              ref: doc(db, "roster", r.date),
              data: { ...r, updatedBy: state.user.email, updatedAt: serverTimestamp() }
            });
          }

          // 2. Earned OT rows (deterministic doc IDs -> idempotent!)
          let earnCount = 0;
          for (const e of parsed.earnEntries) {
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
                ticketRef: e.ticketRef,
                startTime: "",
                endTime: "",
                hours: e.hours,
                reason: e.reason,
                status: "APPROVED",
                submittedBy: state.user.email,
                approvedBy: state.user.email,
                approvedByName: `${state.user.name} (Migration)`,
                approvedAt: serverTimestamp(),
                rejectReason: "",
                createdAt: serverTimestamp()
              }
            });
            earnCount++;
          }

          // 3. Claimed OT rows
          let claimCount = 0;
          for (const c of parsed.claimEntries) {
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
                approvedByName: `${state.user.name} (Migration)`,
                approvedAt: serverTimestamp(),
                rejectReason: "",
                createdAt: serverTimestamp()
              }
            });
            claimCount++;
          }

          await commitBatchedWrites(ops);
          await addDoc(collection(db, "audit_logs"), {
            actorEmail: state.user.email,
            actorName: state.user.name,
            action: "LEGACY_EXCEL_IMPORT",
            targetCollection: "roster+ot_records",
            details: `Imported ${parsed.rosterRows.length} roster days, ${earnCount} OT earns, ${claimCount} OT claims from ${file.name}`,
            timestamp: serverTimestamp()
          });

          showToast(`Migration complete: ${parsed.rosterRows.length} roster days, ${earnCount} earns, ${claimCount} claims!`, "success");
          await onMigrationComplete();
        } catch (err) {
          showToast(`Import failed: ${err.message}`, "error");
          btn.disabled = false;
          btn.textContent = "Option A: Import Full History (Roster + OT Records)";
        }
      });

      // Option B: Closing Balances Only
      document.getElementById("btn-import-opening").addEventListener("click", async () => {
        const mapping = getStaffMapping();
        if (Object.keys(mapping).length === 0) {
          return showToast("Map at least one staff member first.", "error");
        }
        if (!confirm(`Set Opening Balance (hours) for ${Object.keys(mapping).length} staff members from Excel Closing Balances?`)) return;

        try {
          const ops = [];
          for (const st of parsed.staffList) {
            const email = mapping[st.name];
            if (!email) continue;
            ops.push({
              ref: doc(db, "users", email),
              data: { openingBalanceHrs: st.balance, updatedAt: serverTimestamp() }
            });
          }
          await commitBatchedWrites(ops);
          await addDoc(collection(db, "audit_logs"), {
            actorEmail: state.user.email,
            actorName: state.user.name,
            action: "LEGACY_OPENING_BALANCES",
            targetCollection: "users",
            details: `Applied Excel closing balances as opening balances for ${ops.length} staff from ${file.name}`,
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
