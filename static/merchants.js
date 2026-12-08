// Merchant categories: "anything from this merchant goes in this category", for past and
// future transactions. A rule matches text in the merchant or description; the longest match
// wins, so "Amazon Prime" beats "Amazon". A category you pick by hand for one transaction
// still beats any rule.

let merchantRules = [];
let editingMerchantRule = null;  // the rule open in the form, or null

async function loadMerchantRules() {
  merchantRules = await api("/api/merchant-rules");
}

function merchantRuleFor(t) {
  const text = (t.merchant + " " + t.name).toLowerCase();
  let best = null;
  for (const r of merchantRules) if (text.includes(r.match.toLowerCase()) && (!best || r.match.length > best.match.length)) best = r;
  return best;
}

// Every category, each followed by its subcategories, as <option>s valued "Category|Subcategory".
function categoryOptions() {
  const subsOf = {};
  for (const t of transactions) (subsOf[t.category] ??= new Set()).add(t.subcategory || "");
  for (const r of merchantRules) (subsOf[r.category] ??= new Set()).add(r.subcategory || "");
  const option = (c, sub, label) => `<option value="${escape(c + "|" + sub)}">${label}</option>`;
  return Object.keys(subsOf).sort().map((c) => option(c, "", escape(c)) +
    [...subsOf[c]].filter(Boolean).sort().map((sub) => option(c, sub, "&nbsp;&nbsp;&nbsp;&nbsp;" + escape(sub))).join("")).join("");
}

// Ask for a new category (and optional subcategory); null if cancelled.
function askNewCategory() {
  const category = prompt("Category name");
  return category ? [category, prompt("Subcategory (optional)") || ""] : null;
}

const matchesOf = (match) => transactions.filter((t) => (t.merchant + " " + t.name).toLowerCase().includes(match.toLowerCase()));

function renderMerchantRules() {
  $("merchantRuleList").innerHTML = merchantRules.map((r) => `
    <tr>
      <td>${escape(r.match)}</td>
      <td><span class="dot" style="background:${colorOf(r.category)}"></span>${escape(r.category)}${r.subcategory ? ` <span class="muted">› ${escape(r.subcategory)}</span>` : ""}</td>
      <td class="num muted">${transactions.filter((t) => t.merchantRule === r.match).length}</td>
      <td class="num"><button class="edit" data-mr-edit="${escape(r.id)}" title="Change this rule">✎</button><button class="edit" data-mr-delete="${escape(r.id)}" title="Delete this rule">×</button></td>
    </tr>`).join("") || `<tr><td colspan="4" class="muted">No merchant rules yet.</td></tr>`;

  // Merchants you've recategorized by hand that no rule covers yet: one click turns them into a rule.
  const picks = {};
  for (const t of [...transactions].sort((a, b) => (a.date < b.date ? -1 : 1)))
    if (t.category_override && !merchantRuleFor(t)) picks[t.merchant.toLowerCase()] = t;
  const list = Object.values(picks);
  $("merchantSuggestions").hidden = !list.length;
  $("merchantSuggestionList").innerHTML = list.map((t) => `
    <div class="rule">
      <span>${escape(t.merchant)} → ${escape(t.category_override.category)}${t.category_override.subcategory ? " › " + escape(t.category_override.subcategory) : ""}</span>
      <span class="muted">you picked this on ${t.date}</span>
      <button data-mr-suggest="${escape(t.id)}">Make it a rule</button>
    </div>`).join("");
  renderMerchantForm();
}

function renderMerchantForm() {
  $("merchantForm").hidden = !editingMerchantRule;
  $("merchantAdd").hidden = !!editingMerchantRule;
  if (!editingMerchantRule) return;
  const r = editingMerchantRule;
  $("merchantMatch").value = r.match || "";
  $("merchantCategory").innerHTML = `<option value="">Choose a category…</option>` + categoryOptions() + `<option value="new">New category…</option>`;
  $("merchantCategory").value = r.category ? r.category + "|" + (r.subcategory || "") : "";
  previewMerchantRule();
}

function previewMerchantRule() {
  const match = $("merchantMatch").value.trim();
  const hits = match ? matchesOf(match).sort((a, b) => (a.date < b.date ? 1 : -1)) : [];
  $("merchantPreview").innerHTML = !match ? "" : `<div class="muted">Matches ${hits.length} transactions${hits.length ? ":" : ""}</div>` +
    `<div class="rule-matches">` + hits.map((t) => `<div>${t.date} · ${escape(t.merchant)} · ${escape(t.name)} · now ${escape(t.category)}</div>`).join("") + `</div>`;
}

async function saveMerchantRule(rule) {
  await api(`/api/merchant-rules/${rule.id}`, { method: "PUT", body: JSON.stringify(rule) });
  await load();  // categories feed the rules, budgets and charts: rebuild everything
}

$("merchantAdd").onclick = () => { editingMerchantRule = { id: crypto.randomUUID() }; renderMerchantForm(); $("merchantMatch").focus(); };
$("merchantMatch").oninput = previewMerchantRule;
$("merchantCategory").onchange = () => {
  if ($("merchantCategory").value !== "new") return;
  const picked = askNewCategory();
  if (!picked) return ($("merchantCategory").value = "");
  $("merchantCategory").insertAdjacentHTML("beforeend", `<option value="${escape(picked.join("|"))}">${escape(picked.join(" › "))}</option>`);
  $("merchantCategory").value = picked.join("|");
};
$("merchantSave").onclick = async () => {
  const match = $("merchantMatch").value.trim(), [category, subcategory] = $("merchantCategory").value.split("|");
  if (!match || !category || category === "new") return setStatus("Type a merchant and pick a category.");
  const rule = { id: editingMerchantRule.id, match, category, subcategory: subcategory || null };
  editingMerchantRule = null;
  await saveMerchantRule(rule).catch((e) => setStatus(e.message));
};
$("merchantCancel").onclick = () => { editingMerchantRule = null; renderMerchantForm(); };
$("merchantRuleList").onclick = async (e) => {
  const d = e.target.dataset;
  if (d.mrEdit) {
    editingMerchantRule = { ...merchantRules.find((r) => r.id === d.mrEdit) };
    renderMerchantForm();
  } else if (d.mrDelete) {
    const r = merchantRules.find((x) => x.id === d.mrDelete);
    if (!confirm(`Delete the rule for "${r.match}"? Its transactions go back to their usual category.`)) return;
    await api(`/api/merchant-rules/${r.id}`, { method: "DELETE" });
    await load();
  }
};
$("merchantSuggestionList").onclick = async (e) => {
  const t = transactions.find((x) => x.id === e.target.dataset.mrSuggest);
  if (t) await saveMerchantRule({ id: crypto.randomUUID(), match: t.merchant, ...t.category_override });
};
