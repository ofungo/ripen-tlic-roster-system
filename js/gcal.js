// =========================================================================
// Google Calendar Sync (Shared Apps Script Bridge + Personal OAuth + .ics)
// =========================================================================

function addDays(dateStr, days) {
  const [y, m, d] = dateStr.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return dt.toISOString().slice(0, 10);
}

function toHktIso(dateStr, hhmm) {
  return `${dateStr}T${hhmm}:00+08:00`;
}

/**
 * Converts a single Roster day document into structured calendar events.
 * Blank slots emit { delete: true } so clearing a shift removes it on Google Calendar.
 */
export function buildRosterDayEvents(dateStr, row = {}, holidays = {}) {
  const events = [];
  const nextDate = addDays(dateStr, 1);
  const ph = holidays[dateStr];
  const phNote = ph ? `\nHK Public Holiday: ${ph.nameEn}` : "";

  // 1. UAT Batch (16:30 - 22:00 HKT)
  if (row.uatPrimary) {
    events.push({
      syncKey: `roster_uat_${dateStr}`,
      title: `[UAT] ${row.uatPrimary}${row.uatBackup ? ` (Bak: ${row.uatBackup})` : ""}`,
      description: `TWS UAT Batch (16:30–22:00)\nPrimary: ${row.uatPrimary}\nBackup: ${row.uatBackup || "-"}${row.remarks ? `\nRemarks: ${row.remarks}` : ""}${phNote}`,
      startDate: dateStr,
      allDay: false,
      startISO: toHktIso(dateStr, "16:30"),
      endISO: toHktIso(dateStr, "22:00"),
      involvedNames: [row.uatPrimary, row.uatBackup].filter(Boolean)
    });
  } else {
    events.push({ syncKey: `roster_uat_${dateStr}`, startDate: dateStr, delete: true });
  }

  // 2. PROD Batch (20:00 - 04:00 next day HKT)
  if (row.prdPrimary) {
    events.push({
      syncKey: `roster_prd_${dateStr}`,
      title: `[PROD] ${row.prdPrimary}${row.prdBackup ? ` (Bak: ${row.prdBackup})` : ""}`,
      description: `TWS PROD Batch (20:00–04:00)\nPrimary: ${row.prdPrimary}\nBackup: ${row.prdBackup || "-"}${row.remarks ? `\nRemarks: ${row.remarks}` : ""}${phNote}`,
      startDate: dateStr,
      allDay: false,
      startISO: toHktIso(dateStr, "20:00"),
      endISO: toHktIso(nextDate, "04:00"),
      involvedNames: [row.prdPrimary, row.prdBackup].filter(Boolean)
    });
  } else {
    events.push({ syncKey: `roster_prd_${dateStr}`, startDate: dateStr, delete: true });
  }

  // 3. Maintenance / CHG / Remarks (All-day)
  if (row.remarks && row.remarks.trim()) {
    events.push({
      syncKey: `roster_rem_${dateStr}`,
      title: `[Maint/Note] ${row.remarks.trim()}`,
      description: `Roster Remarks / Maintenance\n${row.remarks.trim()}${row.officeDuty ? `\nOffice Duty: ${row.officeDuty}` : ""}`,
      startDate: dateStr,
      endDateExclusive: nextDate,
      allDay: true,
      involvedNames: []
    });
  } else {
    events.push({ syncKey: `roster_rem_${dateStr}`, startDate: dateStr, delete: true });
  }

  return events;
}

/**
 * Converts an OT Claim record into an all-day calendar event (or deletion if not approved).
 */
export function buildOtClaimEvent(record, forceDelete = false) {
  if (!record || record.type !== "CLAIM") return null;
  const syncKey = `ot_claim_${record.id}`;
  if (forceDelete || record.status !== "APPROVED") {
    return { syncKey, startDate: record.date, delete: true };
  }
  const tagMap = { FULL: "Full Day", HALF_AM: "Half AM", HALF_PM: "Half PM", CUSTOM: "Custom" };
  const label = tagMap[record.dayType] || "Comp-Off";
  return {
    syncKey,
    title: `[OT Off] ${record.userName} (${record.hours}h · ${label})`,
    description: `Approved OT Consumption\nStaff: ${record.userName}\nHours: ${record.hours}h (${label})\nRemarks: ${record.reason || "-"}`,
    startDate: record.date,
    endDateExclusive: addDays(record.date, 1),
    allDay: true,
    involvedNames: [record.userName]
  };
}

