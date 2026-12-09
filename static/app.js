// Budget frontend: loads every transaction once, then filters and charts in the browser.

const $ = (id) => document.getElementById(id);
let transactions = [];   // everything from the server
let accounts = {};       // account_id -> account
let balances = [];       // every sync's account balances, oldest first
let categoryColor = {};  // category -> hue, reassigned for the categories in view
let sort = { key: "date", dir: -1 };
const PAGE_SIZE = 50;
let page = 0;            // transactions table page, counted from 0
let pageKey = "";        // filters, table search and sort the page was picked under
// Accounts you unticked. Saved in the browser, so new accounts start ticked.
let hiddenAccounts = new Set(JSON.parse(localStorage.getItem("hiddenAccounts") || "[]"));
const charts = {};

// Hovering a label on a chart's category axis (a month, a category) shows the same tooltip as
// hovering its bar, and clicking the label does what clicking the bar does.
Chart.register({
  id: "labelHover",
  afterEvent(chart, args) {
    const { event } = args;
    if (event.type !== "mousemove" && event.type !== "click") return;
    const axis = chart.options.indexAxis === "y" ? chart.scales.y : chart.scales.x;
    if (!axis || axis.type !== "category") return;
    const inside = event.x >= axis.left && event.x <= axis.right && event.y >= axis.top && event.y <= axis.bottom;
    if (!inside) return;
    const index = Math.round(axis.getValueForPixel(axis.isHorizontal() ? event.x : event.y));
    const elements = chart.data.datasets
      .map((d, datasetIndex) => ({ datasetIndex, index }))
      .filter(({ datasetIndex }) => chart.isDatasetVisible(datasetIndex) && chart.data.datasets[datasetIndex].data[index]);
    if (!elements.length) return;
    chart.setActiveElements(elements);
    chart.tooltip.setActiveElements(elements, { x: event.x, y: event.y });
    args.changed = true;
    if (chart.options.onClick) event.native.target.style.cursor = "pointer";
    if (event.type === "click") chart.options.onClick?.(event, elements, chart);
  },
});

const money = (n) => n.toLocaleString(undefined, { style: "currency", currency: "USD" });
const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
const escape = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const ymd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

// Plaid: positive amount = money out. "spend" is what we chart.
// An offset (money back, moved to a spending category by a rule) lowers spending instead of counting as income.
const spend = (t) => (t.offset ? t.amount : Math.max(t.amount, 0));
const income = (t) => (t.offset ? 0 : Math.max(-t.amount, 0));
// Money moving between your own accounts, card payments and investing aren't spending or income,
// so each has its own "hide" checkbox.
const isCardPayment = (t) => t.subcategory === "Credit card payment";
const isInvestment = (t) => t.category === "Investments" || t.subcategory === "Investment and retirement funds";
const isTransfer = (t) => ["Transfer in", "Transfer out"].includes(t.category) && !isInvestment(t);
const HIDE = { hideTransfers: isTransfer, hideCardPayments: isCardPayment, hideInvestments: isInvestment };

// ---------- Loading ----------

async function api(path, options = {}) {
  const resp = await fetch(path, { headers: { "Content-Type": "application/json" }, ...options });
  const body = await resp.json();
  if (!resp.ok) throw new Error(body.detail || resp.statusText);
  return body;
}

