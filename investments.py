"""Investments: tax lots, realized gains and price history, worked out from what Plaid shares.

Plaid gives each holding's quantity, value and total cost basis, but not its tax lots. Lots are
rebuilt from the past 2 years of buys and sells, first in first out (most brokers' default):
  - shares bought in the window are lots with a known date and price,
  - shares held before the window are one lot, held over a year, whose cost is the broker's
    total cost basis minus the known lots' cost.
This is an estimate. Your broker's own lot list wins if they differ.
"""
import re
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timedelta

import requests

# Plaid account subtypes by how they're taxed. Anything else (brokerage, stock plan, crypto) is taxable.
TAX_DEFERRED = {"401a", "401k", "403b", "457b", "ira", "keogh", "pension", "profit sharing plan", "retirement",
                "sarsep", "sep ira", "simple ira", "thrift savings plan", "rrsp", "rrif", "lif", "lira", "lrsp",
                "prif", "rlif", "rdsp", "resp", "non-taxable brokerage account"}
TAX_FREE = {"roth", "roth 401k", "hsa", "529", "education savings account", "tfsa"}

SP500 = "^GSPC"
OPTION = re.compile(r"^[A-Z]{1,6}\d{6}[CP]\d{8}$")  # e.g. MU261218C02000000
TOL = 1e-6


def tax_treatment(subtype):
    s = (subtype or "").lower()
    return "tax-free" if s in TAX_FREE else "tax-deferred" if s in TAX_DEFERRED else "taxable"


def one_year_later(d):
    """The first day a lot bought on `d` counts as long-term: held more than one year."""
    try:
        anniversary = d.replace(year=d.year + 1)
    except ValueError:  # Feb 29
        anniversary = d.replace(year=d.year + 1, day=28)
    return anniversary + timedelta(days=1)


# ---------- Prices (Yahoo Finance daily closes) ----------

_closes = {}  # (ticker, day fetched) -> sorted [(date, close)]


def daily_closes(ticker, today=None):
    """About 2 years of daily closes for `ticker`, fetched once a day. [] if Yahoo has none."""
    today = today or date.today()
    key = (ticker, today)
    if key not in _closes:
        start = datetime.combine(today - timedelta(days=740), datetime.min.time())
        end = datetime.combine(today + timedelta(days=1), datetime.min.time())
        try:
            resp = requests.get(
                f"https://query1.finance.yahoo.com/v8/finance/chart/{ticker}",
                params={"period1": int(start.timestamp()), "period2": int(end.timestamp()), "interval": "1d"},
                headers={"User-Agent": "Mozilla/5.0"}, timeout=20,
            )
            result = resp.json()["chart"]["result"][0]
            stamps, closes = result["timestamp"], result["indicators"]["quote"][0]["close"]
            _closes[key] = [(datetime.fromtimestamp(s).date(), c) for s, c in zip(stamps, closes) if c]
        except Exception:
            _closes[key] = []
    return _closes[key]


def fetch_all(tickers, today=None):
    tickers = sorted(set(tickers))
    with ThreadPoolExecutor(max_workers=8) as pool:
        return dict(zip(tickers, pool.map(lambda t: daily_closes(t, today), tickers)))


def close_on(series, day):
    """The close on the last trading day on or before `day`, or None."""
    found = None
    for d, c in series:
        if d > day:
            break
        found = c
    return found


# Vanguard target-date funds in 401(k)s often have no public ticker (a collective trust, or a plan's
# own share class). Their public mutual fund tracks the same mix, so it stands in for price history.
TARGET_DATE = {2025: "VTTVX", 2030: "VTHRX", 2035: "VTTHX", 2040: "VFORX", 2045: "VTIVX",
               2050: "VFIFX", 2055: "VFFVX", 2060: "VTTSX", 2065: "VLXVX", 2070: "VSVNX"}


def price_ticker(h):
    """The ticker to price a holding's history with, or None (cash, options, unknown funds)."""
    if h.get("type") in ("cash", "derivative") or h.get("cash_equivalent"):
        return None
    t = h.get("ticker") or ""
    if t and t.replace("-", "").isalnum() and len(t) <= 6:
        return t
    m = re.search(r"target.*?(20\d\d)", f"{t} {h.get('name')}", re.I)
    if m and int(m.group(1)) in TARGET_DATE:
        return TARGET_DATE[int(m.group(1))]
    return None


# ---------- Lots ----------

