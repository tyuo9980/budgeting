// Investments page: holdings and their growth against their basis, your picks next to the S&P 500,
// tax planning (loss harvesting, holdings going long term, realized gains) and a net
// worth projection. Holdings, with short/long-term estimates, come from /api/investments (see investments.py).

let inv = null;          // /api/investments
let invHistory = null;   // /api/investments/history
let invRetire = null;    // /api/investments/retirement
let invSettings = {};    // tax rates, projection inputs and cost bases you typed in, saved on the server
let invSort = { key: "value", dir: -1 };
let invScope = "all";
let hideCash = localStorage.getItem("hideCash") !== "0";  // hide U.S. dollar and money market holdings
let perfRange = "1y";
const INV_DEFAULTS = { rateShort: 37, rateLong: 23.8, rateRetire: 24, projReturn: 7, projYears: 25, projInflation: 2.5, projReal: false };

// Funds that track the same index. The IRS hasn't said whether they're "substantially identical"
// for wash sales, so buying one after selling another at a loss is flagged as a maybe.
const SAME_INDEX = [["SPY", "VOO", "IVV", "SPLG", "SPYM"], ["QQQ", "QQQM"], ["GOOG", "GOOGL"], ["VTI", "ITOT"]];
const twins = (ticker) => SAME_INDEX.find((g) => g.includes(ticker))?.filter((t) => t !== ticker) || [];

const dollars = (n) => n.toLocaleString(undefined, { style: "currency", currency: "USD", maximumFractionDigits: 0 });
const signed$ = (n) => (n >= 0 ? "+" : "−") + dollars(Math.abs(n));
const pctText = (n) => (n >= 0 ? "+" : "−") + Math.abs(n * 100).toFixed(1) + "%";
const gl = (n, text = signed$) => (n == null ? '<span class="muted">—</span>' : `<span class="${n >= 0 ? "gain" : "loss"}">${text(n)}</span>`);
const isoDay = (d) => new Date(d + "T00:00:00");
const shortDate = (d) => isoDay(d).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
const addDays = (d, n) => { const x = isoDay(d); x.setDate(x.getDate() + n); return ymd(x); };
const daysFrom = (a, b) => Math.round((isoDay(b) - isoDay(a)) / 86400000);
const rate = (k) => (invSettings[k] ?? INV_DEFAULTS[k]) / 100;
const shares = (n) => (+n.toFixed(4)).toLocaleString();
const holdingLabel = (h) => h.ticker && h.ticker.length <= 6 ? h.ticker : h.name;
const acctLabel = (h) => accountOf(h.account_id);
const TAX_LABEL = { taxable: "taxable", "tax-deferred": "401(k)/IRA", "tax-free": "Roth/HSA" };
// Lots whose date isn't known were held before the 2-year history, or moved in from another broker;
// for tax they count as long term (most are), and the page says so.
const taxTerm = (lot) => (lot.term === "short" ? "short" : "long");

// What tax a year's net short- and long-term gains cost, netted the way the IRS does it.
// A net loss saves tax on up to $3,000 of pay; the rest carries forward.
function taxOn(st, lt) {
  const rs = rate("rateShort"), rl = rate("rateLong");
  if (st >= 0 && lt >= 0) return st * rs + lt * rl;
  const net = st + lt;
  if (net <= 0) return -Math.min(3000, -net) * rs;
  return st > 0 ? net * rs : net * rl;  // what's left keeps the kind of the bigger side
}

// ---------- Loading ----------

async function showInvestments() {
  if (!inv) {
    $("invStatus").textContent = "Loading holdings…";
    try {
      [inv, invSettings] = await Promise.all([api("/api/investments"), api("/api/settings/investments")]);
    } catch (e) { $("invStatus").textContent = "Could not load: " + e.message; return; }
    $("invStatus").textContent = inv.holdings.length ? "" : "No holdings yet. Sync to pull them from your brokerages.";
    fillInvInputs();
    api("/api/investments/retirement").then((r) => { invRetire = r; renderRetirement(); });
    api("/api/investments/history").then((h) => { invHistory = h; renderPerf(); })
      .catch((e) => ($("perfNote").textContent = "Price history unavailable: " + e.message));
  }
  renderInvestments();
}

function renderInvestments() {
  if (!inv) return;
  renderInvTiles();
  renderHoldings();
  renderRetirement();
  renderHarvest();
  renderSoon();
  renderRealized();
  renderProjection();
  renderPerf();
}

