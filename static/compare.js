// Month over month: spending by category in one month next to the month before, biggest jumps first.
// It counts spending like the budgets do (countsAsSpending in budgets.js). For the month in
// progress it compares the same days of last month, so a half-finished month isn't a "drop".

const JUMP = { share: 0.25, dollars: 50 };  // a change this big (both) stands out

const shiftMonth = (month, by) => { const [y, m] = month.split("-").map(Number); return monthOf(ymd(new Date(y, m - 1 + by, 1))); };
const monthName = (month, opts = { month: "long", year: "numeric" }) => new Date(month + "-01T00:00:00").toLocaleDateString(undefined, opts);

function spendingByCategory(month, lastDay = 31) {
  const out = {};
  for (const t of transactions)
    if (monthOf(t.date) === month && +t.date.slice(8) <= lastDay && countsAsSpending(t)) out[t.category] = (out[t.category] || 0) + spend(t);
  return out;
}

function renderCompare() {
  const today = ymd(new Date()), thisMonth = monthOf(today);
  const months = [...new Set(transactions.map((t) => monthOf(t.date)))].sort().reverse().slice(0, -1);  // each needs a month before it
  const select = $("compareMonth");
  // Default: the month picked in the filters, else last month (the latest whole one).
  const wanted = select.dataset.chosen || $("month").value || shiftMonth(thisMonth, -1);
  select.innerHTML = months.map((m) => `<option value="${m}">${monthName(m)}${m === thisMonth ? " so far" : ""}</option>`).join("");
  select.value = months.includes(wanted) ? wanted : months[0] || "";
  const month = select.value;
  if (!month) return;

  const partial = month === thisMonth ? +today.slice(8) : 31;
  const before = shiftMonth(month, -1);
  const now = spendingByCategory(month, partial), then = spendingByCategory(before, partial);
  $("compareLabel").textContent = partial < 31
    ? `${monthName(month, { month: "short" })} 1–${partial} vs ${monthName(before, { month: "short" })} 1–${partial}`
    : `vs ${monthName(before)}`;

  const rows = [...new Set([...Object.keys(now), ...Object.keys(then)])]
    .map((category) => ({ category, now: now[category] || 0, then: then[category] || 0 }))
    .filter((r) => Math.abs(r.now) >= 0.5 || Math.abs(r.then) >= 0.5)
    .map((r) => ({ ...r, change: r.now - r.then }))
    .sort((a, b) => b.change - a.change);
  const biggest = Math.max(1, ...rows.map((r) => Math.abs(r.change)));
  const pct = (r) => (r.then > 0 ? r.change / r.then : null);
  const state = (r) => {
    const p = pct(r), big = Math.abs(r.change) >= JUMP.dollars && (p === null || Math.abs(p) >= JUMP.share);
    return !big ? "" : r.change > 0 ? "up" : "down";
  };
  const signed = (n) => (n > 0 ? "+" : n < 0 ? "−" : "") + money(Math.abs(n));

  $("compareRows").innerHTML = rows.map((r) => {
    const p = pct(r), s = state(r);
    return `
    <tr class="${s}">
      <td><span class="dot" style="background:${colorOf(r.category)}"></span><span class="link" data-compare="${escape(r.category)}">${escape(r.category)}</span>
        ${s === "up" ? '<span class="pill jump-up">jump</span>' : s === "down" ? '<span class="pill jump-down">drop</span>' : ""}</td>
      <td class="num muted">${money(r.then)}</td>
      <td class="num">${money(r.now)}</td>
      <td class="num change">${signed(r.change)}<div class="muted">${p === null ? "new" : (p > 0 ? "+" : "") + Math.round(p * 100) + "%"}</div></td>
      <td class="change-bar"><div class="${r.change >= 0 ? "pos" : "neg"}" style="width:${(Math.abs(r.change) / biggest) * 50}%"></div></td>
    </tr>`;
  }).join("");
  const total = rows.reduce((a, r) => ({ now: a.now + r.now, then: a.then + r.then }), { now: 0, then: 0 });
  const totalPct = total.then > 0 ? Math.round(((total.now - total.then) / total.then) * 100) : null;
  $("compareTotal").innerHTML = `<td><strong>Total</strong></td><td class="num muted">${money(total.then)}</td><td class="num"><strong>${money(total.now)}</strong></td>
    <td class="num change">${signed(total.now - total.then)}<div class="muted">${totalPct === null ? "" : (totalPct > 0 ? "+" : "") + totalPct + "%"}</div></td><td></td>`;
  $("compareHead").innerHTML = `<th>Category</th><th class="num">${monthName(before, { month: "short", year: "numeric" })}</th>
    <th class="num">${monthName(month, { month: "short", year: "numeric" })}</th><th class="num">Change</th><th></th>`;
  const ups = rows.filter((r) => state(r) === "up").length;
  $("compareSummary").innerHTML = ups ? `<span class="over">${ups} ${ups > 1 ? "categories" : "category"} jumped</span>` : "no big jumps";
}

$("compareMonth").oninput = () => { $("compareMonth").dataset.chosen = $("compareMonth").value; renderCompare(); };
$("compareRows").onclick = (e) => {
  const category = e.target.dataset.compare;
  if (!category) return;
  // Show that category's transactions for the month being compared.
  const month = $("compareMonth").value;
  $("category").value = category;
  $("month").value = month;
  $("month").oninput();
};
$("compareBox").open = localStorage.getItem("compareBoxOpen") !== "false";
$("compareBox").ontoggle = () => localStorage.setItem("compareBoxOpen", $("compareBox").open);