def _qty(t):
    """Shares in (+) or out (-). Robinhood reports outgoing transfers with a positive quantity."""
    raw = t["raw"]
    q = raw.get("quantity") or 0.0
    if raw.get("type") == "transfer" and "outgoing" in (t.get("name") or "").lower():
        q = -abs(q)
    if OPTION.match(t.get("merchant") or "") and abs(q) >= 100:
        q /= 100  # options: Plaid counts shares (100 a contract); holdings count contracts
    return q


def _expired_option(t):
    """An option contract that expired, e.g. Robinhood's "expiration of 1 MU call ... - OPTIONEXPI"."""
    return bool(OPTION.match(t.get("merchant") or "")) and "expir" in (t.get("name") or "").lower()


def _vest_cost(t, vests):
    """For shares that arrived from a stock vest: (vest date, per-share price), else None.
    Vests move into a brokerage a few days later, net of shares sold for tax."""
    day = date.fromisoformat(t["date"])
    if (t.get("subcategory") or "").startswith("Stock vesting") and t["amount"]:
        return day, -t["amount"] / t["q"]
    near = [v for v in vests if v["merchant"] == t["merchant"] and abs((date.fromisoformat(v["date"]) - day).days) <= 7]
    if near:
        return date.fromisoformat(near[0]["date"]), -near[0]["amount"] / near[0]["raw"]["quantity"]
    return None


def _take(queue, qty):
    """Take `qty` shares from the oldest lots first. Returns the pieces taken and how many were missing."""
    pieces = []
    while qty > TOL and queue:
        lot = queue[0]
        n = min(qty, lot["qty"])
        pieces.append({**lot, "qty": n})
        lot["qty"] -= n
        qty -= n
        if lot["qty"] <= TOL:
            queue.pop(0)
    return pieces, qty


def build_positions(key, holdings, events, vests, window_start):
    """Rebuild the lots of one security (by ticker) across your taxable accounts, oldest first.

    Shares moved between your own accounts (e.g. Robinhood to Fidelity) keep their purchase date
    and cost. Each lot's cost comes from its buy, or for a vest that day's price. What can't be
    known (shares held before the 2-year window, shares moved in from elsewhere) shares whatever is
    left of the broker's total cost basis, as an estimate.

    Returns ({account_id: lots or None}, sales). None means the transactions don't add up to what
    you hold there (a stock split, or missing history)."""
    for e in events:
        e["q"] = _qty(e)
    events = [e for e in events if abs(e["q"]) > TOL and e["raw"].get("type") in ("buy", "sell", "transfer")]
    accounts = {h["account_id"] for h in holdings} | {e["account_id"] for e in events}
    held = {h["account_id"]: h for h in holdings}
    queues, reliable = {}, {}
    for acct in accounts:
        before = (held[acct]["quantity"] if acct in held else 0.0) - sum(e["q"] for e in events if e["account_id"] == acct)
        reliable[acct] = before > -max(1e-3, abs(held.get(acct, {}).get("quantity", 0)) * 1e-4)
        queues[acct] = [{"acquired": None, "date_known": False, "qty": before, "cost": {"per_share": None}, "old": True}] \
            if before > TOL else []

    def move_out(o):
        if "lots" not in o:
            o["lots"], _ = _take(queues[o["account_id"]], -o["q"])

    sales = []
    for e in events:
        raw, q, acct = e["raw"], e["q"], e["account_id"]
        day = date.fromisoformat(e["date"])
        if raw["type"] == "buy":
            cost = raw["amount"] / q if (raw.get("amount") or 0) > 0 else raw.get("price") or None
            queues[acct].append({"acquired": day, "date_known": True, "qty": q, "cost": {"per_share": cost}, "old": False})
        elif raw["type"] == "sell" or (q < 0 and _expired_option(e)):
            # An option that expires worthless comes through as a transfer out; for tax it's a sale for $0.
            pieces, missing = _take(queues[acct], -q)
            proceeds = 0.0 if raw["type"] != "sell" else -raw["amount"] if (raw.get("amount") or 0) < 0 else -q * (raw.get("price") or 0)
            sales.append({"date": e["date"], "label": key, "account_id": acct, "qty": -q, "proceeds": proceeds,
                          "pieces": pieces, "missing": missing})
        elif q < 0:  # moved out
            move_out(e)
        else:  # moved in: from one of your own accounts, from a vest, or from elsewhere
            source = next((o for o in events if o["account_id"] != acct and o["raw"]["type"] == "transfer" and o["q"] < 0
                           and abs(o["q"] + q) < 1e-3 and abs((date.fromisoformat(o["date"]) - day).days) <= 10
                           and not o.get("matched")), None)
            if source:
                source["matched"] = True
                move_out(source)
                queues[acct] += [dict(l) for l in source["lots"]]
                continue
            vest = _vest_cost(e, vests)
            if vest:
                queues[acct].append({"acquired": vest[0], "date_known": True, "qty": q, "cost": {"per_share": vest[1]}, "old": False})
            else:
                queues[acct].append({"acquired": day, "date_known": False, "qty": q, "cost": {"per_share": None}, "old": False})

    # Lots with no known cost share what's left of the broker's cost basis.
    for acct, h in held.items():
        lots = queues[acct]
        unknown = [l for l in lots if l["cost"]["per_share"] is None]
        if h.get("cost_basis") is None:
            continue
        rest = h["cost_basis"] - sum(l["qty"] * l["cost"]["per_share"] for l in lots if l["cost"]["per_share"] is not None)
        unknown_qty = sum(l["qty"] for l in unknown)
        if unknown_qty > TOL and rest >= 0:
            for l in unknown:
                l["cost"].update(per_share=rest / unknown_qty, estimated=True)
        elif not unknown and abs(rest) > max(1.0, h["cost_basis"] * 0.02):
            reliable[acct] = False  # broker's basis disagrees: average cost, or missing history

    out = {}
    for acct in held:
        out[acct] = queues[acct] if reliable[acct] else None
    return out, sales