async function load() {
  const [txns, accts, items, snaps] = await Promise.all([api("/api/transactions"), api("/api/accounts"), api("/api/items"), api("/api/balances"), loadRules(), loadBudgets(), loadMerchantRules()]);
  balances = snaps;
  accounts = Object.fromEntries(accts.map((a) => [a.id, a]));
  transactions = txns.map((t) => ({ ...t, accountName: accountLabel(accounts[t.account_id]) || t.institution || "" }));
  matchInvestmentTransfers();
  relabel();
  netVests();
  cardCredits();
  applyOverrides();
  applyRules();
  renderBanks(items, accts);
  renderRules();
  renderMerchantRules();
  fillCategories();
  fillSelect($("month"), "Pick a month", [...new Set(transactions.map((t) => monthOf(t.date)))].sort().reverse()
    .map((m) => [m, new Date(m + "-01T00:00:00").toLocaleDateString(undefined, { month: "short", year: "numeric" })]));
  if (!load.done) applyFilterState(new URLSearchParams(location.search));  // first load: filters from the address
  load.done = true;
  render();
  if (/^#(investments|taxes|settings\/taxes)/.test(location.hash)) showInvestments();
}

// ---------- Back button ----------
// The filters live in the address (e.g. ?range=3m&category=Travel), so Back and Forward step
// through what you looked at, and a bookmark reopens the same view.
const TEXT_FILTERS = ["search", "range", "month", "from", "to", "category", "kind", "min", "max"];
const TYPED_FILTERS = ["search", "min", "max"];  // typing replaces the last step instead of adding one per key

function filterState() {
  const p = new URLSearchParams();
  for (const id of TEXT_FILTERS) {
    const v = $(id).value;
    if (!v || (id === "range" && v === "1y") || ((id === "from" || id === "to") && $("range").value !== "custom")) continue;
    p.set(id, v);
  }
  for (const id of Object.keys(HIDE)) if (!$(id).checked) p.set(id, "off");
  return p;
}

function applyFilterState(p) {
  for (const id of TEXT_FILTERS) $(id).value = p.get(id) || (id === "range" ? "1y" : "");
  for (const id of Object.keys(HIDE)) $(id).checked = p.get(id) !== "off";
  showRangeDates();
}

function saveFilterState() {
  const p = filterState(), url = p.toString() ? "?" + p : location.pathname;
  if (leavingPage) {  // coming to the dashboard from another page: one step, so Back returns there
    leavingPage = false;
    return history.pushState({ filters: true }, "", url);
  }
  if (url === location.search || (url === location.pathname && !location.search)) return;
  const was = new URLSearchParams(location.search);
  const onlyTyping = [...new Set([...p.keys(), ...was.keys()])].every((k) => TYPED_FILTERS.includes(k) || p.get(k) === was.get(k));
  history[onlyTyping ? "replaceState" : "pushState"]({ filters: true }, "", url + location.hash);
}

window.addEventListener("popstate", () => {
  applyFilterState(new URLSearchParams(location.search));
  showPage();  // Back may also cross pages
  render();
});

// Plaid sometimes guesses a bank deposit from a brokerage is income (e.g. a brokerage withdrawal
// landing in savings as "Contractor"). If a bank transaction has the exact opposite amount of an
// investment-account deposit or withdrawal within 5 days, it's the same money moving: mark it so.
function matchInvestmentTransfers() {
  const isInvestAccount = (t) => accounts[t.account_id]?.type === "investment";
  const moves = transactions.filter((t) => isInvestAccount(t) && ["Withdrawal", "Deposit"].includes(t.subcategory));
  const days = (a, b) => Math.abs(new Date(a) - new Date(b)) / 86400000;
  for (const t of transactions) {
    if (isInvestAccount(t) || isInvestment(t)) continue;
    if (moves.some((m) => Math.abs(t.amount + m.amount) < 0.005 && days(t.date, m.date) <= 5)) {
      t.category = t.amount < 0 ? "Transfer in" : "Transfer out";
      t.subcategory = "Investment and retirement funds";
    }
  }
}

// A vest is reported with every share that vested, but Schwab sells some to cover tax and moves
// the rest into your brokerage account a few days later. Count only the shares you keep, at the vest price.
function netVests() {
  const days = (a, b) => Math.abs(new Date(a) - new Date(b)) / 86400000;
  for (const t of transactions.filter((t) => t.subcategory === "Stock vesting")) {
    const kept = transactions.find((k) => k.id !== t.id && k.merchant === t.merchant && k.amount === 0 &&
      k.quantity > 0 && k.quantity < t.quantity && days(k.date, t.date) <= 5);
    t.grossAmount = t.amount;  // every share that vested, at the vest price: the pre-tax value
    if (kept) t.amount = Math.round(t.amount * kept.quantity / t.quantity * 100) / 100;
  }
}

// Card perks and statement credits (Resy, dining, "STATEMENT CREDIT") come back labeled as transfers.
// They're money off spending, so move each into a spending category, where it lowers that spending:
// dining credits to Restaurant; others to the category of the closest charge on the same card in the
// 60 days before that's at least as large, or "Statement credits" if there's none.
function cardCredits() {
  const days = (a, b) => (new Date(a) - new Date(b)) / 86400000;
  const isCard = (t) => accounts[t.account_id]?.subtype === "credit card";
  for (const t of transactions) {
    if (!isCard(t) || t.amount >= 0 || t.subcategory !== "Other transfer in") continue;
    if (/RESY|DINING/i.test(t.name)) {
      Object.assign(t, { category: "Food and drink", subcategory: "Restaurant" });
      continue;
    }
    const charge = transactions
      .filter((c) => c.account_id === t.account_id && c.amount >= -t.amount && !isTransfer(c) && !isCardPayment(c) &&
        days(t.date, c.date) >= 0 && days(t.date, c.date) <= 60)
      .sort((a, b) => a.amount - b.amount)[0];
    Object.assign(t, charge ? { category: charge.category, subcategory: charge.subcategory }
      : { category: "Statement credits", subcategory: null });
  }
}

// A category you picked by hand beats everything automatic. Rules still apply on top.
// Other transactions from the same merchant get the same category, so the next one is right too,
// unless you picked one for it yourself. Venmo, Zelle and other transfers are too varied to copy.
function applyOverrides() {
  const picked = {};  // merchant -> your most recent pick
  const byDate = [...transactions].sort((a, b) => (a.date < b.date ? -1 : 1));
  for (const t of byDate) if (t.category_override) picked[t.merchant.toLowerCase()] = { ...t.category_override, from: t.date };
  for (const t of transactions) {
    if (t.category_override) { Object.assign(t, t.category_override, { overridden: true }); continue; }
    const rule = merchantRuleFor(t);  // your merchant categories (merchants.js)
    if (rule) { Object.assign(t, { category: rule.category, subcategory: rule.subcategory || "", merchantRule: rule.match }); continue; }
    const pick = picked[t.merchant.toLowerCase()];
    if (pick && !["Transfer in", "Transfer out"].includes(t.category))
      Object.assign(t, { category: pick.category, subcategory: pick.subcategory, learnedFrom: pick.from });
  }
}

// What a transaction adds to savings: money in is positive.
const savedAmount = (t) => -t.plaid.amount;
// Savings counts everyday accounts (not money moving between your own), 401(k) contributions and vests.
const OWN_MOVES = ["Credit card payment", "Investment and retirement funds", "Account transfer", "Savings"];
const countsAsSaving = (t) => (["checking", "savings", "credit card"].includes(accounts[t.account_id]?.subtype) &&
  !OWN_MOVES.includes(t.plaid.subcategory)) || t.subcategory === "Retirement contribution" || t.subcategory === "Stock vesting";

// Fixes for things Plaid labels wrong, applied before rules (so every chart, including savings, sees them).
// Your own list lives in static/my-relabels.js, which isn't in git (see my-relabels.example.js).
const RELABELS = window.MY_RELABELS || [];

function relabel() {
  for (const t of transactions) {
    const fix = RELABELS.find((r) => t.name.toUpperCase().includes(r.text) && (r.amount == null || t.amount === r.amount));
    if (fix) Object.assign(t, { category: fix.category, subcategory: fix.subcategory });
    // Insurance payouts are income, not a refund of the insurance bill.
    else if (t.amount < 0 && t.subcategory === "Insurance") Object.assign(t, { category: "Income", subcategory: "Insurance payout" });
  }
}

function accountLabel(a) {
  return a ? `${a.institution ? a.institution + " · " : ""}${accountName(a)}` : "";
}

function accountName(a) {
  return `${a.name}${a.mask ? " ••" + a.mask : ""}`;
}

function fillSelect(select, allLabel, options) {
  const current = select.value;
  select.innerHTML = `<option value="">${allLabel}</option>` + options
    .map((o) => (Array.isArray(o) ? o : [o, o]))
    .map(([value, label]) => `<option value="${escape(value)}">${escape(label)}</option>`).join("");
  select.value = current;
}

// One picker for both: each category, then its subcategories indented under it.
// A category's value is its name; a subcategory's is "Category|Subcategory" ("Other" for none).
const subOf = (t) => t.subcategory || "Other";
function fillCategories() {
  const select = $("category"), current = select.value, subs = {};
  for (const t of transactions) (subs[t.category] ??= new Set()).add(subOf(t));
  const option = (value, label) => `<option value="${escape(value)}">${label}</option>`;
  select.innerHTML = option("", "All categories") + Object.keys(subs).sort().map((c) => option(c, escape(c)) +
    [...subs[c]].sort().map((sub) => option(c + "|" + sub, "&nbsp;&nbsp;&nbsp;&nbsp;" + escape(sub))).join("")).join("");
  select.value = current;
}

function assignCategoryColors(rows) {
  // Every time the filters change, the categories still in view get hues
  // equally spaced around the color wheel.
  const all = [...new Set(rows.map((t) => t.category))].sort();
  // Walk the N equal slots with a big stride, so categories next to each other in a
  // list or a stacked bar don't land on neighbouring hues.
  const n = all.length, gcd = (a, b) => (b ? gcd(b, a % b) : a);
  let stride = Math.max(1, Math.round(n * 0.38));
  while (gcd(stride, n) !== 1) stride++;
  categoryColor = Object.fromEntries(all.map((c, i) => [c, Math.round((((i * stride) % n) * 360) / n)]));
}

// shade > 0 gives lighter versions of the same hue, for subcategories.
const colorOf = (category, shade = 0) => {
  const hue = categoryColor[category];
  if (hue === undefined) return css("--other");
  const dark = matchMedia("(prefers-color-scheme: dark)").matches;
  return `hsl(${hue} 32% ${(dark ? 56 : 52) + shade}%)`;  // muted, easy on the eyes
};

function renderBanks(items, accts) {
  // Always the same order: banks by name, accounts by type then name.
  const byText = (f) => (a, b) => f(a).localeCompare(f(b));
  items = [...items].sort(byText((i) => (i.institution || "") + i.id));
  accts = [...accts].sort(byText((a) => `${a.type} ${a.name} ${a.mask} ${a.id}`));
  const countByAccount = {};
  for (const t of transactions) countByAccount[t.account_id] = (countByAccount[t.account_id] || 0) + 1;
  $("banks").innerHTML = items.map((i) => {
    const mine = accts.filter((a) => a.item_id === i.id);
    const shown = mine.filter((a) => !hiddenAccounts.has(a.id)).length;
    return `
    <div class="card bank">
      <div class="bank-head">
        <label><input type="checkbox" data-bank="${escape(i.id)}" ${shown === mine.length ? "checked" : ""}
          ${shown && shown < mine.length ? "data-partial" : ""}> <strong>${escape(i.institution || "Bank")}</strong></label>
        <span class="muted">${i.last_synced ? "synced " + escape(i.last_synced.replace("T", " ")) : "not synced yet"}</span>
        ${i.last_error ? `<span class="err" title="${escape(i.last_error)}">sync failed</span>` : ""}
        ${i.needs_investments_consent ? `<button class="invest" data-invest="${escape(i.id)}" title="Approve sharing 401(k) and brokerage activity with Plaid">Add investment data</button>` : ""}
        <button title="Disconnect this bank" data-remove="${escape(i.id)}">✕</button>
      </div>
      <div class="bank-accounts">
        ${mine.map((a) => `<label><input type="checkbox" data-account="${escape(a.id)}" ${hiddenAccounts.has(a.id) ? "" : "checked"}>
          ${escape(accountName(a))} <span class="muted">${escape(a.subtype || a.type || "")} · ${countByAccount[a.id] || "no"} transactions</span></label>`).join("")}
      </div>
    </div>`;
  }).join("");
  document.querySelectorAll("[data-partial]").forEach((box) => (box.indeterminate = true));
  if (!items.length) $("banks").innerHTML = `<span class="muted">No banks connected yet. Click "Connect a bank" to start.</span>`;
  showBanksSummary();
}

function showBanksSummary() {
  const all = Object.values(accounts), banks = new Set(all.map((a) => a.item_id)).size;
  const used = all.filter((a) => !hiddenAccounts.has(a.id)).length;
  $("banksSummary").textContent = `${banks} banks · using ${used} of ${all.length} accounts`;
}

// Update the tick boxes in place, so the bank boxes never move.
function syncBankCheckboxes() {
  showBanksSummary();
  document.querySelectorAll("[data-account]").forEach((box) => (box.checked = !hiddenAccounts.has(box.dataset.account)));
  document.querySelectorAll("[data-bank]").forEach((box) => {
    const mine = Object.values(accounts).filter((a) => a.item_id === box.dataset.bank);
    const shown = mine.filter((a) => !hiddenAccounts.has(a.id)).length;
    box.checked = shown === mine.length;
    box.indeterminate = shown > 0 && shown < mine.length;
  });
}

function setAccountsShown(ids, shown) {
  ids.forEach((id) => (shown ? hiddenAccounts.delete(id) : hiddenAccounts.add(id)));
  localStorage.setItem("hiddenAccounts", JSON.stringify([...hiddenAccounts]));
}

// ---------- Filtering ----------

function dateRange() {
  const now = new Date(), y = now.getFullYear(), m = now.getMonth();
  const monthsAgo = (n) => ymd(new Date(y, m - n + 1, 1));
  switch ($("range").value) {
    case "1y": return [ymd(new Date(y - 1, m, 1)), ymd(now)];  // whole months, so no partial first month
    case "month": return [ymd(new Date(y, m, 1)), ""];
    case "lastmonth": return [ymd(new Date(y, m - 1, 1)), ymd(new Date(y, m, 0))];
    case "3m": return [monthsAgo(3), ""];
    case "6m": return [monthsAgo(6), ""];
    case "ytd": return [ymd(new Date(y, 0, 1)), ""];
    case "custom": return [$("from").value, $("to").value];
    default: return ["", ""];
  }
}

function filtered({ keepTransfers = false } = {}) {
  const [from, to] = dateRange();
  const q = $("search").value.trim().toLowerCase();
  const [cat, sub] = $("category").value.split("|"), kind = $("kind").value;
  const min = $("min").value === "" ? null : +$("min").value;
  const max = $("max").value === "" ? null : +$("max").value;
  const hidden = keepTransfers ? [] : Object.keys(HIDE).filter((id) => $(id).checked).map((id) => HIDE[id]);
  return transactions.filter((t) =>
    (!from || t.date >= from) && (!to || t.date <= to) &&
    (!q || t.merchant.toLowerCase().includes(q) || t.name.toLowerCase().includes(q)) &&
    (!cat || t.category === cat) && (!sub || subOf(t) === sub) && !hiddenAccounts.has(t.account_id) &&
    (kind !== "out" || t.amount > 0) && (kind !== "in" || t.amount < 0) &&
    (min === null || Math.abs(t.amount) >= min) && (max === null || Math.abs(t.amount) <= max) &&
    !hidden.some((isHidden) => isHidden(t)));
}

// ---------- Rendering ----------

function render() {
  saveFilterState();
  const rows = filtered();
  assignCategoryColors(rows);
  renderBudgets();
  renderCompare();
  renderRecurring();
  renderTiles(rows);
  renderNetWorth();
  renderCharts(rows);
  renderTable(rows);
}

function monthsSpanned(rows) {
  if (!rows.length) return 1;
  const dates = rows.map((t) => t.date).sort();
  const [a, b] = [dates[0], dates[dates.length - 1]];
  return (+b.slice(0, 4) - +a.slice(0, 4)) * 12 + (+b.slice(5, 7) - +a.slice(5, 7)) + 1;
}

function renderTiles(rows) {
  const spent = rows.reduce((s, t) => s + spend(t), 0);
  const earned = rows.reduce((s, t) => s + income(t), 0);
  const tiles = [
    ["Spent", money(spent)],
    ["Income", money(earned)],
    ["Net", money(earned - spent)],
    ["Average spent per month", money(spent / monthsSpanned(rows))],
    ["Transactions", rows.length.toLocaleString()],
  ];
  $("tiles").innerHTML = tiles.map(([label, value]) =>
    `<div class="card tile"><div class="label">${label}</div><div class="value">${value}</div></div>`).join("");
}

// Charts group by calendar month: "YYYY-MM".
const monthOf = (date) => date.slice(0, 7);

// Every month from the first row to the last, including empty ones.
function allMonths(rows) {
  if (!rows.length) return [];
  const months = rows.map((t) => monthOf(t.date)).sort();
  const out = [];
  const d = new Date(months[0] + "-01T00:00:00");
  while (monthOf(ymd(d)) <= months[months.length - 1]) {
    out.push(monthOf(ymd(d)));
    d.setMonth(d.getMonth() + 1);
  }
  return out;
}

function monthLabel(m) {
  return new Date(m + "-01T00:00:00").toLocaleDateString(undefined, { month: "short", year: "numeric" });
}

function sumBy(rows, keyFn, value = spend) {
  const out = {};
  for (const t of rows) if (value(t)) out[keyFn(t)] = (out[keyFn(t)] || 0) + value(t);
  return out;
}

function renderCharts(rows) {
  Chart.defaults.color = css("--text-2");
  Chart.defaults.borderColor = css("--grid");
  Chart.defaults.font.family = getComputedStyle(document.body).fontFamily;
  const spending = rows.filter((t) => t.amount > 0 || t.offset);

  // Income, spending and net per month.
  const buckets = allMonths(rows);
  const spentBy = {}, earnedBy = {};
  for (const t of rows) {
    const b = monthOf(t.date);
    spentBy[b] = (spentBy[b] || 0) + spend(t);
    earnedBy[b] = (earnedBy[b] || 0) + income(t);
  }
  draw("overTime", {
    type: "bar",
    data: {
      labels: buckets.map((b) => monthLabel(b)),
      datasets: [
        // One column per period: income up, spending down, net as a yellow marker.
        { label: "Income", data: buckets.map((b) => earnedBy[b] || 0), backgroundColor: css("--flow-in"), stack: "flow" },
        { label: "Spent", data: buckets.map((b) => -(spentBy[b] || 0)), backgroundColor: css("--spent"), stack: "flow", borderSkipped: "start" },
        {
          type: "line", label: "Net", stack: "net", order: -1, showLine: false,
          data: buckets.map((b) => (earnedBy[b] || 0) - (spentBy[b] || 0)),
          pointStyle: "rectRot", pointRadius: 6, pointHoverRadius: 8,
          backgroundColor: css("--net"), borderColor: css("--surface"), pointBorderWidth: 2,
        },
      ],
    },
    options: {
      interaction: { mode: "index", intersect: false },
      ...monthClicks(buckets),
      scales: { x: { stacked: true }, y: { stacked: true } },
      plugins: {
        legend: { display: true, position: "bottom", labels: { boxWidth: 10, boxHeight: 10 } },
        tooltip: { callbacks: { label: (c) => `${c.dataset.label}: ${c.dataset.label === "Spent" ? money(-c.parsed.y) : money(c.parsed.y)}` } },
      },
    },
  });

  // Cumulative savings: running total of
  //  - everything in and out of checking, savings and credit cards, as the bank reported it
  //    (rules and Hide boxes don't apply), except money moving between your own accounts,
  //  - 401(k) contributions,
  //  - stock vests, counting only the shares you keep after shares are sold to cover tax.
  // Paying a card or sending cash to a brokerage isn't saving or spending: the card charges themselves count.
  const inView = filtered({ keepTransfers: true });
  const saved = inView.filter(countsAsSaving);
  const netBy = {};
  for (const t of saved) { const b = monthOf(t.date); netBy[b] = (netBy[b] || 0) + savedAmount(t); }
  const cashBuckets = allMonths(saved);
  let running = 0;
  draw("savings", {
    type: "line",
    data: {
      labels: cashBuckets.map((b) => monthLabel(b)),
      datasets: [{
        label: "Saved so far", data: cashBuckets.map((b) => (running += netBy[b] || 0)),
        borderColor: css("--savings"), backgroundColor: css("--savings") + "22", fill: true,
        borderWidth: 2, pointRadius: 3, pointHoverRadius: 6, pointBorderColor: css("--surface"), pointBorderWidth: 2,
        order: 0,
      }, {
        // Each month's net saved, under the running total: green when you saved, red when you didn't.
        type: "bar", label: "Saved that month", order: 1,
        data: cashBuckets.map((b) => netBy[b] || 0),
        backgroundColor: cashBuckets.map((b) => ((netBy[b] || 0) >= 0 ? css("--flow-in") : css("--spent")) + "cc"),
      }],
    },
    options: {
      interaction: { mode: "index", intersect: false },
      ...monthClicks(cashBuckets),
      scales: { y: { beginAtZero: true } },
      plugins: { legend: { display: true, position: "bottom", labels: { boxWidth: 10, boxHeight: 10 } } },
    },
  });

  // By category
  categoryBars("byCategory", spending, spend);
  categoryBars("incomeByCategory", rows.filter((t) => income(t) > 0), income);

  // Categories by month, stacked. Months always, so the trend reads the same at any range.
  const months = allMonths(spending);
  // The 8 biggest categories in view get their own segment, the rest fold into "Other".
  const shown = Object.entries(sumBy(spending, (t) => t.category)).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([c]) => c);
  const groupOf = (t) => (shown.includes(t.category) ? t.category : "Other");
  const datasets = [...shown, "Other"].map((cat) => {
    const totals = sumBy(spending.filter((t) => groupOf(t) === cat), (t) => monthOf(t.date));
    return {
      label: cat,
      data: months.map((m) => totals[m] || 0),
      backgroundColor: cat === "Other" ? css("--other") : colorOf(cat),
      borderColor: css("--surface"),
      borderWidth: { top: 2 },
      borderRadius: 0,
    };
  }).filter((d) => d.data.some((v) => v));
  draw("categoryTrend", {
    type: "bar",
    data: { labels: months.map((m) => monthLabel(m)), datasets },
    options: {
      ...monthClicks(months),
      scales: { x: { stacked: true }, y: { stacked: true } },
      plugins: { legend: { display: true, position: "bottom", labels: { boxWidth: 10, boxHeight: 10 } } },
    },
  });

  // Top subcategories, each colored by its category.
  const key = (t) => `${t.category}|${t.subcategory || "Other"}`;
  const bySub = Object.entries(sumBy(spending, key)).sort((a, b) => b[1] - a[1]).slice(0, 10);
  const subLabel = ([k]) => k.split("|")[1];
  draw("bySubcategory", horizontalBar(bySub.map((e) => [subLabel(e), e[1]]),
    (_label, i) => { $("category").value = bySub[i][0]; render(); },
    bySub.map(([k]) => colorOf(k.split("|")[0]))));
}

