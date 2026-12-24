// =========================================================================
// UI Toolkit: Crisp Inline SVG Icons, Staff Avatars, Slide-Over Drawers & Modals
// =========================================================================

const ICON_PATHS = {
  home: `<path d="M3 10.5L12 3l9 7.5"/><path d="M5 9.5V19a1 1 0 0 0 1 1h4v-6h4v6h4a1 1 0 0 0 1-1V9.5"/>`,
  calendar: `<rect x="3" y="4" width="18" height="18" rx="2"/><path d="M16 2v4M8 2v4M3 10h18"/>`,
  grid: `<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/>`,
  table: `<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 10h18M9 4v16"/>`,
  users: `<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/>`,
  clock: `<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>`,
  wallet: `<path d="M19 7V5a2 2 0 0 0-2-2H5a2 2 0 0 0 0 4h14a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5"/><path d="M16 14h.01"/>`,
  chart: `<path d="M3 3v18h18"/><path d="M7 16v-5"/><path d="M12 16V8"/><path d="M17 16v-8"/>`,
  settings: `<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.08a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.08a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/>`,
  plus: `<path d="M12 5v14M5 12h14"/>`,
  minus: `<path d="M5 12h14"/>`,
  check: `<path d="M20 6L9 17l-5-5"/>`,
  checkCircle: `<circle cx="12" cy="12" r="9"/><path d="M9 12l2 2 4-4"/>`,
  x: `<path d="M18 6L6 18M6 6l12 12"/>`,
  alert: `<path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><path d="M12 9v4M12 17h.01"/>`,
  sparkles: `<path d="M12 3l1.9 5.8L20 11l-6.1 2.2L12 19l-1.9-5.8L4 11l6.1-2.2L12 3z"/><path d="M5 3v4M3 5h4M19 17v4M17 19h4"/>`,
  download: `<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="M7 10l5 5 5-5"/><path d="M12 15V3"/>`,
  upload: `<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="M17 8l-5-5-5 5"/><path d="M12 3v12"/>`,
  printer: `<path d="M6 9V2h12v7"/><path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"/><rect x="6" y="14" width="12" height="8"/>`,
  refresh: `<path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/><path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16"/><path d="M16 16h5v5"/>`,
  search: `<circle cx="11" cy="11" r="7"/><path d="M21 21l-4.35-4.35"/>`,
  edit: `<path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/>`,
  trash: `<path d="M3 6h18"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/>`,
  chevronLeft: `<path d="M15 18l-6-6 6-6"/>`,
  chevronRight: `<path d="M9 18l6-6-6-6"/>`,
  chevronDown: `<path d="M6 9l6 6 6-6"/>`,
  sun: `<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/>`,
  moon: `<path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/>`,
  shield: `<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>`,
  logout: `<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><path d="M16 17l5-5-5-5"/><path d="M21 12H9"/>`,
  smartphone: `<rect x="5" y="2" width="14" height="20" rx="2"/><path d="M12 18h.01"/>`,
  copy: `<rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>`,
  arrowDown: `<path d="M12 5v14M19 12l-7 7-7-7"/>`,
  arrowUp: `<path d="M12 19V5M5 12l7-7 7 7"/>`,
  arrowRight: `<path d="M5 12h14M13 5l7 7-7 7"/>`,
  bell: `<path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/>`,
  briefcase: `<rect x="2" y="7" width="20" height="14" rx="2"/><path d="M16 7V5a2 2 0 0 0-2-2h-4a2 2 0 0 0-2 2v2"/>`,
  layers: `<polygon points="12 2 2 7 12 12 22 7 12 2"/><polyline points="2 17 12 22 22 17"/><polyline points="2 12 12 17 22 12"/>`,
  eye: `<path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/>`,
  eyeOff: `<path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19"/><path d="M1 1l22 22"/>`,
  fileText: `<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/>`,
  palmTree: `<path d="M13 8c0-2.76-2.46-5-5.5-5S2 5.24 2 8h2l1-1 1 1h4"/><path d="M13 7.14A5.82 5.82 0 0 1 16.5 6c3.04 0 5.5 2.24 5.5 5h-3l-1-1-1 1h-3"/><path d="M5.89 9.71c-2.15 2.15-2.3 5.47-.35 7.43l4.24-4.25.7-.7.71-.71 2.12-2.12c-1.95-1.96-5.27-1.8-7.42.35z"/><path d="M11 15.5c.5 2.5-.17 4.5-1 6.5h4c2-5.5-.5-12-1-14"/>`,
  bolt: `<polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/>`
};