def _term(acquired, date_known, old, on_day, window_start):
    start = acquired or window_start
    long_on = one_year_later(start)
    if on_day >= long_on:
        return "long", None
    if old or not date_known:
        return "unknown", None
    return "short", long_on


def analyze(holdings, txns, today=None):
    """Everything the Investments page needs, from holdings and synced transactions."""
    today = today or date.today()
    try:
        window_start = today.replace(year=today.year - 2)
    except ValueError:
        window_start = today - timedelta(days=730)
    inv = [t for t in txns if "investment_transaction_id" in (t.get("raw") or {})]
    inv.sort(key=lambda t: (t["date"], t["id"]))
    vests = [t for t in inv if (t.get("subcategory") or "").startswith("Stock vesting") and t["amount"] and t["raw"].get("quantity")]
    key_of = lambda h: h.get("ticker") or h["name"]
    sp = daily_closes(SP500, today)
    sp_now = sp[-1][1] if sp else None

    taxable = {h["account_id"] for h in holdings if h["tax"] == "taxable"}
    lot_holdings = [h for h in holdings if h["tax"] == "taxable" and h.get("type") != "cash" and not h.get("cash_equivalent")]
    keys = {key_of(h) for h in lot_holdings} | {t["merchant"] for t in inv if t["account_id"] in taxable}
    cash_keys = {key_of(h) for h in holdings if h.get("type") == "cash" or h.get("cash_equivalent")}

    lots_by, sales = {}, []
    for key in keys - cash_keys:
        hs = [h for h in lot_holdings if key_of(h) == key]
        evs = [t for t in inv if t["merchant"] == key and t["account_id"] in taxable]
        if evs and all(abs((t["raw"].get("price") or 1) - 1) < TOL for t in evs) and not hs:
            continue  # a money market fund
        by_acct, sold = build_positions(key, hs, evs, vests, window_start)
        for h in hs:
            lots_by[h["id"]] = by_acct.get(h["account_id"])
        sales += sold

    out = []
    for h in holdings:
        h = dict(h)
        if h["id"] in lots_by:
            raw_lots = lots_by[h["id"]]
            if raw_lots is None:  # can't rebuild: one lot, the broker's total cost, date unknown
                raw_lots = [{"acquired": None, "date_known": False, "qty": h["quantity"], "old": False, "unsure": True,
                             "cost": {"per_share": h["cost_basis"] / h["quantity"] if h.get("cost_basis") is not None and h["quantity"] else None}}]
            lots = []
            for l in raw_lots:
                if l["qty"] <= TOL:
                    continue
                term, long_on = _term(l["acquired"], l["date_known"], l["old"], today, window_start)
                if l.get("unsure"):
                    term = "unknown"
                per = l["cost"]["per_share"]
                basis = None if per is None else per * l["qty"]
                value = h["value"] * l["qty"] / h["quantity"] if h["quantity"] else 0
                lot = {
                    "acquired": l["acquired"].isoformat() if l["acquired"] else None,
                    "before": window_start.isoformat() if l["old"] else None,  # bought before this date
                    "date_known": l["date_known"], "qty": l["qty"], "basis": basis, "value": value,
                    "basis_estimated": bool(l["cost"].get("estimated")) or bool(l.get("unsure")),
                    "gain": None if basis is None else value - basis, "term": term,
                    "long_term_on": long_on.isoformat() if long_on else None,
                }
                if sp_now and l["date_known"] and l["acquired"] and basis:
                    then = close_on(sp, l["acquired"])
                    lot["sp500_value"] = basis * sp_now / then if then else None
                lots.append(lot)
            h["lots"] = sorted(lots, key=lambda l: l["before"] and "0" or l["acquired"] or "1")
            # No basis from the broker (e.g. RSUs at Morgan Stanley): what the lots tell us.
            # A vest's basis is the stock's value that day, which was taxed as pay.
            known = [l for l in lots if l["basis"] is not None]
            if h.get("cost_basis") is None and known:
                if len(known) == len(lots):
                    h["cost_basis"] = sum(l["basis"] for l in known)
                else:
                    h["basis_known"] = sum(l["basis"] for l in known)
                    h["basis_known_qty"] = sum(l["qty"] for l in known)
                    h["basis_known_value"] = sum(l["value"] for l in known)
                    h["basis_unknown_before"] = window_start.isoformat()
            h["lots_rebuilt"] = lots_by[h["id"]] is not None
        out.append(h)

    # Each sale's gain and term, when every lot it sold from has a cost.
    for s in sales:
        day = date.fromisoformat(s["date"])
        basis, terms = 0.0, set()
        s["lot_dates"] = sorted({p["acquired"].isoformat() for p in s["pieces"] if p["acquired"]})
        for p in s.pop("pieces"):
            per = p["cost"]["per_share"]
            basis = None if basis is None or per is None else basis + per * p["qty"]
            terms.add(_term(p["acquired"], p["date_known"], p["old"], day, window_start)[0])
        if s.pop("missing") > 1e-3:
            basis, terms = None, terms | {"unknown"}
        s["basis"] = basis
        s["gain"] = None if basis is None else s["proceeds"] - basis
        s["term"] = terms.pop() if len(terms) == 1 else "unknown" if "unknown" in terms or not terms else "mixed"

    # Every buy and vest, in any account, for wash-sale checks (30 days either side of a loss sale).
    buys = [{"date": t["date"], "ticker": t["merchant"], "account_id": t["account_id"], "qty": _qty(t)}
            for t in inv if (t["raw"].get("quantity") or 0) > 0 and _qty(t) > 0
            and (t["raw"].get("type") in ("buy", "transfer") or t.get("subcategory") == "Retirement contribution")
            and not _is_internal_move(t, inv)]
    for s in sales:
        if s["gain"] is not None and s["gain"] < 0:
            day = date.fromisoformat(s["date"])
            # The shares you sold don't count as buying back: skip the buys they came from.
            s["wash"] = [b for b in buys if b["ticker"] == s["label"] and b["date"] != s["date"]
                         and not (b["account_id"] == s["account_id"] and b["date"] in s["lot_dates"])
                         and abs((date.fromisoformat(b["date"]) - day).days) <= 30]
    return {"holdings": out, "sales": sorted(sales, key=lambda s: s["date"], reverse=True), "buys": buys,
            "window_start": window_start.isoformat(), "today": today.isoformat()}


