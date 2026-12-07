// Rules: change how matching transactions count, without touching the stored data.
//
// A rule matches on text in the description or merchant, account, Plaid's category
// (or one subcategory), direction and amount,
// then either counts a percentage of the amount (60 = your share, 0 = ignore it) or adds a
// flat amount to it (-2000 turns a $2,500 Venmo into $500), and can move it to another category. The first enabled rule that matches a transaction wins.
//
// Money IN in a spending category is an "offset": it lowers spending in that category instead of
// counting as income. That covers refunds, and a friend's Venmo moved to Food and drink by a rule.

let rules = [];
let editingRule = null;  // the rule open in the form, or null

const NOT_SPENDING = ["Income", "Transfer in", "Transfer out", "Loan payments", "Investments"];

function ruleMatches(rule, t) {
  const amount = t.plaid.amount;
  const text = (t.name + " " + t.plaid.merchant).toLowerCase();
  return (!rule.text || text.includes(rule.text.toLowerCase())) &&
    (!rule.account_id || t.account_id === rule.account_id) &&
    (!rule.match_category || [t.plaid.category, `${t.plaid.category}|${t.plaid.subcategory}`].includes(rule.match_category)) &&
    (rule.direction !== "out" || amount > 0) && (rule.direction !== "in" || amount < 0) &&
    (rule.min == null || rule.min === "" || Math.abs(amount) >= +rule.min) &&
    (rule.max == null || rule.max === "" || Math.abs(amount) <= +rule.max);
}

// Reset every transaction to what Plaid said, then apply the rules.
function applyRules() {
  for (const t of transactions) {
    t.plaid ??= { amount: t.amount, category: t.category, subcategory: t.subcategory, merchant: t.merchant };
    Object.assign(t, { amount: t.plaid.amount, category: t.plaid.category, subcategory: t.plaid.subcategory, rule: null, offset: false });
    // Money back in a spending category (a refund or return) lowers that spending instead of counting as income.
    t.offset = t.amount < 0 && !NOT_SPENDING.includes(t.category);
    const rule = rules.find((r) => r.enabled && ruleMatches(r, t));
    if (!rule) continue;
    t.rule = rule.name || "rule";
    t.amount = ruleAmount(rule, t.plaid.amount);
    if (rule.category) {
      t.category = rule.category;
      t.subcategory = rule.name || t.subcategory;
      t.offset = t.amount < 0 && !NOT_SPENDING.includes(rule.category);
    }
  }
}

// Percent scales the amount. Flat adds to the amount as the table shows it (always positive),
// keeping its direction and never going below zero.
function ruleAmount(rule, amount) {
  if (rule.mode !== "flat") return Math.round(amount * (rule.percent ?? 100)) / 100;
  const size = Math.max(0, Math.abs(amount) + (+rule.flat || 0));
  return Math.sign(amount) * Math.round(size * 100) / 100;
}

async function loadRules() {
  rules = await api("/api/rules");
}

// ---------- Rules panel ----------

function describeRule(r) {
  const parts = [];
  if (r.text) parts.push(`text has "${r.text}"`);
  if (r.account_id) parts.push(`in ${accountLabel(accounts[r.account_id]) || "an account"}`);
  if (r.match_category) parts.push(`category ${r.match_category.replace("|", " / ")}`);
  if (r.direction === "in") parts.push("money in");
  if (r.direction === "out") parts.push("money out");
  if (r.min) parts.push(`at least ${money(+r.min)}`);
  if (r.max) parts.push(`at most ${money(+r.max)}`);
  const flat = +r.flat || 0;
  const effect = [r.mode === "flat" ? `${flat < 0 ? "subtract" : "add"} ${money(Math.abs(flat))}`
    : +r.percent === 0 ? "ignore it" : `count ${r.percent ?? 100}%`];
  if (r.category) effect.push(`as ${r.category}`);
  return `${parts.join(", ") || "every transaction"} → ${effect.join(" ")}`;
}

function renderRules() {
  $("rulesTitle").textContent = `Rules (${rules.filter((r) => r.enabled).length} on)`;
  $("ruleList").innerHTML = rules.map((r) => {
    const count = transactions.filter((t) => ruleMatches(r, t)).length;
    return `<div class="rule">
      <label><input type="checkbox" data-toggle="${escape(r.id)}" ${r.enabled ? "checked" : ""}> <strong>${escape(r.name || "Unnamed rule")}</strong></label>
      <span class="muted">${escape(describeRule(r))} · ${count} matches</span>
      <button data-edit="${escape(r.id)}">Edit</button>
    </div>`;
  }).join("") || `<span class="muted">No rules yet.</span>`;
  renderRuleForm();
}