let saveTimer;
function saveInvSettings() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => api("/api/settings/investments", { method: "PUT", body: JSON.stringify(invSettings) }), 500);
}

const INV_INPUTS = { rateShort: "rateShort", rateLong: "rateLong", rateRetire: "rateRetire", projReturn: "projReturn",
  projYears: "projYears", projInflation: "projInflation", projSave: "projSave" };
function fillInvInputs() {
  for (const [key, id] of Object.entries(INV_INPUTS)) $(id).value = invSettings[key] ?? INV_DEFAULTS[key] ?? "";
  $("projReal").checked = invSettings.projReal ?? INV_DEFAULTS.projReal;
}
for (const [key, id] of Object.entries(INV_INPUTS)) $(id).oninput = () => {
  const v = $(id).value;
  if (v === "") delete invSettings[key]; else invSettings[key] = +v;
  saveInvSettings();
  renderInvestments();
};
$("projReal").oninput = () => { invSettings.projReal = $("projReal").checked; saveInvSettings(); renderProjection(); };

async function reloadInvestments() {
  inv = await api("/api/investments");
  renderInvestments();
}

// ---------- Numbers shared by several cards ----------

const taxableHoldings = () => inv.holdings.filter((h) => h.tax === "taxable" && h.lots);
const allLots = () => taxableHoldings().flatMap((h) => h.lots.map((l) => ({ ...l, h })));

function realizedIn(year) {
  const sales = inv.sales.filter((s) => s.date.startsWith(year));
  let st = 0, lt = 0, unknown = 0, washed = 0;
  for (const s of sales) {
    if (s.gain == null) { unknown++; continue; }
    if (s.gain < 0 && s.wash?.length) { washed++; continue; }  // a wash-sale loss doesn't count yet
    if (s.term === "short") st += s.gain; else lt += s.gain;
  }
  return { sales, st, lt, unknown, washed };
}
const thisYear = () => (inv.today || ymd(new Date())).slice(0, 4);

// Buys of this ticker (or one tracking the same index) in any account in the 30 days before `day`,
// Each is { ...buy, twin } where twin means a same-index fund.
function recentBuys(ticker, day) {
  return inv.buys.filter((b) => (b.ticker === ticker || twins(ticker).includes(b.ticker)) &&
    daysFrom(b.date, day) >= 0 && daysFrom(b.date, day) <= 30)
    .map((b) => ({ ...b, twin: b.ticker !== ticker }));
}
const accountOf = (id) => {
  const a = accounts[id];
  if (!a) return "another account";
  const name = accountName(a);
  return name.toLowerCase().includes((a.institution || "").toLowerCase()) ? name : `${a.institution} ${name}`;
};

// ---------- Tiles ----------

function renderInvTiles() {
  const hs = inv.holdings;
  const total = hs.reduce((s, h) => s + h.value, 0);
  const byTax = {};
  for (const h of hs) byTax[h.tax] = (byTax[h.tax] || 0) + h.value;
  // Basis: what you paid, or for vested RSUs their value on the vest day. Some holdings only have it for part of their shares.
  const stock = hs.filter((h) => h.type !== "cash" && !h.cash_equivalent);
  let cost = 0, growth = 0, noCost = 0;
  for (const h of stock) {
    if (h.cost_basis != null) { cost += h.cost_basis; growth += h.value - h.cost_basis; }
    else if (h.basis_known != null) { cost += h.basis_known; growth += h.basis_known_value - h.basis_known; noCost += h.value - h.basis_known_value; }
    else if (h.tax === "taxable") noCost += h.value;  // 401(k)s often have none, and it doesn't matter there
  }
  const lots = allLots().filter((l) => l.gain != null);
  const sum = (arr) => arr.reduce((s, l) => s + l.gain, 0);
  const st = lots.filter((l) => taxTerm(l) === "short"), lt = lots.filter((l) => taxTerm(l) === "long");
  const r = realizedIn(thisYear());
  const harvest = harvestGroups();
  const harvestLoss = harvest.reduce((s, g) => s + g.loss, 0);
  const tiles = [
    ["Investments", dollars(total), Object.entries(byTax).filter(([, v]) => v >= 0.5).map(([k, v]) => `${TAX_LABEL[k]} ${dollars(v)}`).join(" · ")],
    ["Growth vs basis", gl(growth), `${cost ? pctText(growth / cost) : ""} on ${dollars(cost)} basis` + (noCost ? ` · basis unknown for ${dollars(noCost)}` : "")],
    ["Short-term gain or loss", gl(sum(st)), `taxable shares held a year or less · ${dollars(st.reduce((s, l) => s + l.value, 0))}`],
    ["Long-term gain or loss", gl(sum(lt)), `taxable shares held over a year · ${dollars(lt.reduce((s, l) => s + l.value, 0))}`],
    [`Realized in ${thisYear()}`, gl(r.st + r.lt), `est. tax ${signed$(taxOn(r.st, r.lt))}` + (r.unknown ? ` · ${r.unknown} sale${r.unknown > 1 ? "s" : ""} not counted` : "")],
    ["Losses you could harvest", gl(-harvestLoss), `worth ${dollars(harvestLoss * rate("rateLong"))}–${dollars(harvestLoss * rate("rateShort"))} in tax`],
  ];
  $("invTiles").innerHTML = tiles.map(([label, value, sub]) =>
    `<div class="card tile"><div class="label">${label}</div><div class="value">${value}</div><div class="sub">${sub}</div></div>`).join("");
}