// One bar per category, split into its subcategories (biggest first, getting lighter).
// value is spend or income. Clicking a bar filters to that category.
// Clicking a month's bar or label in a monthly chart filters to that whole month.
function monthClicks(months) {
  return {
    onClick: (_e, els) => {
      if (!els.length) return;
      $("month").value = months[els[0].index];
      $("month").oninput();
    },
    onHover: (e, els) => (e.native.target.style.cursor = els.length ? "pointer" : "default"),
  };
}

function categoryBars(id, rows, value) {
  // A category that nets out to zero or less (only credits) has nothing to draw.
  const byCat = Object.entries(sumBy(rows, (t) => t.category, value)).filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]);
  // Subcategories that net negative (more credits than spending) aren't drawn. Their credits still
  // count: the other slices shrink in proportion so the bar's length is the category's real total.
  const subs = {};     // category -> [[subcategory, amount], ...] biggest first, positive only
  const credits = {};  // category -> total of its negative subcategories
  const scale = {};    // category -> how much to shrink the drawn slices
  for (const [cat, total] of byCat) {
    const all = Object.entries(sumBy(rows.filter((t) => t.category === cat), (t) => t.subcategory || "Other", value));
    subs[cat] = all.filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]);
    credits[cat] = all.filter(([, v]) => v < 0).reduce((sum, [, v]) => sum + v, 0);
    const drawn = subs[cat].reduce((sum, [, v]) => sum + v, 0);
    scale[cat] = drawn > 0 ? Math.max(0, total) / drawn : 0;
  }
  const most = Math.max(0, ...byCat.map(([c]) => subs[c].length));
  const shadeStep = Math.min(6, 28 / Math.max(1, most - 1));
  const segments = Array.from({ length: most }, (_, k) => ({
    label: `part ${k + 1}`,
    data: byCat.map(([c]) => (subs[c][k]?.[1] || 0) * scale[c]),
    backgroundColor: byCat.map(([c]) => colorOf(c, k * shadeStep)),
    borderColor: css("--surface"), borderWidth: { right: 1 }, borderRadius: 0, borderSkipped: false,
  }));
  draw(id, {
    type: "bar",
    data: { labels: byCat.map(([c]) => c), datasets: segments },
    options: {
      indexAxis: "y",
      scales: { x: { stacked: true }, y: { stacked: true, grid: { display: false } } },
      onClick: (_e, els, chart) => { if (els.length) { $("category").value = chart.data.labels[els[0].index]; render(); } },
      onHover: (e, els) => (e.native.target.style.cursor = els.length ? "pointer" : "default"),
      plugins: {
        tooltip: {
          filter: (item) => item.raw > 0,
          callbacks: {
            title: (items) => `${items[0].label}: ${money(byCat[items[0].dataIndex][1])}`,
            label: (c) => `${subs[c.label][c.datasetIndex][0]}: ${money(subs[c.label][c.datasetIndex][1])}`,
            footer: (items) => (credits[items[0].label] ? `Credits in other subcategories: ${money(credits[items[0].label])}` : ""),
          },
        },
      },
    },
  });

}

