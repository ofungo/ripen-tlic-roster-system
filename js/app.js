function renderEmployees(container) {
  const isAdmin = state.user.role === "admin";
  container.innerHTML = `
    ${isAdmin ? `
    <div class="bg-white rounded-xl border border-slate-200 p-5 mb-6">
      <h3 class="font-bold text-slate-800 mb-3">Add / Update Team Member</h3>
      <form id="emp-form" class="grid grid-cols-1 md:grid-cols-3 gap-3">
        <input name="name" required placeholder="Unique Display Name (e.g. Don)" class="border rounded-lg px-3 py-2 text-sm" />
        <input name="email" type="email" required placeholder="Email (Google or Login Email)" class="border rounded-lg px-3 py-2 text-sm" />
        <select name="team" class="border rounded-lg px-3 py-2 text-sm">
          <option value="Operator">Shift Operator</option>
          <option value="Engineer">System Engineer</option>
          <option value="Management">Management / SDM</option>
        </select>
        <select name="role" class="border rounded-lg px-3 py-2 text-sm">
          <option value="staff">Staff (View + Edit Roster + Submit Own OT)</option>
          <option value="approver">Approver (Approve OT + Manage Team)</option>
          <option value="admin">Admin (Full Control)</option>
        </select>
        <input name="openingBalanceHrs" type="number" step="0.5" value="0" placeholder="Opening OT Balance (hrs)" class="border rounded-lg px-3 py-2 text-sm" />
        <input name="tempPassword" type="password" minlength="6" placeholder="Optional: Password (for non-Google login)" class="border rounded-lg px-3 py-2 text-sm" />
        <div class="md:col-span-3 flex items-center justify-between pt-1">
          <label class="flex items-center gap-2 text-sm text-slate-600">
            <input type="checkbox" name="active" checked class="rounded" /> Active account
          </label>
          <button type="submit" class="px-4 py-2 bg-indigo-600 text-white text-sm font-medium rounded-lg hover:bg-indigo-700">Save Employee</button>
        </div>
      </form>
    </div>` : ""}

    <div class="bg-white rounded-xl border border-slate-200 overflow-x-auto">
      <table class="w-full text-sm text-left">
        <thead class="bg-slate-50 text-slate-600 border-b">
          <tr>
            <th class="px-4 py-3">Name</th>
            <th class="px-4 py-3">Email</th>
            <th class="px-4 py-3">Team</th>
            <th class="px-4 py-3">Role</th>
            <th class="px-4 py-3">Opening Bal (h)</th>
            <th class="px-4 py-3">Status</th>
            ${isAdmin ? `<th class="px-4 py-3 text-right">Actions</th>` : ""}
          </tr>
        </thead>
        <tbody class="divide-y divide-slate-100">
          ${state.employees.map(e => `
            <tr>
              <td class="px-4 py-3 font-medium text-slate-800">${esc(e.name)}</td>
              <td class="px-4 py-3 text-slate-600">${esc(e.email)}</td>
              <td class="px-4 py-3">${esc(e.team || "-")}</td>
              <td class="px-4 py-3 uppercase text-xs font-semibold">${esc(e.role)}</td>
              <td class="px-4 py-3">${e.openingBalanceHrs ?? 0}h</td>
              <td class="px-4 py-3">
                <span class="px-2 py-0.5 rounded-full text-xs font-medium ${e.active ? "bg-emerald-100 text-emerald-700" : "bg-slate-200 text-slate-600"}">
                  ${e.active ? "Active" : "Inactive"}
                </span>
              </td>
              ${isAdmin ? `
              <td class="px-4 py-3 text-right whitespace-nowrap space-x-2">
                <button data-edit-emp="${esc(e.email)}" class="text-xs text-indigo-600 font-semibold hover:underline">Edit</button>
                ${e.email !== state.user.email
                  ? `<button data-del-emp="${esc(e.email)}" class="text-xs text-rose-600 font-semibold hover:underline">Delete</button>`
                  : ""}
              </td>` : ""}
            </tr>
          `).join("")}
        </tbody>
      </table>
    </div>
  `;

  // Populate form on Edit click
  container.querySelectorAll("[data-edit-emp]").forEach(btn => {
    btn.addEventListener("click", () => {
      const emp = state.employees.find(u => u.email === btn.dataset.editEmp);
      const form = document.getElementById("emp-form");
      if (!emp || !form) return;
      form.elements.name.value = emp.name || "";
      form.elements.email.value = emp.email || "";
      form.elements.team.value = emp.team || "Operator";
      form.elements.role.value = emp.role || "staff";
      form.elements.openingBalanceHrs.value = emp.openingBalanceHrs ?? 0;
      form.elements.active.checked = emp.active !== false;
      form.elements.name.focus();
      showToast(`Editing ${emp.email}. Update fields and click Save Employee.`, "info");
    });
  });

  // Delete duplicate / unused employee profile
  container.querySelectorAll("[data-del-emp]").forEach(btn => {
    btn.addEventListener("click", async () => {
      const email = btn.dataset.delEmp;
      if (!confirm(`Delete employee profile ${email}? (Historical OT records remain intact.)`)) return;
      try {
        await deleteDoc(doc(db, "users", email));
        showToast(`Deleted ${email}`, "info");
        await loadMasterData();
        renderEmployees(container);
      } catch (err) {
        showToast(`Delete failed: ${err.message}`, "error");
      }
    });
  });

  document.getElementById("emp-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const name = fd.get("name").toString().trim();
    const email = fd.get("email").toString().trim().toLowerCase();
    const tempPassword = fd.get("tempPassword").toString();

    // Block duplicate display names across different emails
    const duplicate = state.employees.find(
      u => u.email !== email && (u.name || "").trim().toLowerCase() === name.toLowerCase()
    );
    if (duplicate) {
      return showToast(`Display name "${name}" is already used by ${duplicate.email}. Please use a unique name.`, "error");
    }

    try {
      await setDoc(doc(db, "users", email), {
        name,
        email,
        team: fd.get("team"),
        role: fd.get("role"),
        openingBalanceHrs: parseFloat(fd.get("openingBalanceHrs") || "0"),
        active: fd.get("active") === "on",
        updatedAt: serverTimestamp()
      }, { merge: true });

      if (tempPassword) {
        try {
          await adminCreateAuthAccount(email, tempPassword);
          showToast(`Saved ${email} + created Email/Password login!`, "success");
        } catch (authErr) {
          showToast(`Saved profile, but Auth note: ${authErr.code}`, "info");
        }
      } else {
        showToast(`Saved employee ${email}!`, "success");
      }
      await loadMasterData();
      renderEmployees(container);
    } catch (err) {
      showToast(`Error: ${err.message}`, "error");
    }
  });
}