// ---------- Performance vs the S&P 500 ----------

function renderPerf() {
  for (const b of document.querySelectorAll("#perfRange button")) b.classList.toggle("on", b.dataset.range === perfRange);
  if (!invHistory) { $("perfSummary").textContent = "Loading prices…"; return; }
  const { dates, portfolio, sp500 } = invHistory;
  const last = dates.at(-1);
  const start = { "1m": addDays(last, -30), "3m": addDays(last, -91), "6m": addDays(last, -182), ytd: last.slice(0, 4) + "-01-01",
    "1y": addDays(last, -365), "2y": dates[0] }[perfRange];
  const from = Math.max(0, dates.findIndex((d) => d >= start) - (perfRange === "ytd" ? 1 : 0));
  const idx = dates.slice(from);
  const mine = portfolio.slice(from).map((v) => v / portfolio[from] - 1);
  const sp = sp500.slice(from).map((v) => v / sp500[from] - 1);
  const yours = mine.at(-1), theirs = sp.at(-1);
  $("perfSummary").innerHTML = `Your holdings ${gl(yours, pctText)} · S&amp;P 500 ${gl(theirs, pctText)} · ` +
    (yours >= theirs ? `<span class="gain">ahead by ${((yours - theirs) * 100).toFixed(1)} points</span>` : `<span class="loss">behind by ${((theirs - yours) * 100).toFixed(1)} points</span>`) +
    ` <span class="muted">since ${shortDate(idx[0])}</span>`;
  const pctTick = (v) => (v * 100).toFixed(0) + "%";
  draw("perfChart", {
    type: "line",
    data: {
      labels: idx.map((d) => isoDay(d).toLocaleDateString(undefined, { month: "short", day: "numeric", year: perfRange === "2y" ? "2-digit" : undefined })),
      datasets: [
        { label: "Your holdings", data: mine, borderColor: css("--savings"), backgroundColor: css("--savings") + "18", fill: "origin", borderWidth: 2, pointRadius: 0, pointHoverRadius: 4 },
        { label: "S&P 500", data: sp, borderColor: css("--net"), borderWidth: 2, borderDash: [5, 4], pointRadius: 0, pointHoverRadius: 4 },
      ],
    },
    options: {
      interaction: { mode: "index", intersect: false },
      scales: { y: { beginAtZero: false, ticks: { callback: pctTick } }, x: { ticks: { maxTicksLimit: 8, autoSkip: true } } },
      plugins: { legend: { display: true, labels: { boxWidth: 12 } }, tooltip: { callbacks: { label: (c) => `${c.dataset.label}: ${pctText(c.parsed.y)}` } } },
    },
  });
  const notes = [`Covers ${dollars(invHistory.covered)} of your holdings.`];
  if (invHistory.stand_ins.length) notes.push("Stand-ins: " + invHistory.stand_ins.map(escape).join(", ") + ".");
  if (invHistory.left_out.length) notes.push("Left out (no price history): " + invHistory.left_out.map((h) => `${escape(h.name)} ${dollars(h.value)}`).join(", ") + ".");
  $("perfNote").innerHTML = notes.join(" ");
}
$("perfRange").onclick = (e) => { if (e.target.dataset.range) { perfRange = e.target.dataset.range; renderPerf(); } };