function horizontalBar(entries, onClick, colors) {
  return {
    type: "bar",
    data: {
      labels: entries.map(([k]) => k),
      datasets: [{ label: "Spent", data: entries.map(([, v]) => v), backgroundColor: colors || css("--accent") }],
    },
    options: {
      indexAxis: "y",
      scales: { x: { ticks: { callback: (v) => "$" + v.toLocaleString() } }, y: { grid: { display: false } } },
      onClick: (_e, els, chart) => els.length && onClick(chart.data.labels[els[0].index], els[0].index),
      onHover: (e, els) => (e.native.target.style.cursor = els.length ? "pointer" : "default"),
    },
  };
}

// ---------- Net worth ----------
// What you own minus what you owe, across every connected account. Filters and checkboxes don't apply.
// Card and loan balances are what you owe, so they count against you.
const NET_WORTH_GROUPS = { depository: "Cash", investment: "Investments", credit: "Cards and loans", loan: "Cards and loans" };

function netWorthOf(snapshot) {
  const byGroup = { Cash: 0, Investments: 0, "Cards and loans": 0 };
  for (const [id, balance] of Object.entries(snapshot.accounts)) {
    const a = accounts[id];
    if (!a || balance == null) continue;
    const group = NET_WORTH_GROUPS[a.type] || "Investments";
    byGroup[group] += group === "Cards and loans" ? -balance : balance;
  }
  return { byGroup, total: Object.values(byGroup).reduce((x, y) => x + y, 0) };
}

