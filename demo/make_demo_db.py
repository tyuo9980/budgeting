"""Make demo/demo.db: a made-up person's banks, card, brokerage, RSUs and 401(k), for screenshots and trying the app.

Every account, merchant amount and paycheck here is invented. Stock prices are real (Yahoo Finance), so the
Investments and Tax planning pages have real price history to work with.

    .venv\\Scripts\\python demo\\make_demo_db.py
    set BUDGET_DB=demo\\demo.db
    .venv\\Scripts\\python -m uvicorn app:app --port 8002

It writes no Plaid items (bank logins), so the app has nothing to sync.
"""
import os
import random
import sys
import uuid
from datetime import date, timedelta
from pathlib import Path

HERE = Path(__file__).parent
os.environ["BUDGET_DB"] = str(HERE / "demo.db")
sys.path.insert(0, str(HERE.parent))
import db  # noqa: E402
import investments as inv  # noqa: E402

rnd = random.Random(7)
TODAY = date.today()
START = TODAY.replace(year=TODAY.year - 2)


def uid():
    return uuid.UUID(int=rnd.getrandbits(128)).hex


def months_back(n):
    """The first of each month, oldest first, for the last n months (including this one)."""
    y, m, out = TODAY.year, TODAY.month, []
    for _ in range(n):
        out.append(date(y, m, 1))
        y, m = (y, m - 1) if m > 1 else (y - 1, 12)
    return out[::-1]


def month_end(d):
    return (d.replace(day=28) + timedelta(days=4)).replace(day=1) - timedelta(days=1)


# ---------- Banks and accounts ----------

ITEMS = {
    "maple": "Maple Bank", "summit": "Summit Card", "harbor": "Harbor Investing",
    "acme_equity": "Acme Equity Awards", "acme_401k": "Acme 401(k) Plan",
}
ACCOUNTS = [  # key, item, name, mask, type, subtype
    ("checking", "maple", "Everyday Checking", "4821", "depository", "checking"),
    ("savings", "maple", "High Yield Savings", "9034", "depository", "savings"),
    ("card", "summit", "Summit Rewards Card", "1177", "credit", "credit card"),
    ("brokerage", "harbor", "Individual Brokerage", "6620", "investment", "brokerage"),
    ("roth", "harbor", "Roth IRA", "6631", "investment", "roth"),
    ("equity", "acme_equity", "Stock Plan", "2045", "investment", "stock plan"),
    ("k401", "acme_401k", "Acme 401(k)", "7310", "investment", "401k"),
]
item_id = {k: "demo-item-" + k for k in ITEMS}
acct_id = {a[0]: "demo-acct-" + a[0] for a in ACCOUNTS}
acct_item = {a[0]: a[1] for a in ACCOUNTS}

txns = []


def add(acct, day, merchant, amount, category, subcategory, name=None):
    """A bank or card transaction. amount: positive = money out, negative = money in (Plaid's way)."""
    if day > TODAY:
        return
    tid = uid()
    raw = {"transaction_id": tid, "account_id": acct_id[acct], "amount": amount, "date": day.isoformat(),
           "name": name or merchant, "merchant_name": merchant, "pending": False}
    txns.append({
        "id": tid, "item_id": item_id[acct_item[acct]], "account_id": acct_id[acct], "institution": ITEMS[acct_item[acct]],
        "date": day.isoformat(), "datetime": None, "name": name or merchant, "merchant": merchant,
        "amount": round(amount, 2), "currency": "USD", "category": category, "subcategory": subcategory,
        "pending": day >= TODAY - timedelta(days=1), "channel": "in store", "raw": raw,
    })


# ---------- Spending, pay and transfers (about 15 months) ----------

SALARY = 165_000
NET_CHECK = 4_385.00  # take-home of a 1/24 paycheck after tax and 401(k)
EAT = ["Joe's Pizza", "Sweetgreen", "Chipotle", "Shake Shack", "Pho Saigon", "Taqueria El Sol", "Sushi Den",
       "The Local Tavern", "Thai Basil", "Bluebird Diner"]
COFFEE = ["Blue Bottle Coffee", "Starbucks", "Corner Cafe"]
GROCERY = ["Trader Joe's", "Whole Foods Market", "Green Valley Market"]
SHOP = ["Amazon", "Target", "Uniqlo", "Best Buy", "IKEA", "Home Depot"]
RIDE = ["Uber", "Lyft"]