// ---------- Holdings ----------

const HOLDING_COLS = [
  ["label", "Holding"], ["account", "Account"], ["quantity", "Shares", "num"], ["value", "Value", "num"], ["weight", "% of all", "num"],
  ["cost", "Basis", "num"], ["growth", "Growth", "num"], ["growthPct", "Growth %", "num"], ["split", "Short / long term"], ["vsSp", "vs S&P 500", "num"],
];

function holdingRow(h, total) {
  const cost = h.cost_basis ?? h.basis_known ?? null;
  const growth = h.cost_basis != null ? h.value - h.cost_basis : h.basis_known != null ? h.basis_known_value - h.basis_known : null;
  const lots = h.lots || [];
  const stValue = lots.filter((l) => taxTerm(l) === "short").reduce((s, l) => s + l.value, 0);
  const dated = lots.filter((l) => l.sp500_value != null);
  const vsSp = h.contributions_sp500_value != null ? h.value - h.contributions_sp500_value
    : dated.length ? dated.reduce((s, l) => s + l.value - l.sp500_value, 0) : null;
  return { h, label: holdingLabel(h).toLowerCase(), account: acctLabel(h).toLowerCase(), quantity: h.quantity, value: h.value,
    weight: h.value / total, cost: cost ?? -Infinity, growth: growth ?? -Infinity, growthPct: cost ? growth / cost : -Infinity, costShown: cost, growthShown: growth,
    split: h.value ? stValue / h.value : 0, stValue, vsSp: vsSp ?? -Infinity, vsSpValue: vsSp, datedShares: dated.reduce((s, l) => s + l.qty, 0) };
}

function renderHoldings() {
  for (const b of document.querySelectorAll("#holdingsScope button")) b.classList.toggle("on", b.dataset.scope === invScope);
  $("hideCash").checked = hideCash;
  const total = inv.holdings.reduce((s, h) => s + h.value, 0);
  let rows = inv.holdings.filter((h) => h.value > 0.5 || h.quantity > 0).filter((h) => invScope === "all" || h.tax === "taxable")
    .filter((h) => !hideCash || !(h.type === "cash" || h.cash_equivalent))
    .map((h) => holdingRow(h, total));
  const { key, dir } = invSort;
  rows.sort((a, b) => (a[key] > b[key] ? 1 : a[key] < b[key] ? -1 : 0) * dir);
  $("holdingsHead").innerHTML = HOLDING_COLS.map(([k, label, cls]) =>
    `<th data-isort="${k}" class="${cls || ""}">${label}${invSort.key === k ? (dir > 0 ? " ▲" : " ▼") : ""}</th>`).join("");
  $("holdingsSummary").textContent = `· ${rows.length} holdings · ${dollars(rows.reduce((s, r) => s + r.value, 0))}`;
  $("holdingsRows").innerHTML = rows.map((r) => {
    const h = r.h, cost = r.costShown, growth = r.growthShown, isCash = h.type === "cash" || h.cash_equivalent;
    const rsu = h.account_subtype === "stock plan";
    const partial = h.cost_basis == null && h.basis_known != null
      ? `<div class="muted" style="font-size:11px">for ${shares(h.basis_known_qty)} of ${shares(h.quantity)} sh</div>` : "";
    const editCost = h.tax === "taxable" && !isCash
      ? ` <button class="edit" data-basis="${escape(h.id)}" title="Type in the basis${h.basis_from_you ? " (yours now)" : ""}">✎</button>` : "";
    const ltValue = h.value - r.stValue;
    const split = h.lots && !isCash ? `<div class="bar-split" title="Short term ${dollars(r.stValue)} · long term ${dollars(ltValue)}">
        <div class="s" style="width:${r.split * 100}%"></div><div class="l" style="width:${(1 - r.split) * 100}%"></div></div>
        <span class="muted" style="font-size:11px">${r.stValue > 0.5 ? dollars(r.stValue) + " short" : "all long"}</span>` : '<span class="muted">—</span>';
    return `
    <tr>
      <td><strong>${escape(holdingLabel(h))}</strong>
        ${h.ticker && h.ticker.length <= 6 ? `<div class="muted" style="font-size:11px">${escape(h.name)}</div>` : ""}</td>
      <td>${escape(acctLabel(h))} <span class="pill ${h.tax === "taxable" ? "taxable" : ""}">${TAX_LABEL[h.tax]}</span></td>
      <td class="num">${isCash ? "" : shares(h.quantity)}</td>
      <td class="num">${dollars(h.value)}</td>
      <td class="num muted">${(r.weight * 100).toFixed(1)}%</td>
      <td class="num" title="${rsu ? "RSUs: their value on each vest day, which was taxed as pay" : ""}">${isCash ? "" : cost == null ? '<span class="muted">unknown</span>' : (h.basis_from_you ? "✎ " : "") + dollars(cost)}${editCost}${rsu && cost != null ? '<div class="muted" style="font-size:11px">value at vest</div>' : ""}${h.basis_from_contributions ? '<div class="muted" style="font-size:11px">put in, with match</div>' : ""}${partial}</td>
      <td class="num">${isCash ? "" : gl(growth)}</td>
      <td class="num">${isCash || !cost ? "" : gl(growth / cost, pctText)}</td>
      <td>${split}</td>
      <td class="num" title="${h.contributions_sp500_value != null ? "Value minus what every contribution would be worth in the S&P 500" : r.vsSpValue != null ? `For the ${shares(r.datedShares)} shares bought in the last 2 years: their value minus what the same money in the S&P 500 would be worth` : ""}">${r.vsSpValue != null ? gl(r.vsSpValue) : ""}</td>
    </tr>`;
  }).join("");
}