function renderRuleForm() {
  $("ruleForm").hidden = !editingRule;
  if (!editingRule) return;
  const r = editingRule;
  $("ruleName").value = r.name || "";
  $("ruleText").value = r.text || "";
  $("ruleDirection").value = r.direction || "any";
  $("ruleMin").value = r.min ?? "";
  $("ruleMax").value = r.max ?? "";
  $("ruleMode").value = r.mode || "percent";
  $("rulePercent").value = r.percent ?? 100;
  $("ruleFlat").value = r.flat ?? "";
  fillSelect($("ruleAccount"), "Any account", Object.values(accounts).map((a) => [a.id, accountLabel(a)]));
  $("ruleAccount").value = r.account_id || "";
  // Categories, each followed by its subcategories.
  const subsOf = {};
  for (const t of transactions) (subsOf[t.plaid.category] ??= new Set()).add(t.plaid.subcategory || "");
  $("ruleMatchCategory").innerHTML = `<option value="">Any category</option>` + Object.keys(subsOf).sort().map((c) =>
    `<option value="${escape(c)}">${escape(c)}</option>` + [...subsOf[c]].filter(Boolean).sort().map((sub) =>
      `<option value="${escape(c + "|" + sub)}">&nbsp;&nbsp;&nbsp;${escape(sub)}</option>`).join("")).join("");
  $("ruleMatchCategory").value = r.match_category || "";
  fillSelect($("ruleCategory"), "Keep its category", [...new Set(transactions.map((t) => t.plaid.category))].sort());
  $("ruleCategory").value = r.category || "";
  $("ruleDelete").hidden = !rules.some((x) => x.id === r.id);
  previewRule();
}

function readRuleForm() {
  return {
    ...editingRule,
    name: $("ruleName").value.trim(),
    text: $("ruleText").value.trim(),
    account_id: $("ruleAccount").value,
    match_category: $("ruleMatchCategory").value,
    direction: $("ruleDirection").value,
    min: $("ruleMin").value,
    max: $("ruleMax").value,
    mode: $("ruleMode").value,
    percent: $("rulePercent").value === "" ? 100 : +$("rulePercent").value,
    flat: $("ruleFlat").value === "" ? 0 : +$("ruleFlat").value,
    category: $("ruleCategory").value,
  };
}

// Show what the rule in the form would match, newest first.
function previewRule() {
  const r = readRuleForm();
  $("rulePercentBox").hidden = r.mode === "flat";
  $("ruleFlatBox").hidden = r.mode !== "flat";
  const show = (n) => (n < 0 ? "+" + money(-n) : money(n));
  const hits = transactions.filter((t) => ruleMatches(r, t)).sort((a, b) => (a.date < b.date ? 1 : -1));
  $("rulePreview").innerHTML = `<div class="muted">Matches ${hits.length} transactions${hits.length ? ":" : ""}</div>` +
    `<div class="rule-matches">` + hits.map((t) => `<div>${t.date} · ${escape(t.plaid.merchant)} · ${escape(t.accountName)} ·
      ${show(t.plaid.amount)} → ${show(ruleAmount(r, t.plaid.amount))}</div>`).join("") + `</div>`;
}

async function saveRule(rule) {
  const saved = await api(`/api/rules/${rule.id}`, { method: "PUT", body: JSON.stringify(rule) });
  rules = rules.some((r) => r.id === saved.id) ? rules.map((r) => (r.id === saved.id ? saved : r)) : [...rules, saved];
  rulesChanged();
}

function rulesChanged() {
  applyRules();
  renderRules();
  render();
}

$("ruleAdd").onclick = () => {
  editingRule = { id: crypto.randomUUID(), enabled: true, direction: "any", percent: 100 };
  renderRuleForm();
};
$("ruleList").onclick = (e) => {
  const id = e.target.dataset.edit;
  if (!id) return;
  editingRule = { ...rules.find((r) => r.id === id) };
  renderRuleForm();
};
$("ruleList").onchange = async (e) => {
  const id = e.target.dataset.toggle;
  if (id) await saveRule({ ...rules.find((r) => r.id === id), enabled: e.target.checked });
};
$("ruleForm").oninput = previewRule;
$("ruleSave").onclick = async () => {
  await saveRule(readRuleForm());
  editingRule = null;
  renderRules();
};
$("ruleCancel").onclick = () => { editingRule = null; renderRuleForm(); };
$("ruleDelete").onclick = async () => {
  if (!confirm(`Delete the rule "${editingRule.name || "Unnamed rule"}"?`)) return;
  await api(`/api/rules/${editingRule.id}`, { method: "DELETE" });
  rules = rules.filter((r) => r.id !== editingRule.id);
  editingRule = null;
  rulesChanged();
};