card_by_month = {}
for first in months_back(15):
    last = month_end(first)
    days = [first + timedelta(days=i) for i in range((last - first).days + 1)]
    spent = 0.0

    def card(day, merchant, amount, cat, sub):
        global spent
        if day <= TODAY:
            add("card", day, merchant, amount, cat, sub)
            spent += amount

    add("checking", first, "Parkside Apartments", 2350.00, "Rent and utilities", "Rent", "PARKSIDE APTS RENT")
    add("checking", first + timedelta(days=11), "City Power & Light", round(rnd.uniform(55, 140), 2), "Rent and utilities", "Gas and electricity")
    card(first + timedelta(days=4), "Fiberlink Internet", 65.00, "Rent and utilities", "Internet and cable")
    card(first + timedelta(days=8), "Cellular Co", 35.00, "Rent and utilities", "Telephone")
    card(first + timedelta(days=2), "Netflix", 15.49, "Entertainment", "Tv and movies")
    card(first + timedelta(days=17), "Spotify", 11.99, "Entertainment", "Music and audio")
    card(first + timedelta(days=5), "Ironworks Gym", 49.00, "Personal care", "Gyms and fitness centers")
    for d in days:
        wd = d.weekday()
        if wd in (5, 6) and rnd.random() < 0.8:
            card(d, rnd.choice(GROCERY), round(rnd.uniform(35, 140), 2), "Food and drink", "Groceries")
        if rnd.random() < 0.42:
            card(d, rnd.choice(EAT), round(rnd.uniform(14, 78), 2), "Food and drink", "Restaurant")
        if wd < 5 and rnd.random() < 0.45:
            card(d, rnd.choice(COFFEE), round(rnd.uniform(4.5, 8.5), 2), "Food and drink", "Coffee")
        if rnd.random() < 0.22:
            card(d, rnd.choice(RIDE), round(rnd.uniform(11, 42), 2), "Transportation", "Taxis and ride shares")
        if wd < 5 and rnd.random() < 0.5:
            card(d, "Metro Transit", 2.90, "Transportation", "Public transit")
        if rnd.random() < 0.13:
            card(d, rnd.choice(SHOP), round(rnd.uniform(12, 160), 2), "General merchandise", "Other general merchandise")
    if rnd.random() < 0.35:
        card(first + timedelta(days=rnd.randint(1, 25)), "CVS Pharmacy", round(rnd.uniform(9, 60), 2), "Medical", "Pharmacies and supplements")
    if first.month in (3, 7, 10, 12):
        card(first + timedelta(days=9), "Delta Air Lines", round(rnd.uniform(280, 520), 2), "Travel", "Flights")
        card(first + timedelta(days=20), "Airbnb", round(rnd.uniform(380, 900), 2), "Travel", "Lodging")
    card_by_month[first] = spent

    for payday in (first + timedelta(days=14), last):
        add("checking", payday, "Acme Corp", -NET_CHECK, "Income", "Salary", "ACME CORP PAYROLL")
    add("savings", last, "Maple Bank", -round(rnd.uniform(70, 110), 2), "Income", "Interest earned", "INTEREST PAYMENT")
    add("checking", first + timedelta(days=3), "Harbor Investing", 1500.00, "Transfer out", "Investment and retirement funds", "HARBOR INVESTING TRANSFER")
    add("checking", first + timedelta(days=16), "Maple Bank", 1000.00, "Transfer out", "Savings", "TRANSFER TO SAVINGS")
    add("savings", first + timedelta(days=16), "Maple Bank", -1000.00, "Transfer in", "Account transfer", "TRANSFER FROM CHECKING")

# Pay each month's card bill early the next month.
for first, spent in card_by_month.items():
    due = month_end(first) + timedelta(days=12)
    add("checking", due, "Summit Card", round(spent, 2), "Loan payments", "Credit card payment", "SUMMIT CARD AUTOPAY")
    add("card", due, "Summit Card", -round(spent, 2), "Loan payments", "Credit card payment", "PAYMENT THANK YOU")


# ---------- Investments (real prices) ----------

TICKERS = ["VTI", "VXUS", "AAPL", "NVDA", "MSFT", "VFFVX", "NKE", "INTC", "PFE", "TGT", "LULU", "DIS", "UPS"]
prices = inv.fetch_all(TICKERS, TODAY)
missing = [t for t in ("VTI", "VXUS", "AAPL", "NVDA", "MSFT", "VFFVX") if not prices.get(t)]
if missing:
    sys.exit(f"No prices from Yahoo Finance for {missing}; try again later.")


def px(ticker, day):
    return inv.close_on(prices[ticker], day) or prices[ticker][0][1]