$("holdingsHead").onclick = (e) => {
  const key = e.target.dataset.isort;
  if (!key) return;
  invSort = { key, dir: invSort.key === key ? -invSort.dir : key === "label" || key === "account" ? 1 : -1 };
  renderHoldings();
};
$("holdingsScope").onclick = (e) => { if (e.target.dataset.scope) { invScope = e.target.dataset.scope; renderHoldings(); } };
$("hideCash").onchange = (e) => { hideCash = e.target.checked; localStorage.setItem("hideCash", hideCash ? "1" : "0"); renderHoldings(); };
$("holdingsRows").onclick = async (e) => {
  const basisId = e.target.dataset.basis;
  if (basisId) {
    const h = inv.holdings.find((x) => x.id === basisId);
    // Some shares' basis may already be known (RSUs that vested in the last 2 years): ask only for the rest.
    const rest = h.basis_known != null ? h.quantity - h.basis_known_qty : null;
    const rsu = h.account_subtype === "stock plan";
    const what = rsu ? "their value on each vest day (Morgan Stanley and Schwab list it as cost basis per lot)" : "what you paid";
    const typed = rest != null
      ? prompt(`Basis for the ${shares(rest)} ${holdingLabel(h)} shares from before ${shortDate(h.basis_unknown_before)}: ${what}. ` +
          `The ${shares(h.basis_known_qty)} since then are already counted at ${dollars(h.basis_known)}.`, "")
      : prompt(`Total basis for all ${shares(h.quantity)} ${holdingLabel(h)} shares in ${acctLabel(h)}: ${what}. ` +
          "Leave empty to go back to the broker's.", h.basis_from_you ? h.cost_basis : "");
    if (typed === null) return;
    invSettings.basis = invSettings.basis || {};
    const n = parseFloat(typed.replace(/[$,]/g, ""));
    if (Number.isFinite(n)) invSettings.basis[h.id] = n + (rest != null ? h.basis_known : 0); else delete invSettings.basis[h.id];
    await api("/api/settings/investments", { method: "PUT", body: JSON.stringify(invSettings) });
    return reloadInvestments();
  }
};

// ---------- 401(k) and IRA growth ----------