export function icon(name, cls = "w-4 h-4") {
  const path = ICON_PATHS[name] || ICON_PATHS.sparkles;
  return `<svg class="${cls} shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${path}</svg>`;
}

// Deterministic Staff Avatar Palette
const AVATAR_PALETTES = [
  { bg: "bg-indigo-100", text: "text-indigo-700", ring: "ring-indigo-200" },
  { bg: "bg-sky-100", text: "text-sky-700", ring: "ring-sky-200" },
  { bg: "bg-emerald-100", text: "text-emerald-700", ring: "ring-emerald-200" },
  { bg: "bg-amber-100", text: "text-amber-800", ring: "ring-amber-200" },
  { bg: "bg-rose-100", text: "text-rose-700", ring: "ring-rose-200" },
  { bg: "bg-violet-100", text: "text-violet-700", ring: "ring-violet-200" },
  { bg: "bg-teal-100", text: "text-teal-700", ring: "ring-teal-200" },
  { bg: "bg-orange-100", text: "text-orange-700", ring: "ring-orange-200" }
];

function hashName(str) {
  let h = 0;
  const s = String(str || "");
  for (let i = 0; i < s.length; i++) {
    h = ((h << 5) - h + s.charCodeAt(i)) | 0;
  }
  return Math.abs(h);
}

export function getInitials(name) {
  const parts = String(name || "?").trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "?";
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}

export function getStaffPalette(name) {
  return AVATAR_PALETTES[hashName(name) % AVATAR_PALETTES.length];
}

export function avatarBadge(name, size = "sm") {
  const p = getStaffPalette(name);
  const initials = getInitials(name);
  const sizes = {
    xs: "w-5 h-5 text-[9px]",
    sm: "w-7 h-7 text-[11px]",
    md: "w-9 h-9 text-xs",
    lg: "w-11 h-11 text-sm"
  };
  return `<span class="inline-flex items-center justify-center rounded-full font-bold shrink-0 ring-1 ${p.bg} ${p.text} ${p.ring} ${sizes[size] || sizes.sm}">${initials}</span>`;
}

// =========================================================================
// Reusable Slide-Over Drawer
// =========================================================================
let drawerEscHandler = null;

export function closeDrawer() {
  const root = document.getElementById("drawer-root");
  if (root) root.innerHTML = "";
  if (drawerEscHandler) {
    window.removeEventListener("keydown", drawerEscHandler);
    drawerEscHandler = null;
  }
  document.body.style.overflow = "";
}

export function openDrawer({ title, subtitle = "", badgeHtml = "", bodyHtml = "", footerHtml = "", maxWidth = "max-w-xl", onMount = null }) {
  closeDrawer();
  const root = document.getElementById("drawer-root");
  if (!root) return;

  root.innerHTML = `
    <div id="drawer-backdrop" class="fixed inset-0 z-50 bg-slate-950/45 backdrop-blur-[2px] flex justify-end animate-backdrop">
      <div class="relative w-full ${maxWidth} bg-white h-full shadow-2xl flex flex-col animate-drawer">
        <div class="px-6 py-4 border-b border-slate-200/80 flex items-start justify-between gap-4 bg-slate-50/70">
          <div class="min-w-0">
            <div class="flex items-center gap-2 flex-wrap">
              <h3 class="text-base font-bold text-slate-900 tracking-tight">${title}</h3>
              ${badgeHtml}
            </div>
            ${subtitle ? `<p class="text-xs text-slate-500 mt-0.5">${subtitle}</p>` : ""}
          </div>
          <button type="button" id="drawer-close-btn" class="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-200/70 transition-colors" aria-label="Close drawer">
            ${icon("x", "w-5 h-5")}
          </button>
        </div>
        <div id="drawer-body" class="flex-1 overflow-y-auto px-6 py-5">${bodyHtml}</div>
        ${footerHtml ? `<div id="drawer-footer" class="px-6 py-4 border-t border-slate-200/80 bg-slate-50/70 flex items-center justify-between gap-3">${footerHtml}</div>` : ""}
      </div>
    </div>
  `;

  document.body.style.overflow = "hidden";
  const backdrop = document.getElementById("drawer-backdrop");
  document.getElementById("drawer-close-btn")?.addEventListener("click", closeDrawer);
  backdrop?.addEventListener("click", (e) => {
    if (e.target === backdrop) closeDrawer();
  });

  drawerEscHandler = (e) => {
    if (e.key === "Escape") closeDrawer();
  };
  window.addEventListener("keydown", drawerEscHandler);

  if (typeof onMount === "function") {
    onMount({
      bodyEl: document.getElementById("drawer-body"),
      footerEl: document.getElementById("drawer-footer"),
      close: closeDrawer
    });
  }
}

