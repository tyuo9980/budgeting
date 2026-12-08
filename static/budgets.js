// Budgets: a monthly spending limit per category, with a bar showing how much of it is used.
// Recurring charges: subscriptions and bills found by looking for charges that repeat on a schedule.
//
// Both count spending the way the charts do (rules applied, refunds lowering spending), skip the
// accounts you unticked, and never count transfers, card payments or investments.

let budgets = [];
const NEAR_LIMIT = 0.8;  // warn once a budget is 80% used

async function loadBudgets() {
  budgets = await api("/api/budgets");
}

// Spending that a budget or the recurring list can count.
const countsAsSpending = (t) => !hiddenAccounts.has(t.account_id) && !isTransfer(t) && !isCardPayment(t) &&
  !isInvestment(t) && !NOT_SPENDING.includes(t.category);

// The month the budgets show: the month picked in the filters, else this month.
const budgetMonth = () => $("month").value || monthOf(ymd(new Date()));

function spentIn(month, category) {
  return transactions.filter((t) => t.category === category && monthOf(t.date) === month && countsAsSpending(t))
    .reduce((sum, t) => sum + spend(t), 0);
}

// Average spending per month over the three full months before this one, as a hint when setting a budget.
function recentAverage(category) {
  const d = new Date();
  const months = [1, 2, 3].map((n) => monthOf(ymd(new Date(d.getFullYear(), d.getMonth() - n, 1))));
  return months.reduce((sum, m) => sum + spentIn(m, category), 0) / months.length;
}

function renderBudgets() {
  const month = budgetMonth();
  const [y, m] = month.split("-").map(Number);
  const now = new Date();
  const isThisMonth = month === monthOf(ymd(now));
  // How far through the month we are, for the pace mark on each bar.
  const pace = isThisMonth ? now.getDate() / new Date(y, m, 0).getDate() : null;

  const rows = budgets.map((b) => ({ ...b, spent: spentIn(month, b.category) }))
    .map((b) => ({ ...b, used: b.amount > 0 ? b.spent / b.amount : 0 }))
    .sort((a, b) => b.used - a.used);
  const over = rows.filter((b) => b.used >= 1).length, near = rows.filter((b) => b.used >= NEAR_LIMIT && b.used < 1).length;

  $("budgetsMonth").textContent = new Date(y, m - 1, 1).toLocaleDateString(undefined, { month: "long", year: "numeric" });
  $("budgetsSummary").innerHTML = !rows.length ? "set a monthly limit for a category" :
    [over && `<span class="over">${over} over</span>`, near && `<span class="near">${near} close to the limit</span>`].filter(Boolean).join(" · ") ||
    "all within budget";

  $("budgetList").innerHTML = rows.map((b) => {
    const state = b.used >= 1 ? "over" : b.used >= NEAR_LIMIT ? "near" : "ok";
    const note = state === "over" ? `Over by ${money(b.spent - b.amount)}` :
      state === "near" ? `Close to the limit · ${money(b.amount - b.spent)} left` : `${money(b.amount - b.spent)} left`;
    return `
      <div class="budget ${state}">
        <div class="budget-head">
          <span><span class="dot" style="background:${colorOf(b.category)}"></span><span class="link" data-budget-filter="${escape(b.category)}">${escape(b.category)}</span></span>
          <span class="budget-amounts"><strong>${money(b.spent)}</strong> <span class="muted">of ${money(b.amount)}</span></span>
        </div>
        <div class="bar" title="${Math.round(b.used * 100)}% used">
          <div class="fill" style="width:${Math.min(b.used, 1) * 100}%"></div>
          ${pace !== null ? `<div class="pace" style="left:${pace * 100}%" title="Where you'd be spending evenly through the month"></div>` : ""}
        </div>
        <div class="note">${Math.round(b.used * 100)}% · ${note}</div>
      </div>`;
  }).join("");
  $("budgetsBox").hidden = !rows.length;

  // Settings: the same budgets as a table to change or remove.
  const thisMonth = monthOf(ymd(now));
  $("budgetManage").innerHTML = [...budgets].sort((a, b) => a.category.localeCompare(b.category)).map((b) => `
    <tr>
      <td><span class="dot" style="background:${colorOf(b.category)}"></span>${escape(b.category)}</td>
      <td class="num">${money(b.amount)}</td>
      <td class="num muted">${money(spentIn(thisMonth, b.category))}</td>
      <td class="num"><button class="edit" data-budget-edit="${escape(b.category)}" title="Change this budget">✎</button><button class="edit" data-budget-delete="${escape(b.category)}" title="Remove this budget">×</button></td>
    </tr>`).join("") || `<tr><td colspan="4" class="muted">No budgets yet. Pick a category below.</td></tr>`;

  // Categories to pick from: everything you spend on, plus any already budgeted.
  const select = $("budgetCategory"), current = select.value;
  const cats = [...new Set([...transactions.filter(countsAsSpending).map((t) => t.category), ...budgets.map((b) => b.category)])].sort();
  select.innerHTML = `<option value="">Category…</option>` + cats.map((c) => `<option value="${escape(c)}">${escape(c)}</option>`).join("");
  select.value = current;
}