function renderRetirement() {
  if (!invRetire) { $("retireRows").innerHTML = '<tr><td colspan="7" class="muted">Loading…</td></tr>'; return; }
  const rows = invRetire.filter((r) => r.value > 0.5 || r.put_in);
  const known = rows.filter((r) => r.put_in != null);
  const growth = known.reduce((s, r) => s + r.growth, 0), put = known.reduce((s, r) => s + r.put_in, 0);
  $("retireSummary").innerHTML = known.length ? `· ${gl(growth)} on ${dollars(put)} put in` : "";
  $("retireRows").innerHTML = rows.map((r) => {
    const years = Object.keys(r.by_year);
    const span = years.length ? (years[0] === years.at(-1) ? years[0] : `${years[0]}–${years.at(-1)}`) : "none yet";
    const from = r.entered_years.length ? `${r.entered_years[0]}–${r.entered_years.at(-1)} entered` : "";
    const plaid = r.plaid_from ? `Plaid since ${shortDate(r.plaid_from)}` : "";
    return `<tr>
      <td><strong>${escape(r.institution || "")}</strong> <span class="muted">${escape(r.name || "")}</span></td>
      <td class="num">${dollars(r.value)}</td>
      <td class="num">${r.put_in == null ? '<span class="muted">unknown</span>' : dollars(r.put_in)}${r.employee ? `<div class="muted" style="font-size:11px">you ${dollars(r.employee)} · match ${dollars(r.put_in - r.employee - Object.entries(r.by_year).filter(([y]) => !r.entered_years.includes(+y)).reduce((s, [, x]) => s + x, 0))}</div>` : ""}</td>
      <td class="num">${gl(r.growth)}</td>
      <td class="num">${r.put_in ? gl(r.growth / r.put_in, pctText) : ""}</td>
      <td class="num">${r.sp500_value != null ? `${dollars(r.sp500_value)} <div class="muted" style="font-size:11px">you're ${signed$(r.value - r.sp500_value)}</div>` : ""}</td>
      <td style="font-size:12px">${span} <span class="muted">${[from, plaid].filter(Boolean).join(" · ")}</span>
        <button class="edit" data-contrib="${escape(r.account_id)}" title="Enter yearly contributions and the employer match">✎</button>
        ${r.source ? `<div class="muted" style="font-size:11px">${escape(r.source)}</div>` : ""}</td>
    </tr>`;
  }).join("");
}

$("retireRows").onclick = async (e) => {
  const id = e.target.dataset.contrib;
  if (!id) return;
  const r = invRetire.find((x) => x.account_id === id);
  const mine = invSettings.contributions?.[id] || {};
  const now = Object.entries(mine.years || {}).map(([y, x]) => `${y}: ${x}`).join(", ");
  const typed = prompt(`Your own contributions to ${r.institution} ${r.name}, by year (W-2 box 12, code D), e.g. "2022: 20500, 2023: 22500". ` +
    "Leave empty to use only what Plaid has.", now);
  if (typed === null) return;
  const years = Object.fromEntries([...typed.matchAll(/(\d{4})\s*[:=]\s*\$?([\d,.]+)/g)].map(([, y, x]) => [y, +x.replace(/,/g, "")]));
  const match = prompt("Employer match, as a % of what you put in (e.g. 50). For \"the greater of 100% of the first $3,000 or 50%\", type 50/3000.",
    mine.match_pct != null ? `${mine.match_pct}${mine.match_floor ? "/" + mine.match_floor : ""}` : "");
  if (match === null) return;
  const [pct, floor] = match.split("/").map((x) => +x || 0);
  invSettings.contributions = invSettings.contributions || {};
  if (Object.keys(years).length) invSettings.contributions[id] = { years, match_pct: pct, match_floor: floor };
  else delete invSettings.contributions[id];
  await api("/api/settings/investments", { method: "PUT", body: JSON.stringify(invSettings) });
  invRetire = await api("/api/investments/retirement");
  renderRetirement();
};

// ---------- Tax-loss harvesting ----------

function harvestGroups() {
  const min = +$("harvestMin").value || 0;
  return inv.holdings.filter((h) => h.tax === "taxable" && h.cost_basis != null && h.type !== "cash" && !h.cash_equivalent)
    .map((h) => ({ h, loss: h.cost_basis - h.value }))
    .map((g) => ({ ...g, saved: g.loss * rate("rateLong"), savedUpTo: g.loss * rate("rateShort") }))
    .filter((g) => g.loss > 0 && g.loss >= min).sort((a, b) => b.loss - a.loss);
}

function renderHarvest() {
  const groups = harvestGroups(), today = inv.today;
  $("harvestSummary").textContent = groups.length ? `· ${dollars(groups.reduce((s, g) => s + g.loss, 0))} in ${groups.length} holdings` : "";
  $("harvestRows").innerHTML = groups.map((g) => {
    // Selling the whole holding sells its recent buys too, so only buys elsewhere (or of a same-index fund) count.
    const buys = recentBuys(g.h.ticker || g.h.name, today).filter((b) => b.twin || b.account_id !== g.h.account_id);
    const wash = buys.length
      ? `<span class="pill warn">wait</span> ${buys.map((b) => `${b.twin ? `<strong>${escape(b.ticker)}</strong> (same index) ` : ""}${shares(b.qty)} bought ${shortDate(b.date)} in ${escape(accountOf(b.account_id))}`).join("; ")}.
         Sell on or after ${shortDate(addDays(buys.map((b) => b.date).sort().at(-1), 31))}${buys.some((b) => !b.twin) ? "" : ", or check whether the funds count as the same"}.`
      : `<span class="pill long">clear</span> <span class="muted">don't buy back before ${shortDate(addDays(today, 31))}</span>`;
    return `<tr>
      <td><strong>${escape(holdingLabel(g.h))}</strong> <span class="muted">${escape(accountOf(g.h.account_id))}</span></td>
      <td class="num">${dollars(g.h.value)}</td><td class="num">${dollars(g.h.cost_basis)}</td>
      <td class="num loss">${dollars(g.loss)}</td>
      <td class="num" title="At the long-term rate if it offsets long-term gains, up to the short-term rate if it offsets short-term gains or pay">${dollars(g.saved)}–${dollars(g.savedUpTo)}</td>
      <td style="font-size:12px">${wash}</td>
    </tr>`;
  }).join("") || '<tr><td colspan="6" class="muted">No losses this size in taxable accounts.</td></tr>';
}
$("harvestMin").oninput = () => { renderHarvest(); renderInvTiles(); };