/**
 * Converts a manual Leave / Unavailable notice into an all-day calendar event.
 */
export function buildAvailabilityEvent(avail, forceDelete = false) {
  if (!avail || avail.isOtClaim) return null;
  const syncKey = `avail_${avail.id}`;
  if (forceDelete) {
    return { syncKey, startDate: avail.startDate, delete: true };
  }
  return {
    syncKey,
    title: `[${avail.type}] ${avail.userName}`,
    description: `${avail.type}\nStaff: ${avail.userName}${avail.note ? `\nNote: ${avail.note}` : ""}`,
    startDate: avail.startDate,
    endDateExclusive: addDays(avail.endDate || avail.startDate, 1),
    allDay: true,
    involvedNames: [avail.userName]
  };
}

/**
 * Builds all syncable events for the currently loaded month.
 */
export function buildMonthEvents(state, options = {}) {
  const { onlyForUserName = null, includeDeletes = true } = options;
  const events = [];

  for (const [dateStr, row] of Object.entries(state.rosterMap || {})) {
    for (const ev of buildRosterDayEvents(dateStr, row, state.holidays || {})) {
      if (ev.delete) {
        if (includeDeletes && !onlyForUserName) events.push(ev);
        continue;
      }
      if (!onlyForUserName || (ev.involvedNames || []).includes(onlyForUserName)) {
        events.push(ev);
      }
    }
  }

  // Approved OT Claims in selected month
  for (const r of (state.otRecords || [])) {
    if (r.type === "CLAIM" && r.status === "APPROVED" && r.month === state.selectedMonth) {
      if (!onlyForUserName || r.userName === onlyForUserName) {
        const ev = buildOtClaimEvent(r);
        if (ev) events.push(ev);
      }
    }
  }

  // Manual Leave / Unavailable notices
  for (const a of (state.rawAvailabilityList || [])) {
    if (!onlyForUserName || a.userName === onlyForUserName) {
      const ev = buildAvailabilityEvent(a);
      if (ev) events.push(ev);
    }
  }

  return events;
}

// =========================================================================
// METHOD 1: Shared Team Calendar (Google Apps Script Webhook Bridge)
// =========================================================================
export async function testSharedWebhook(gcalConfig) {
  if (!gcalConfig?.webhookUrl || !gcalConfig?.webhookToken) {
    throw new Error("Please enter both Apps Script Webhook URL and Secret Token first.");
  }
  const res = await fetch(gcalConfig.webhookUrl, {
    method: "POST",
    headers: { "Content-Type": "text/plain;charset=utf-8" },
    body: JSON.stringify({ token: gcalConfig.webhookToken, action: "ping" })
  });
  const data = await res.json();
  if (!data.ok) throw new Error(data.error || "Webhook returned an error");
  return data;
}

export async function syncSharedCalendarEvents(events, gcalConfig) {
  if (!gcalConfig?.webhookUrl || !gcalConfig?.webhookToken) {
    throw new Error("Shared Calendar Webhook is not configured in Settings.");
  }
  const cleanEvents = events.filter(Boolean);
  if (cleanEvents.length === 0) return { ok: true, created: 0, updated: 0, deleted: 0 };

  const res = await fetch(gcalConfig.webhookUrl, {
    method: "POST",
    headers: { "Content-Type": "text/plain;charset=utf-8" },
    body: JSON.stringify({ token: gcalConfig.webhookToken, events: cleanEvents })
  });
  const data = await res.json();
  if (!data.ok) throw new Error(data.error || "Shared calendar sync failed");
  return data;
}

// =========================================================================
// METHOD 2: Personal Google Calendar Sync (OAuth 2.0 via Google Identity Services)
// =========================================================================
let cachedAccessToken = null;
let cachedTokenExpiresAt = 0;

function getPersonalCalendarToken(clientId) {
  return new Promise((resolve, reject) => {
    if (cachedAccessToken && Date.now() < cachedTokenExpiresAt - 60000) {
      return resolve(cachedAccessToken);
    }
    if (!window.google?.accounts?.oauth2) {
      return reject(new Error("Google Identity Services script not loaded. Refresh and try again."));
    }
    const tokenClient = window.google.accounts.oauth2.initTokenClient({
      client_id: clientId,
      scope: "https://www.googleapis.com/auth/calendar.events",
      callback: (resp) => {
        if (resp.error) {
          return reject(new Error(resp.error_description || resp.error));
        }
        cachedAccessToken = resp.access_token;
        cachedTokenExpiresAt = Date.now() + (Number(resp.expires_in || 3500) * 1000);
        resolve(cachedAccessToken);
      }
    });
    tokenClient.requestAccessToken({ prompt: "" });
  });
}