def _is_internal_move(t, inv):
    """A transfer in that's really shares moving between your own accounts (not a new purchase)."""
    if t["raw"].get("type") != "transfer":
        return False
    day = date.fromisoformat(t["date"])
    return any(o is not t and o["merchant"] == t["merchant"] and o["account_id"] != t["account_id"] and _qty(o) < 0
               and abs(_qty(o) + t["raw"]["quantity"]) < 1e-3 and abs((date.fromisoformat(o["date"]) - day).days) <= 10
               for o in inv)


def history(holdings, today=None):
    """Daily value of today's holdings over the past 2 years (as if held the whole time), next to the S&P 500.

    Only holdings with a price history are in it; the rest are listed in "left_out"."""
    today = today or date.today()
    wanted = {h["id"]: price_ticker(h) for h in holdings if h["value"]}
    series = fetch_all([t for t in wanted.values() if t] + [SP500], today)
    sp = series.pop(SP500)
    used = [h for h in holdings if series.get(wanted.get(h["id"]))]
    left_out = [h for h in holdings if h["value"] and h not in used and h.get("type") != "cash" and not h.get("cash_equivalent")]
    days = [d for d, _ in sp]
    portfolio = []
    for d in days:
        total = 0.0
        for h in used:
            s = series[wanted[h["id"]]]
            then, now = close_on(s, d), s[-1][1]
            total += h["value"] * (then / now) if then else h["value"]  # before it listed: flat
        portfolio.append(round(total, 2))
    return {
        "dates": [d.isoformat() for d in days],
        "sp500": [round(c, 2) for _, c in sp],
        "portfolio": portfolio,
        "covered": sum(h["value"] for h in used),
        "stand_ins": sorted({f"{h.get('ticker') or h['name']} → {wanted[h['id']]}" for h in used if wanted[h["id"]] != h.get("ticker")}),
        "left_out": [{"name": h.get("ticker") or h["name"], "value": h["value"]} for h in left_out],
    }