// ---------- Going long term soon ----------

function renderSoon() {
  const today = inv.today, gap = rate("rateShort") - rate("rateLong");
  const soon = allLots().filter((l) => l.term === "short" && l.gain > 0 && daysFrom(today, l.long_term_on) <= 90)
    .sort((a, b) => (a.long_term_on < b.long_term_on ? -1 : 1));
  $("soonRows").innerHTML = soon.map((l) => `<tr>
    <td><strong>${escape(holdingLabel(l.h))}</strong> <span class="muted">${escape(l.h.institution || "")} · ${shares(l.qty)} sh</span></td>
    <td>${shortDate(l.acquired)}</td><td>${shortDate(l.long_term_on)}</td>
    <td class="num">${daysFrom(today, l.long_term_on)}</td><td class="num">${gl(l.gain)}</td>
    <td class="num gain">${dollars(l.gain * gap)}</td></tr>`).join("")
    || '<tr><td colspan="6" class="muted">No short-term shares at a gain turn long term in the next 90 days.</td></tr>';
}

// ---------- Realized gains ----------

function renderRealized() {
  const years = [...new Set([thisYear(), ...inv.sales.map((s) => s.date.slice(0, 4))])].sort().reverse();
  const select = $("realizedYear"), was = select.value || thisYear();
  select.innerHTML = years.map((y) => `<option>${y}</option>`).join("");
  select.value = years.includes(was) ? was : years[0];
  const r = realizedIn(select.value);
  const tax = taxOn(r.st, r.lt);
  $("realizedSummary").textContent = `· ${r.sales.length} sale${r.sales.length === 1 ? "" : "s"}`;
  $("realizedTiles").innerHTML = [
    ["Short term, net", gl(r.st)], ["Long term, net", gl(r.lt)],
    ["Estimated tax", gl(-tax, (n) => (n >= 0 ? "saves " : "") + dollars(Math.abs(n)))],
    ["Not counted", `${r.unknown + r.washed}`, `${r.unknown} cost unknown · ${r.washed} wash sale${r.washed === 1 ? "" : "s"}`],
  ].map(([label, value, sub]) => `<div class="card tile"><div class="label">${label}</div><div class="value">${value}</div>${sub ? `<div class="sub">${sub}</div>` : ""}</div>`).join("");
  $("realizedRows").innerHTML = r.sales.map((s) => `<tr>
    <td class="date">${shortDate(s.date)}</td><td><strong>${escape(s.label)}</strong></td><td>${escape(accountOf(s.account_id))}</td>
    <td class="num">${shares(s.qty)}</td><td class="num">${dollars(s.proceeds)}</td>
    <td class="num">${s.basis == null ? '<span class="muted">unknown</span>' : dollars(s.basis)}</td>
    <td class="num">${gl(s.gain)}</td>
    <td>${s.term === "short" ? '<span class="pill short">short</span>' : s.term === "long" ? '<span class="pill long">long</span>' : `<span class="pill">${s.term}</span>`}</td>
    <td style="font-size:12px">${s.wash?.length ? `<span class="pill warn">wash sale</span> bought again ${s.wash.map((b) => shortDate(b.date)).join(", ")}` : ""}</td>
  </tr>`).join("") || '<tr><td colspan="9" class="muted">No sales in taxable accounts this year.</td></tr>';
}
$("realizedYear").oninput = renderRealized;