// =========================================================================
// Custom Confirm & Reject Modals (Replaces native confirm() / prompt())
// =========================================================================
export function confirmModal({ title, message, confirmText = "Confirm", cancelText = "Cancel", tone = "danger" }) {
  return new Promise((resolve) => {
    const root = document.getElementById("modal-root");
    if (!root) return resolve(window.confirm(message));

    const toneBtn = tone === "danger"
      ? "bg-rose-600 hover:bg-rose-700 text-white"
      : tone === "emerald"
        ? "bg-emerald-600 hover:bg-emerald-700 text-white"
        : "bg-indigo-600 hover:bg-indigo-700 text-white";

    const toneIcon = tone === "danger"
      ? "bg-rose-50 text-rose-600 ring-rose-100"
      : tone === "emerald"
        ? "bg-emerald-50 text-emerald-600 ring-emerald-100"
        : "bg-indigo-50 text-indigo-600 ring-indigo-100";

    root.innerHTML = `
      <div id="app-modal-backdrop" class="fixed inset-0 z-[60] bg-slate-950/50 backdrop-blur-[2px] flex items-center justify-center p-4 animate-backdrop">
        <div class="bg-white rounded-2xl shadow-2xl border border-slate-200 max-w-md w-full p-6 animate-modal">
          <div class="flex items-start gap-3.5">
            <div class="w-10 h-10 rounded-xl flex items-center justify-center ring-4 shrink-0 ${toneIcon}">
              ${icon(tone === "danger" ? "alert" : "checkCircle", "w-5 h-5")}
            </div>
            <div class="flex-1 min-w-0">
              <h4 class="text-base font-bold text-slate-900">${title}</h4>
              <p class="text-sm text-slate-600 mt-1 leading-relaxed">${message}</p>
            </div>
          </div>
          <div class="flex items-center justify-end gap-2.5 mt-6">
            <button type="button" id="modal-cancel" class="px-4 py-2 rounded-lg border border-slate-200 text-slate-700 hover:bg-slate-50 text-xs font-semibold">${cancelText}</button>
            <button type="button" id="modal-confirm" class="px-4 py-2 rounded-lg text-xs font-semibold shadow-sm ${toneBtn}">${confirmText}</button>
          </div>
        </div>
      </div>
    `;

    const cleanup = (val) => {
      root.innerHTML = "";
      window.removeEventListener("keydown", onKey);
      resolve(val);
    };
    const onKey = (e) => { if (e.key === "Escape") cleanup(false); };
    window.addEventListener("keydown", onKey);

    document.getElementById("modal-cancel")?.addEventListener("click", () => cleanup(false));
    document.getElementById("modal-confirm")?.addEventListener("click", () => cleanup(true));
    document.getElementById("app-modal-backdrop")?.addEventListener("click", (e) => {
      if (e.target.id === "app-modal-backdrop") cleanup(false);
    });
  });
}