function showBudgetHint() {
  const c = $("budgetCategory").value;
  $("budgetAmount").placeholder = c ? `about ${money(recentAverage(c))}/mo lately` : "Monthly limit";
}

async function saveBudget() {
  const category = $("budgetCategory").value, amount = +$("budgetAmount").value;
  if (!category || !(amount > 0)) return setStatus("Pick a category and a monthly limit above $0.");
  await api(`/api/budgets/${encodeURIComponent(category)}`, { method: "PUT", body: JSON.stringify({ amount }) });
  $("budgetCategory").value = "";
  $("budgetAmount").value = "";
  showBudgetHint();
  await loadBudgets();
  renderBudgets();
}

$("budgetSave").onclick = () => saveBudget().catch((e) => setStatus(e.message));
$("budgetAmount").onkeydown = (e) => { if (e.key === "Enter") $("budgetSave").click(); };
$("budgetCategory").oninput = showBudgetHint;
$("budgetList").onclick = (e) => {
  const category = e.target.dataset.budgetFilter;
  if (!category) return;
  $("category").value = category;
  if (!$("month").value) { $("range").value = "month"; showRangeDates(); }
  render();
};
$("budgetManage").onclick = async (e) => {
  const d = e.target.dataset;
  if (d.budgetEdit) {
    $("budgetCategory").value = d.budgetEdit;
    $("budgetAmount").value = budgets.find((b) => b.category === d.budgetEdit).amount;
    showBudgetHint();
    $("budgetAmount").focus();
  } else if (d.budgetDelete && confirm(`Remove the budget for ${d.budgetDelete}?`)) {
    await api(`/api/budgets/${encodeURIComponent(d.budgetDelete)}`, { method: "DELETE" });
    await loadBudgets();
    renderBudgets();
  }
};

// ---------- Recurring charges ----------

const CADENCES = [  // [name, days between charges, fewest charges to believe it, how many a month]
  ["Weekly", 7, 4, 52 / 12],
  ["Every 2 weeks", 14, 4, 26 / 12],
  ["Monthly", 30.4, 3, 1],
  ["Every 3 months", 91, 3, 1 / 3],
  ["Yearly", 365, 2, 1 / 12],
];
const NEW_WITHIN_DAYS = 100;  // a series whose first charge is this recent is flagged as new

const daysBetween = (a, b) => (new Date(b + "T00:00:00") - new Date(a + "T00:00:00")) / 86400000;
const median = (xs) => { const s = [...xs].sort((a, b) => a - b), i = s.length >> 1; return s.length % 2 ? s[i] : (s[i - 1] + s[i]) / 2; };
const sameAmount = (a, b) => Math.abs(a - b) <= Math.max(0.5, 0.02 * Math.max(a, b));

// Is this run of charges (oldest first) on a schedule? Returns the series, or null.
function asSeries(charges) {
  if (charges.length < 2) return null;
  const gaps = charges.slice(1).map((c, i) => daysBetween(charges[i].date, c.date));
  const gap = median(gaps);
  const cadence = CADENCES.find(([, days]) => Math.abs(gap - days) <= days * 0.25);
  if (!cadence || charges.length < cadence[2]) return null;
  const [name, days, , perMonth] = cadence;
  // Most gaps must be close to the schedule (a missed or doubled charge is fine).
  if (gaps.filter((g) => Math.abs(g - days) <= Math.max(4, days * 0.3)).length < gaps.length * 0.75) return null;
  const amounts = charges.map((c) => c.amount);
  const typical = median(amounts);
  // Amounts must be in the same range, or repeat the same price most times (a subscription that
  // went up), or it's just a place you go often.
  const repeats = amounts.slice(1).filter((a, i) => sameAmount(a, amounts[i])).length;
  if (amounts.filter((a) => Math.abs(a - typical) <= typical * 0.35).length < amounts.length * 0.75 &&
    repeats < (amounts.length - 1) * 0.6) return null;
  // A yearly charge has only a couple of data points: insist on the same price.
  if (name === "Yearly" && !amounts.slice(-2).every((a) => sameAmount(a, amounts[amounts.length - 1]))) return null;
  const last = charges[charges.length - 1], first = charges[0];
  const today = ymd(new Date());
  if (daysBetween(last.date, today) > days * 1.5 + 7) return null;  // stopped
  // A bill whose amount changes most times (like a utility) "varies"; otherwise find the last time
  // the price changed, and flag it when that was recent.
  const varies = repeats < (amounts.length - 1) / 2;
  let changeAt = -1;
  for (let i = charges.length - 1; i > 0 && !varies; i--) if (!sameAmount(amounts[i], amounts[i - 1])) { changeAt = i; break; }
  const next = new Date(last.date + "T00:00:00");
  next.setDate(next.getDate() + Math.round(days));
  return {
    merchant: last.merchant, category: last.category, cadence: name, count: charges.length,
    first: first.date, last, next: ymd(next),
    perMonth: (varies ? median(amounts.slice(-3)) : last.amount) * perMonth,
    isNew: daysBetween(first.date, today) <= NEW_WITHIN_DAYS,
    priceChange: changeAt > 0 ? { was: amounts[changeAt - 1], on: charges[changeAt].date, recent: daysBetween(charges[changeAt].date, today) <= NEW_WITHIN_DAYS } : null,
    varies,
  };
}