// ---------- Net worth projection ----------

function savedLastYear() {
  const since = ymd(new Date(Date.now() - 365 * 86400000));
  return transactions.filter((t) => t.date >= since && countsAsSaving(t)).reduce((s, t) => s + savedAmount(t), 0);
}

function renderProjection() {
  const snapshot = balances.at(-1);
  if (!snapshot) { $("projSummary").textContent = "Sync once to start from today's net worth."; return; }
  const start = netWorthOf(snapshot).total;
  if ($("projSave").value === "" && invSettings.projSave == null) $("projSave").placeholder = Math.round(savedLastYear() / 1000) * 1000;
  const save = invSettings.projSave ?? (Math.round(savedLastYear() / 1000) * 1000);
  const r = rate("projReturn"), years = Math.max(1, Math.min(60, invSettings.projYears ?? INV_DEFAULTS.projYears));
  const infl = rate("projInflation"), real = invSettings.projReal ?? INV_DEFAULTS.projReal;
  const path = (ret) => {
    const out = [start];
    for (let y = 1; y <= years; y++) out.push(out[y - 1] * (1 + ret) + save);
    return out.map((v, y) => (real ? v / (1 + infl) ** y : v));
  };
  const base = path(r), low = path(r - 0.02), high = path(r + 0.02);

  // After tax, today: selling every taxable lot, and withdrawing 401(k)/IRA money.
  const lots = allLots().filter((l) => l.gain != null);
  const st = lots.filter((l) => taxTerm(l) === "short").reduce((s, l) => s + l.gain, 0);
  const lt = lots.filter((l) => taxTerm(l) === "long").reduce((s, l) => s + l.gain, 0);
  const deferred = inv.holdings.filter((h) => h.tax === "tax-deferred").reduce((s, h) => s + h.value, 0);
  const owed = Math.max(0, taxOn(st, lt)) + deferred * rate("rateRetire");
  $("projTotal").innerHTML = `· today ${dollars(start)} · after tax about ${dollars(start - owed)}`;
  const year0 = new Date().getFullYear();
  const at = (y) => (y <= years ? `${y} years (${year0 + y}): <strong>${dollars(base[y])}</strong>` : null);
  $("projSummary").innerHTML = [10, 20, years].filter((y, i, a) => y <= years && a.indexOf(y) === i).map(at).join(" · ") +
    ` <span class="muted">· saving ${dollars(save)} a year at ${(r * 100).toFixed(1)}%${real ? ", in today's dollars" : ""}</span>`;
  draw("projChart", {
    type: "line",
    data: {
      labels: base.map((_, y) => String(year0 + y)),
      datasets: [
        { label: `${((r + 0.02) * 100).toFixed(1)}% a year`, data: high, borderColor: css("--savings") + "55", backgroundColor: css("--savings") + "14", fill: "+1", borderWidth: 1, pointRadius: 0 },
        { label: `${((r - 0.02) * 100).toFixed(1)}% a year`, data: low, borderColor: css("--savings") + "55", borderWidth: 1, pointRadius: 0 },
        { label: `${(r * 100).toFixed(1)}% a year`, data: base, borderColor: css("--savings"), borderWidth: 2.5, pointRadius: 0, pointHoverRadius: 5 },
      ],
    },
    options: {
      interaction: { mode: "index", intersect: false },
      scales: { y: { beginAtZero: false, ticks: { callback: (v) => "$" + (v >= 1e6 ? (v / 1e6).toFixed(1) + "M" : (v / 1e3).toFixed(0) + "k") } } },
      plugins: { tooltip: { callbacks: { label: (c) => `${c.dataset.label}: ${dollars(c.parsed.y)}` } } },
    },
  });
}