# ---------- Retirement accounts ----------

def monthly_closes(ticker, since):
    """Month-end closes from `since` to now, for long comparisons. [] if Yahoo has none."""
    key = (ticker, "monthly", since, date.today())
    if key not in _closes:
        start = datetime.combine(since, datetime.min.time())
        try:
            resp = requests.get(
                f"https://query1.finance.yahoo.com/v8/finance/chart/{ticker}",
                params={"period1": int(start.timestamp()), "period2": int(datetime.now().timestamp()), "interval": "1mo"},
                headers={"User-Agent": "Mozilla/5.0"}, timeout=20,
            )
            result = resp.json()["chart"]["result"][0]
            stamps, closes = result["timestamp"], result["indicators"]["quote"][0]["close"]
            _closes[key] = [(datetime.fromtimestamp(s).date(), c) for s, c in zip(stamps, closes) if c]
        except Exception:
            _closes[key] = []
    return _closes[key]


def retirement(holdings, accounts, txns, entered, today=None):
    """How much each 401(k)/IRA has grown: its value minus everything put in.

    Contributions come from Plaid (the last 2 years) and, for earlier years, from what you entered
    (e.g. W-2 box 12 code D, which is only your own part, so an employer match % is added on top).
    A year you entered replaces Plaid's for that year. Also: what the same contributions, on the
    same dates, would be worth in the S&P 500."""
    today = today or date.today()
    value = {}
    for h in holdings:
        if h["tax"] != "taxable":
            value[h["account_id"]] = value.get(h["account_id"], 0) + h["value"]
    out = []
    for acct, v in value.items():
        a = accounts.get(acct, {})
        plaid = [(date.fromisoformat(t["date"]), -t["amount"]) for t in txns
                 if t["account_id"] == acct and t.get("subcategory") == "Retirement contribution" and t["amount"] < 0]
        mine = (entered or {}).get(acct) or {}
        years = {int(y): float(x) for y, x in (mine.get("years") or {}).items()}
        match = float(mine.get("match_pct") or 0) / 100
        floor = float(mine.get("match_floor") or 0)  # e.g. Google: the greater of 100% of the first $3,000 or 50%
        flows = [(d, x) for d, x in plaid if d.year not in years]
        for y, x in years.items():
            total = x + max(min(x, floor), x * match)
            # Spread a year's contributions over its paychecks: the 15th of each month (or up to today).
            months = [date(y, m, 15) for m in range(1, 13) if date(y, m, 15) <= today] or [date(y, 1, 15)]
            flows += [(d, total / len(months)) for d in months]
        put_in = sum(x for _, x in flows)
        sp_value = None
        if flows:
            sp = monthly_closes(SP500, min(d for d, _ in flows) - timedelta(days=40))
            now = daily_closes(SP500, today)
            if sp and now:
                sp_value = sum(x * now[-1][1] / (close_on(sp, d) or sp[0][1]) for d, x in flows)
        by_year = {}
        for d, x in flows:
            by_year[d.year] = by_year.get(d.year, 0) + x
        out.append({
            "account_id": acct, "institution": a.get("institution"), "name": a.get("name"), "subtype": a.get("subtype"),
            "value": v, "put_in": put_in if flows else None, "growth": v - put_in if flows else None,
            "sp500_value": sp_value, "by_year": {str(y): round(x, 2) for y, x in sorted(by_year.items())},
            "entered_years": sorted(years), "match_pct": match * 100, "match_floor": floor, "source": mine.get("source"),
            "employee": sum(years.values()),  "plaid_from": min((d for d, _ in plaid), default=None) and min(d for d, _ in plaid).isoformat(),
        })
    return sorted(out, key=lambda r: -r["value"])