function renderNetWorth() {
  if (!balances.length) { $("netWorthTotal").textContent = "Sync to start tracking"; return; }
  // Several syncs a day are all kept; the chart shows the last one of each day.
  const lastOfDay = Object.values(Object.fromEntries(balances.map((s) => [s.date, s])));
  const history = lastOfDay.map((s) => ({ date: s.date, ...netWorthOf(s) }));
  const now = history.at(-1);
  $("netWorthTotal").textContent = money(now.total);
  $("netWorthParts").textContent = Object.entries(now.byGroup).map(([g, v]) => `${g} ${money(v)}`).join(" · ") +
    ` · since ${new Date(history[0].date + "T00:00:00").toLocaleDateString()}`;
  draw("netWorth", {
    type: "line",
    data: {
      labels: history.map((h) => new Date(h.date + "T00:00:00").toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" })),
      datasets: [{
        label: "Net worth", data: history.map((h) => h.total),
        borderColor: css("--savings"), backgroundColor: css("--savings") + "22", fill: true,
        borderWidth: 2, pointRadius: 3, pointHoverRadius: 6,
      }],
    },
    options: { scales: { y: { beginAtZero: false } } },
  });
}

function draw(id, config) {
  charts[id]?.destroy();
  const valueAxis = config.options?.indexAxis === "y" ? "x" : "y";
  config.data.datasets.forEach((d) => Object.assign(d, { borderRadius: 4, maxBarThickness: 36 }, d));
  config.options = {
    maintainAspectRatio: false,
    animation: false,
    ...config.options,
    plugins: {
      legend: { display: false },
      tooltip: { callbacks: { label: (c) => `${c.dataset.label}: ${money(c.parsed[valueAxis])}` } },
      ...config.options?.plugins,
    },
    scales: {
      ...config.options?.scales,
      [valueAxis]: { beginAtZero: true, ticks: { callback: (v) => (v < 0 ? "-$" : "$") + Math.abs(v).toLocaleString() }, ...config.options?.scales?.[valueAxis] },
      [valueAxis === "y" ? "x" : "y"]: { grid: { display: false }, ...config.options?.scales?.[valueAxis === "y" ? "x" : "y"] },
    },
  };
  charts[id] = new Chart($(id), config);
}

// Plaid times are UTC; show them in your time zone.
function localTime(iso, mode) {
  const d = new Date(iso);
  return mode === "sort" ? d.toTimeString().slice(0, 8) : d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
}

// The table's rows, all pages: the filtered rows, sorted, then narrowed by the search above the
// table (which leaves the charts and tiles alone).
function tableRows(rows) {
  const { key, dir } = sort;
  const value = (t) => (key === "amount" ? t.amount : key === "date" ? t.date + (t.datetime ? localTime(t.datetime, "sort") : "") : String(t[key] ?? "").toLowerCase());
  rows = [...rows].sort((a, b) => (value(a) > value(b) ? 1 : value(a) < value(b) ? -1 : 0) * dir);
  const q = $("tableSearch").value.trim().toLowerCase();
  if (q) rows = rows.filter((t) => [t.merchant, t.name, t.category, t.subcategory, t.accountName, money(Math.abs(t.amount)), Math.abs(t.amount).toFixed(2)]
    .some((v) => String(v ?? "").toLowerCase().includes(q)));
  return rows;
}

// Download every row the table lists (all pages) as a spreadsheet.
// Amount: money out is negative, money in positive, as most banks export it.
function exportCsv() {
  const cell = (v) => (/[",\n]/.test(String(v ?? "")) ? `"${String(v).replace(/"/g, '""')}"` : String(v ?? ""));
  const header = ["Date", "Time", "Merchant", "Description", "Category", "Subcategory", "Account", "Amount", "Bank amount", "Rule", "Pending"];
  const lines = tableRows(filtered()).map((t) => [
    t.date, t.datetime ? localTime(t.datetime, "sort") : "", t.merchant, t.name, t.category, t.subcategory || "", t.accountName,
    (-t.amount).toFixed(2), t.rule ? (-t.plaid.amount).toFixed(2) : "", t.rule || "", t.pending ? "yes" : "",
  ].map(cell).join(","));
  const blob = new Blob([[header.join(","), ...lines].join("\r\n") + "\r\n"], { type: "text/csv" });
  const a = Object.assign(document.createElement("a"), { href: URL.createObjectURL(blob), download: `transactions-${ymd(new Date())}.csv` });
  a.click();
  URL.revokeObjectURL(a.href);
}

function renderTable(rows) {
  const { key, dir } = sort;
  rows = tableRows(rows);
  const q = $("tableSearch").value.trim().toLowerCase();
  // Back to the first page when what's listed changes; stay put when a row is edited.
  const listKey = filterState() + "|" + q + "|" + key + dir;
  if (listKey !== pageKey) { page = 0; pageKey = listKey; }
  const pages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
  page = Math.min(page, pages - 1);
  const start = page * PAGE_SIZE;
  $("rows").innerHTML = rows.slice(start, start + PAGE_SIZE).map((t) => `
    <tr>
      <td class="date">${t.date}${t.datetime ? `<div class="muted">${localTime(t.datetime)}</div>` : ""}</td>
      <td><span class="link" data-merchant="${escape(t.merchant)}">${escape(t.merchant)}</span>
        ${t.merchant !== t.name ? `<div class="muted">${escape(t.name)}</div>` : ""}
        ${t.pending ? '<span class="pill">pending</span>' : ""}</td>
      <td><span class="dot" style="background:${colorOf(t.category)}"></span><span class="link" data-category="${escape(t.category)}">${escape(t.category)}</span>
        <button class="edit" data-edit-category="${escape(t.id)}" title="Change this transaction's category">✎</button>
        ${t.subcategory ? `<div class="muted">${escape(t.subcategory)}</div>` : ""}
        ${t.overridden ? '<span class="pill" title="You picked this category">edited</span>' : ""}
        ${t.merchantRule ? `<span class="pill" title="Your merchant rule: anything with &quot;${escape(t.merchantRule)}&quot; goes here">rule</span>` : ""}
        ${t.learnedFrom ? `<span class="pill" title="Same category you picked for ${escape(t.merchant)} on ${t.learnedFrom}">auto</span>` : ""}</td>
      <td class="muted">${escape(t.accountName)}</td>
      <td class="num ${t.amount < 0 ? "in" : ""}">${t.amount < 0 ? "+" + money(-t.amount) : money(t.amount)}
        ${t.rule ? `<div class="muted" title="Changed by the rule '${escape(t.rule)}'"><s>${t.plaid.amount < 0 ? "+" + money(-t.plaid.amount) : money(t.plaid.amount)}</s> · ${escape(t.rule)}</div>` : ""}</td>
    </tr>`).join("");
  $("count").textContent = rows.length > PAGE_SIZE ? `${start + 1}–${Math.min(start + PAGE_SIZE, rows.length)} of ${rows.length}` : `${rows.length} shown`;
  for (const pager of document.querySelectorAll(".pager:not(.tpager)")) {
    pager.hidden = pages <= 1;
    pager.querySelector(".pageInfo").textContent = `Page ${page + 1} of ${pages}`;
    pager.querySelector('[data-page="-1"]').disabled = page === 0;
    pager.querySelector('[data-page="1"]').disabled = page >= pages - 1;
  }
  $("empty").hidden = rows.length > 0;
  $("empty").textContent = transactions.length ? (q ? "No transactions match this search." : "No transactions match these filters.") : "No transactions yet. Connect a bank, then click Sync now.";
  document.querySelectorAll("th[data-sort]").forEach((th) => {
    th.textContent = th.textContent.replace(/ [▲▼]$/, "") + (th.dataset.sort === key ? (dir > 0 ? " ▲" : " ▼") : "");
  });
}

// ---------- Actions ----------

// Swap the category cell for a picker of every category and subcategory in your data, with a
// box to make it a merchant rule (merchants.js) so every transaction from that merchant follows.
function editCategory(button) {
  const t = transactions.find((x) => x.id === button.dataset.editCategory);
  const box = document.createElement("div");
  box.className = "category-edit";
  box.innerHTML = `<select><option value="">Choose a category…</option>` +
    (t.category_override ? `<option value="reset">Back to the bank's category</option>` : "") +
    categoryOptions() + `<option value="new">New category…</option></select>
    <label class="muted"><input type="checkbox"> Every ${escape(t.merchant)} transaction, now and later</label>`;
  const [select, every] = box.querySelectorAll("select, input");
  button.closest("td").replaceChildren(box);
  select.focus();
  // Leaving the picker (but not for its own checkbox) puts the cell back.
  box.addEventListener("focusout", (e) => { if (!box.contains(e.relatedTarget)) setTimeout(() => box.isConnected && !box.contains(document.activeElement) && render()); });
  select.onchange = async () => {
    let [category, subcategory] = select.value.split("|");
    if (select.value === "new") {
      const picked = askNewCategory();
      if (!picked) return render();
      [category, subcategory] = picked;
    }
    if (every.checked && select.value !== "reset") {
      // A category picked by hand beats a rule, so drop this one's pick and let the rule cover it.
      if (t.category_override) await api(`/api/transactions/${t.id}/category`, { method: "PUT", body: "{}" });
      return saveMerchantRule({ id: crypto.randomUUID(), match: t.merchant, category, subcategory: subcategory || null });
    }
    const body = select.value === "reset" ? {} : { category, subcategory: subcategory || null };
    await api(`/api/transactions/${t.id}/category`, { method: "PUT", body: JSON.stringify(body) });
    await load();
  };
}

function setStatus(text) { $("status").textContent = text; }

async function syncNow() {
  $("sync").disabled = true;
  setStatus("Syncing…");
  try {
    const results = await api("/api/sync", { method: "POST" });
    const errors = Object.entries(results).filter(([, r]) => r.error);
    const added = Object.values(results).reduce((s, r) => s + (r.added || 0), 0);
    setStatus(errors.length ? `Sync failed for ${errors.map(([k]) => k).join(", ")}` : `Synced, ${added} new`);
    await load();
    return added;
  } catch (e) {
    setStatus("Sync failed: " + e.message);
  } finally {
    $("sync").disabled = false;
  }
}

// Opens Plaid for a bank you already connected, to approve sharing investment activity.
async function addInvestments(itemId) {
  try {
    const { link_token } = await api(`/api/link-token?item_id=${encodeURIComponent(itemId)}`, { method: "POST" });
    Plaid.create({ token: link_token, onSuccess: () => syncNow() }).open();
  } catch (e) {
    setStatus("Could not open Plaid: " + e.message);
  }
}

async function connectBank() {
  try {
    const { link_token } = await api("/api/link-token", { method: "POST" });
    Plaid.create({
      token: link_token,
      onSuccess: async (public_token, metadata) => {
        await api("/api/exchange", { method: "POST", body: JSON.stringify({ public_token, institution: metadata.institution?.name }) });
        // Plaid needs a little time to pull history for a new bank, so retry a few times.
        for (let i = 0; i < 4; i++) {
          if (await syncNow()) return;
          setStatus("Plaid is still gathering your history…");
          await new Promise((r) => setTimeout(r, 15000));
        }
        setStatus("Connected. If nothing shows yet, click Sync now in a few minutes.");
      },
    }).open();
  } catch (e) {
    setStatus("Could not start Plaid Link: " + e.message);
  }
}

$("connect").onclick = connectBank;
$("sync").onclick = syncNow;
$("banks").onchange = async (e) => {
  const { bank, account } = e.target.dataset;
  if (bank) setAccountsShown(Object.values(accounts).filter((a) => a.item_id === bank).map((a) => a.id), e.target.checked);
  else if (account) setAccountsShown([account], e.target.checked);
  else return;
  syncBankCheckboxes();
  render();
};
$("banks").onclick = async (e) => {
  if (e.target.dataset.invest) return addInvestments(e.target.dataset.invest);
  const id = e.target.dataset.remove;
  if (!id || !confirm("Disconnect this bank and delete its transactions from this app?")) return;
  try { await api(`/api/items/${id}`, { method: "DELETE" }); await load(); } catch (err) { setStatus(err.message); }
};
$("rows").onclick = (e) => {
  if (e.target.dataset.editCategory) return editCategory(e.target);
  if (e.target.dataset.merchant) $("search").value = e.target.dataset.merchant;
  else if (e.target.dataset.category) $("category").value = e.target.dataset.category;
  else return;
  render();
};
document.querySelector("thead").onclick = (e) => {
  const key = e.target.dataset.sort;
  if (!key) return;
  sort = { key, dir: sort.key === key ? -sort.dir : key === "date" || key === "amount" ? -1 : 1 };
  render();
};
for (const id of ["search", "category", "kind", "min", "max", ...Object.keys(HIDE)]) $(id).oninput = render;
$("tableSearch").oninput = () => renderTable(filtered());
$("exportCsv").onclick = exportCsv;
// Previous / Next, above and below the table. From the bottom ones, scroll back up to the top of the table.
for (const button of document.querySelectorAll(".pager [data-page]")) button.onclick = () => {
  page += +button.dataset.page;
  renderTable(filtered());
  if (button.closest(".bottom")) $("tableSearch").scrollIntoView({ behavior: "smooth", block: "center" });
};
function showRangeDates() {
  const [from, to] = dateRange();
  if ($("range").value !== "custom") { $("from").value = from; $("to").value = to; }
}
$("range").oninput = () => { $("month").value = ""; showRangeDates(); render(); };
for (const id of ["from", "to"]) $(id).oninput = () => { $("range").value = "custom"; $("month").value = ""; render(); };
// Picking a month sets From and To to that whole calendar month.
$("month").oninput = () => {
  const m = $("month").value;
  if (!m) return;
  const [y, mo] = m.split("-").map(Number);
  $("range").value = "custom";
  $("from").value = `${m}-01`;
  $("to").value = ymd(new Date(y, mo, 0));
  render();
};
$("reset").onclick = () => {
  for (const id of ["search", "category", "kind", "min", "max", "from", "to"]) $(id).value = "";
  $("range").value = "1y";
  $("month").value = "";
  showRangeDates();
  for (const id of Object.keys(HIDE)) $(id).checked = true;
  render();
};
// Pages, picked in the sidebar: the dashboard (no hash), #investments, #taxes, and #settings with a
// tab for each section: #settings/banks, #settings/budgets, #settings/merchants, #settings/rules.
function showPage(forced) {
  const [page, picked] = (typeof forced === "string" ? forced : location.hash.slice(1)).split("/");
  // Settings opens on the sub-page you last had open.
  const tab = picked || localStorage.getItem("settingsTab") || "banks";
  if (page === "settings") localStorage.setItem("settingsTab", tab);
  // Month over month and recurring charges are tabs in the dashboard's transactions card; old links still open them.
  if (page === "compare" || page === "recurring") { history.replaceState(history.state, "", location.pathname + location.search); showTxTab(page); return showPage(""); }
  const pages = { "": "dashboard", investments: "investmentsPage", taxes: "taxPage", settings: "settingsPage" };
  const current = pages[page] ? page : "";
  for (const [key, id] of Object.entries(pages)) $(id).hidden = key !== current;
  $("filterControls").hidden = current !== "";
  $("reset").hidden = current !== "";
  $("settingsTabs").hidden = current !== "settings";
  $("investControls").hidden = current !== "investments";
  $("taxControls").hidden = current !== "taxes";
  for (const el of document.querySelectorAll("#settingsPage section[data-tab]")) el.hidden = el.dataset.tab !== tab;
  for (const a of document.querySelectorAll("#pageNav > a")) a.classList.toggle("active", a.dataset.page === current);
  for (const a of document.querySelectorAll("#settingsTabs a")) a.classList.toggle("active", a.dataset.tab === tab);
  window.scrollTo(0, 0);
  if (current === "" && load.done && !leavingPage) render();
  if ((current === "investments" || current === "taxes" || (current === "settings" && tab === "taxes")) && load.done) showInvestments();  // charts drawn while hidden need redrawing at their real size
}
// Show the dashboard from another page, for a click that also sets filters and then renders: that
// render saves the new address, filters and all, as one step Back can undo. (Changing the hash here
// would fire popstate, which restores the old filters over the new ones.)
let leavingPage = false;
function goToDashboard() {
  if (!location.hash) return;
  leavingPage = true;
  showPage("");
}
// Tabs in the dashboard's transactions card: the transactions, month over month, and recurring charges.
const TX_PANES = { list: "txPane-list", compare: "txPane-compare", recurring: "recurringBox" };
function showTxTab(tab) {
  if (!TX_PANES[tab]) tab = "list";
  localStorage.setItem("txTab", tab);
  for (const [key, id] of Object.entries(TX_PANES)) $(id).hidden = key !== tab;
  for (const b of document.querySelectorAll("#txTabs button")) b.classList.toggle("on", b.dataset.tab === tab);
  for (const el of document.querySelectorAll("[data-for]")) el.hidden = el.dataset.for !== tab;
}
$("txTabs").onclick = (e) => { if (e.target.dataset.tab) showTxTab(e.target.dataset.tab); };
showTxTab(localStorage.getItem("txTab"));
// Info tooltips: an ⓘ whose box shows a heading per section and bullets whose wrapped lines line up.
// The text is lines: "• " starts a bullet, anything else is a heading.
function tipRows(text) {
  return text.split("\n").map((l) => l.trim()).filter(Boolean).map((l) =>
    l.startsWith("•") ? `<div class="b">${escape(l.replace(/^•\s*/, ""))}</div>` : `<div class="h">${escape(l)}</div>`).join("");
}
const tipHtml = (text) => `<span class="info" tabindex="0">ⓘ<span class="tip">${tipRows(text)}</span></span>`;
for (const el of document.querySelectorAll(".info[data-tip]")) el.insertAdjacentHTML("beforeend", `<span class="tip">${tipRows(el.dataset.tip)}</span>`);
// The box is fixed to the window (so a scrolling panel can't clip it), just under the ⓘ, kept on screen.
function placeTip(e) {
  const icon = e.target.closest?.(".info"), tip = icon?.querySelector(".tip");
  if (!tip) return;
  const r = icon.getBoundingClientRect(), w = document.documentElement.clientWidth;
  tip.style.left = `${Math.max(8, Math.min(r.left, w - 8 - tip.offsetWidth))}px`;
  tip.style.top = `${r.bottom + 4}px`;
}
document.addEventListener("mouseover", placeTip);
document.addEventListener("focusin", placeTip);
window.addEventListener("hashchange", showPage);
showPage();
matchMedia("(prefers-color-scheme: dark)").addEventListener("change", render);

showRangeDates();
// Start once every script (this one and rules.js) has loaded.
window.addEventListener("DOMContentLoaded", () => load().catch((e) => setStatus("Could not load: " + e.message)));