export function rejectModal({ title = "Reject OT Request", subtitle = "", chips = ["Duplicate entry", "Incorrect hours", "Missing CHG / Ticket ref", "Not pre-approved"] }) {
  return new Promise((resolve) => {
    const root = document.getElementById("modal-root");
    if (!root) {
      const r = window.prompt(title);
      return resolve(r === null ? null : r.trim());
    }

    root.innerHTML = `
      <div id="app-modal-backdrop" class="fixed inset-0 z-[60] bg-slate-950/50 backdrop-blur-[2px] flex items-center justify-center p-4 animate-backdrop">
        <div class="bg-white rounded-2xl shadow-2xl border border-slate-200 max-w-md w-full p-6 animate-modal">
          <div class="flex items-start justify-between gap-3 mb-4">
            <div>
              <h4 class="text-base font-bold text-slate-900">${title}</h4>
              ${subtitle ? `<p class="text-xs text-slate-500 mt-0.5">${subtitle}</p>` : ""}
            </div>
            <button type="button" id="modal-x" class="p-1 rounded-lg text-slate-400 hover:text-slate-600">${icon("x", "w-4 h-4")}</button>
          </div>
          <div class="space-y-3">
            <div class="flex flex-wrap gap-1.5">
              ${chips.map(c => `<button type="button" data-rej-chip="${c}" class="px-2.5 py-1 rounded-full text-[11px] font-medium bg-slate-100 hover:bg-rose-50 hover:text-rose-700 text-slate-600 transition-colors">${c}</button>`).join("")}
            </div>
            <div>
              <label class="block text-xs font-semibold text-slate-600 mb-1">Reason (Optional)</label>
              <textarea id="modal-reject-reason" rows="3" placeholder="Add a short note for the staff member..." class="app-input text-xs"></textarea>
            </div>
          </div>
          <div class="flex items-center justify-end gap-2.5 mt-5">
            <button type="button" id="modal-cancel" class="px-4 py-2 rounded-lg border border-slate-200 text-slate-700 hover:bg-slate-50 text-xs font-semibold">Cancel</button>
            <button type="button" id="modal-confirm" class="px-4 py-2 rounded-lg bg-rose-600 hover:bg-rose-700 text-white text-xs font-semibold shadow-sm">Confirm Reject</button>
          </div>
        </div>
      </div>
    `;

    const input = document.getElementById("modal-reject-reason");
    input?.focus();

    root.querySelectorAll("[data-rej-chip]").forEach(btn => {
      btn.addEventListener("click", () => {
        input.value = btn.dataset.rejChip;
        input.focus();
      });
    });

    const cleanup = (val) => {
      root.innerHTML = "";
      window.removeEventListener("keydown", onKey);
      resolve(val);
    };
    const onKey = (e) => { if (e.key === "Escape") cleanup(null); };
    window.addEventListener("keydown", onKey);

    document.getElementById("modal-x")?.addEventListener("click", () => cleanup(null));
    document.getElementById("modal-cancel")?.addEventListener("click", () => cleanup(null));
    document.getElementById("modal-confirm")?.addEventListener("click", () => cleanup((input?.value || "").trim()));
    document.getElementById("app-modal-backdrop")?.addEventListener("click", (e) => {
      if (e.target.id === "app-modal-backdrop") cleanup(null);
    });
  });
}

// =========================================================================
// Unified Crosshair Row + Column Hover Highlighter (Light & Dark Mode)
// Highlights the full row (including sticky staff member cell) + active column
// =========================================================================
export function attachTableCrosshairHover(tableEl) {
  if (!tableEl) return;
  tableEl.classList.add("crosshair-table");

  // Pre-index column cells for O(1) silky-smooth 60fps hover updates
  const colIndex = new Map();
  tableEl.querySelectorAll("[data-col-idx]").forEach(el => {
    const key = el.dataset.colIdx;
    if (!colIndex.has(key)) colIndex.set(key, []);
    colIndex.get(key).push(el);
  });

  let activeRow = null;
  let activeColKey = null;
  let activeCell = null;

  const clearHover = () => {
    if (activeRow) {
      activeRow.classList.remove("is-row-hover");
      activeRow = null;
    }
    if (activeColKey !== null) {
      const cells = colIndex.get(activeColKey) || [];
      for (const c of cells) c.classList.remove("is-col-hover");
      activeColKey = null;
    }
    if (activeCell) {
      activeCell.classList.remove("is-cell-active");
      activeCell = null;
    }
  };

  tableEl.addEventListener("mouseover", (e) => {
    const cell = e.target.closest("td, th");
    if (!cell || !tableEl.contains(cell)) return;

    const row = cell.closest("tr[data-hover-row]");
    const colKey = cell.dataset.colIdx ?? null;

    if (row !== activeRow) {
      if (activeRow) activeRow.classList.remove("is-row-hover");
      activeRow = row || null;
      if (activeRow) activeRow.classList.add("is-row-hover");
    }

    if (colKey !== activeColKey) {
      if (activeColKey !== null) {
        for (const c of (colIndex.get(activeColKey) || [])) c.classList.remove("is-col-hover");
      }
      activeColKey = colKey;
      if (activeColKey !== null) {
        for (const c of (colIndex.get(activeColKey) || [])) c.classList.add("is-col-hover");
      }
    }

    const nextActiveCell = (row && colKey !== null && cell.tagName === "TD") ? cell : null;
    if (nextActiveCell !== activeCell) {
      if (activeCell) activeCell.classList.remove("is-cell-active");
      activeCell = nextActiveCell;
      if (activeCell) activeCell.classList.add("is-cell-active");
    }
  });

  tableEl.addEventListener("mouseleave", clearHover);
}