def now(ticker):
    return prices[ticker][-1][1]


# A stock that's down a lot over the last 8 months, so there's a loss to harvest.
loser = min((t for t in ("NKE", "INTC", "PFE", "TGT", "LULU", "DIS", "UPS") if prices.get(t)),
            key=lambda t: now(t) / px(t, TODAY - timedelta(days=240)))

inv_txns, lots = [], {}  # lots: (acct, ticker) -> FIFO [[qty, cost per share, day]]


def inv_add(acct, day, ticker, type_, subtype, qty, amount, price, name, category="Investments", subcategory=None):
    tid = uid()
    raw = {"account_id": acct_id[acct], "amount": amount, "cancel_transaction_id": None, "date": day.isoformat(), "fees": 0,
           "investment_transaction_id": tid, "iso_currency_code": "USD", "name": name, "price": price, "quantity": qty,
           "security_id": "demo-sec-" + ticker, "subtype": subtype, "transaction_datetime": None, "type": type_,
           "unofficial_currency_code": None}
    inv_txns.append({
        "id": tid, "item_id": item_id[acct_item[acct]], "account_id": acct_id[acct], "institution": ITEMS[acct_item[acct]],
        "date": day.isoformat(), "datetime": None, "name": name, "merchant": ticker, "amount": amount, "currency": "USD",
        "category": category, "subcategory": subcategory or subtype.capitalize(), "pending": False, "channel": None,
        "quantity": qty, "price": price, "raw": raw,
    })


def buy(acct, day, ticker, dollars):
    p = px(ticker, day)
    q = round(dollars / p, 4)
    inv_add(acct, day, ticker, "buy", "buy", q, round(q * p, 2), round(p, 2), f"Buy {q} shares of {ticker}")
    lots.setdefault((acct, ticker), []).append([q, p, day])


def sell(acct, day, ticker, q):
    p = px(ticker, day)
    inv_add(acct, day, ticker, "sell", "sell", -q, -round(q * p, 2), round(p, 2), f"Sell {q} shares of {ticker}")
    queue = lots[(acct, ticker)]
    while q > 1e-9:
        n = min(q, queue[0][0])
        queue[0][0] -= n
        q -= n
        if queue[0][0] <= 1e-9:
            queue.pop(0)


def trading_day(d):
    while d.weekday() >= 5:
        d += timedelta(days=1)
    return d


# Monthly index fund buys for 2 years, a few single stocks, and this year's sales.
d = trading_day(START + timedelta(days=10))
while d <= TODAY:
    buy("brokerage", d, "VTI", 900)
    buy("brokerage", d, "VXUS", 350)
    if d.month % 4 == 0:
        inv_add("brokerage", d + timedelta(days=12), "VTI", "cash", "dividend", 0, -round(rnd.uniform(60, 120), 2), 0, "VTI DIVIDEND",
                subcategory="Dividend")
    d = trading_day((d.replace(day=1) + timedelta(days=32)).replace(day=10))
buy("brokerage", trading_day(START + timedelta(days=40)), "AAPL", 6000)
buy("brokerage", trading_day(START + timedelta(days=95)), "NVDA", 5000)
buy("brokerage", trading_day(TODAY - timedelta(days=150)), "NVDA", 3000)
buy("brokerage", trading_day(TODAY - timedelta(days=240)), loser, 7000)
buy("brokerage", trading_day(TODAY - timedelta(days=200)), loser, 3000)
sell("brokerage", trading_day(date(TODAY.year, 3, 12)), "AAPL", round(lots[("brokerage", "AAPL")][0][0] * 0.4, 4))
sell("brokerage", trading_day(date(TODAY.year, 9, 18)), loser, round(lots[("brokerage", loser)][0][0] * 0.5, 4))

# RSUs: quarterly vests in the stock plan, valued at that day's close (taxed as pay).
vested = 0
for y in (TODAY.year - 2, TODAY.year - 1, TODAY.year):
    for m in (2, 5, 8, 11):
        day = trading_day(date(y, m, 25))
        if START <= day <= TODAY:
            q = 32
            inv_add("equity", day, "MSFT", "transfer", "transfer", q, -round(q * px("MSFT", day), 2), None, "RESTRICTED STOCK LAPSE",
                    category="Income", subcategory="Stock vesting")
            inv_txns[-1]["raw"]["amount"] = 0
            lots.setdefault(("equity", "MSFT"), []).append([q, px("MSFT", day), day])
            vested += q
sell("equity", trading_day(date(TODAY.year, 6, 4)), "MSFT", 40)