function findRecurring() {
  const byMerchant = {};
  for (const t of transactions) {
    if (t.amount <= 0 || t.pending || !countsAsSpending(t)) continue;
    (byMerchant[(t.merchant || t.name).toLowerCase()] ??= []).push(t);
  }
  const found = [];
  for (const charges of Object.values(byMerchant)) {
    charges.sort((a, b) => (a.date < b.date ? -1 : 1));
    const whole = asSeries(charges);
    if (whole) { found.push(whole); continue; }
    // One merchant can bill several subscriptions (an app store, say): try each price on its own.
    const byPrice = {};
    for (const c of charges) (byPrice[c.amount.toFixed(2)] ??= []).push(c);
    for (const same of Object.values(byPrice)) { const s = asSeries(same); if (s) found.push(s); }
  }
  const flagged = (r) => (r.isNew || r.priceChange?.recent ? 1 : 0);
  return found.sort((a, b) => flagged(b) - flagged(a) || b.perMonth - a.perMonth);
}

function renderRecurring() {
  const list = findRecurring();
  const total = list.reduce((s, r) => s + r.perMonth, 0);
  const flagged = list.filter((r) => r.isNew).length, changed = list.filter((r) => r.priceChange?.recent).length;
  $("recurringSummary").innerHTML = `${list.length} found · about ${money(total)} a month` +
    (flagged ? ` · <span class="near">${flagged} new</span>` : "") + (changed ? ` · <span class="near">${changed} price ${changed > 1 ? "changes" : "change"}</span>` : "");
  const date = (d) => new Date(d + "T00:00:00").toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
  $("recurringRows").innerHTML = list.map((r) => `
    <tr>
      <td><span class="link" data-recurring="${escape(r.merchant)}">${escape(r.merchant)}</span>
        ${r.isNew ? `<span class="pill flag" title="First charged ${date(r.first)}">new</span>` : ""}
        ${r.priceChange ? `<span class="pill ${r.priceChange.recent ? "flag" : ""}" title="Was ${money(r.priceChange.was)} until ${date(r.priceChange.on)}">${r.last.amount > r.priceChange.was ? "up" : "down"} from ${money(r.priceChange.was)}${r.priceChange.recent ? "" : " in " + new Date(r.priceChange.on + "T00:00:00").toLocaleDateString(undefined, { month: "short", year: "numeric" })}</span>` : ""}
        ${r.varies ? '<span class="pill" title="The amount changes from charge to charge, like a utility bill">varies</span>' : ""}
        <div class="muted">${escape(r.category)}</div></td>
      <td>${r.cadence}<div class="muted">${r.count} charges since ${date(r.first)}</div></td>
      <td class="num">${money(r.last.amount)}<div class="muted">${date(r.last.date)}</div></td>
      <td class="date">${date(r.next)}</td>
      <td class="num">${money(r.perMonth)}</td>
    </tr>`).join("");
  $("recurringEmpty").hidden = list.length > 0;
}

$("recurringRows").onclick = (e) => {
  const merchant = e.target.dataset.recurring;
  if (!merchant) return;
  // Every charge from it: clear the sidebar's category, date and search filters.
  $("tableSearch").value = merchant;
  for (const id of ["search", "category", "month"]) $(id).value = "";
  $("range").value = "all";
  showRangeDates();
  showTxTab("list");
  goToDashboard();
  render();
  $("tableSearch").scrollIntoView({ behavior: "smooth", block: "center" });
};

for (const id of ["budgetsBox"]) {
  $(id).open = localStorage.getItem(id + "Open") !== "false";
  $(id).ontoggle = () => localStorage.setItem(id + "Open", $(id).open);
}