export async function syncPersonalGoogleCalendar(events, clientId) {
  if (!clientId) {
    throw new Error("Google OAuth Client ID is not configured in Settings yet.");
  }
  const activeEvents = events.filter(ev => ev && !ev.delete);
  if (activeEvents.length === 0) return { created: 0, updated: 0 };

  const token = await getPersonalCalendarToken(clientId);
  const baseUrl = "https://www.googleapis.com/calendar/v3/calendars/primary/events";
  const headers = {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json"
  };

  let created = 0, updated = 0;

  for (const ev of activeEvents) {
    // Check if an event with this syncKey already exists on user's primary calendar
    const searchUrl = `${baseUrl}?privateExtendedProperty=${encodeURIComponent(`rtSyncKey=${ev.syncKey}`)}&maxResults=1`;
    const findRes = await fetch(searchUrl, { headers });
    if (!findRes.ok) {
      const errTxt = await findRes.text();
      throw new Error(`Calendar API error (${findRes.status}): ${errTxt.slice(0, 120)}`);
    }
    const found = await findRes.json();

    const body = {
      summary: ev.title,
      description: ev.description || "",
      start: ev.allDay
        ? { date: ev.startDate }
        : { dateTime: ev.startISO, timeZone: "Asia/Hong_Kong" },
      end: ev.allDay
        ? { date: ev.endDateExclusive || addDays(ev.startDate, 1) }
        : { dateTime: ev.endISO, timeZone: "Asia/Hong_Kong" },
      extendedProperties: {
        private: { rtSyncKey: ev.syncKey }
      }
    };

    const existingId = found.items?.[0]?.id;
    if (existingId) {
      const patchRes = await fetch(`${baseUrl}/${encodeURIComponent(existingId)}`, {
        method: "PATCH",
        headers,
        body: JSON.stringify(body)
      });
      if (!patchRes.ok) throw new Error(`Failed updating ${ev.title}`);
      updated++;
    } else {
      const postRes = await fetch(baseUrl, {
        method: "POST",
        headers,
        body: JSON.stringify(body)
      });
      if (!postRes.ok) throw new Error(`Failed creating ${ev.title}`);
      created++;
    }
  }

  return { created, updated };
}

// =========================================================================
// METHOD 3: Universal .ics Calendar Download (Google / Apple / Outlook)
// =========================================================================
function escapeIcsText(str) {
  return String(str || "")
    .replace(/\\/g, "\\\\")
    .replace(/;/g, "\\;")
    .replace(/,/g, "\\,")
    .replace(/\r?\n/g, "\\n");
}

function isoToIcsUtc(isoStr) {
  return new Date(isoStr).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
}

export function downloadIcsFile(events, filename = "RIPEN_TLIC_Roster.ics") {
  const valid = events.filter(ev => ev && !ev.delete);
  if (valid.length === 0) return false;

  const stamp = isoToIcsUtc(new Date().toISOString());
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//RIPEN-TLIC//TWS Roster & OT Manager//EN",
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH"
  ];

  for (const ev of valid) {
    lines.push("BEGIN:VEVENT");
    lines.push(`UID:${ev.syncKey}@ripen-tlic-roster`);
    lines.push(`DTSTAMP:${stamp}`);
    if (ev.allDay) {
      const s = ev.startDate.replace(/-/g, "");
      const e = (ev.endDateExclusive || addDays(ev.startDate, 1)).replace(/-/g, "");
      lines.push(`DTSTART;VALUE=DATE:${s}`);
      lines.push(`DTEND;VALUE=DATE:${e}`);
    } else {
      lines.push(`DTSTART:${isoToIcsUtc(ev.startISO)}`);
      lines.push(`DTEND:${isoToIcsUtc(ev.endISO)}`);
    }
    lines.push(`SUMMARY:${escapeIcsText(ev.title)}`);
    if (ev.description) lines.push(`DESCRIPTION:${escapeIcsText(ev.description)}`);
    lines.push("END:VEVENT");
  }

  lines.push("END:VCALENDAR");

  const blob = new Blob([lines.join("\r\n")], { type: "text/calendar;charset=utf-8" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1500);
  return true;
}