# 401(k): twice-monthly contributions (yours plus the match) into a target-date fund.
k_shares, k_in = 0.0, 0.0
for first in months_back(25):
    for day in (first + timedelta(days=14), month_end(first)):
        if START <= day <= TODAY:
            amt = 1_100.00
            inv_add("k401", day, "Target Retirement 2055", "cash", "contribution", 0, -amt, None, "CONTRIBUTION",
                    category="Income", subcategory="Retirement contribution")
            k_shares += amt / px("VFFVX", day)
            k_in += amt


# ---------- Holdings ----------

holdings = []


def holding(acct, ticker, name, type_, qty, price, cost_basis):
    a = next(x for x in ACCOUNTS if x[0] == acct)
    holdings.append({
        "id": f"demo-hold-{acct}-{ticker}", "item_id": item_id[a[1]], "account_id": acct_id[acct], "institution": ITEMS[a[1]],
        "account_name": a[2], "account_subtype": a[5], "tax": inv.tax_treatment(a[5]), "security_id": "demo-sec-" + ticker,
        "ticker": ticker if type_ not in ("cash", "mutual fund") or ticker.isupper() else None, "name": name, "type": type_,
        "cash_equivalent": type_ == "cash", "quantity": round(qty, 4), "price": round(price, 2),
        "price_as_of": TODAY.isoformat(), "value": round(qty * price, 2),
        "cost_basis": None if cost_basis is None else round(cost_basis, 2), "currency": "USD",
    })


NAMES = {"VTI": ("Vanguard Total Stock Market ETF", "etf"), "VXUS": ("Vanguard Total International Stock ETF", "etf"),
         "AAPL": ("Apple Inc.", "equity"), "NVDA": ("NVIDIA Corporation", "equity"), "MSFT": ("Microsoft Corporation", "equity")}
for (acct, ticker), queue in lots.items():
    q = sum(l[0] for l in queue)
    if q <= 1e-6:
        continue
    name, type_ = NAMES.get(ticker, (ticker, "equity"))
    basis = None if acct == "equity" else sum(l[0] * l[1] for l in queue)  # RSUs: the broker sends no basis
    holding(acct, ticker, name, type_, q, now(ticker), basis)
holding("brokerage", "CASH", "Cash", "cash", 1, 1240.55, 1240.55)
holding("roth", "VTI", "Vanguard Total Stock Market ETF", "etf", 58.2, now("VTI"), 11_400)
holding("roth", "VXUS", "Vanguard Total International Stock ETF", "etf", 95.0, now("VXUS"), 5_300)
holding("k401", "Target Retirement 2055 Trust", "Vanguard Target Retirement 2055 Trust", "mutual fund", k_shares, now("VFFVX"), None)
holdings[-1]["ticker"] = None


# ---------- Balances, settings, write ----------

value_of = {}
for h in holdings:
    value_of[h["account_id"]] = value_of.get(h["account_id"], 0) + h["value"]
balance = {"checking": 6_240.18, "savings": 28_512.40, "card": 1_318.77}
accounts = []
for key, item, name, mask, type_, subtype in ACCOUNTS:
    accounts.append({"id": acct_id[key], "item_id": item_id[item], "institution": ITEMS[item], "name": name, "mask": mask,
                     "type": type_, "subtype": subtype, "balance": round(balance.get(key, value_of.get(acct_id[key], 0)), 2)})

snaps = []
for i in range(120, -1, -1):
    day = TODAY - timedelta(days=i)
    mkt = px("VTI", day) / now("VTI")
    snaps.append({"id": day.isoformat(), "date": day.isoformat(), "time": f"{day.isoformat()}T11:00:00Z", "accounts": {
        a["id"]: round(a["balance"] * (mkt if a["type"] == "investment" else 1) + (0 if a["type"] == "investment" else (120 - i) * -15), 2)
        for a in accounts}})

settings = {"id": "investments", "taxSalary": SALARY, "taxPlace": "ca", "payFrequency": "semimonthly"}

path = Path(os.environ["BUDGET_DB"])
path.unlink(missing_ok=True)
db.DB_PATH = path
db.put_docs("accounts", accounts)
db.put_docs("transactions", txns + inv_txns)
db.put_docs("holdings", holdings)
db.put_docs("balances", snaps)
db.put_docs("settings", [settings])
print(f"Wrote {path}: {len(txns)} transactions, {len(inv_txns)} investment transactions, {len(holdings)} holdings "
      f"(loss to harvest: {loser}, 401k put in ${k_in:,.0f})")
