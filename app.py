"""Budgeting app backend.

Run:  uvicorn app:app --port 8000
Then open http://localhost:8000
"""
import asyncio
import os
import threading
from contextlib import asynccontextmanager
from datetime import datetime, timedelta
from pathlib import Path

import requests
from dotenv import load_dotenv
from fastapi import FastAPI, HTTPException
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

import db
import investments
from plaid_client import PlaidError, call

load_dotenv()

SYNC_AT = os.getenv("SYNC_AT", "06:00")  # daily sync time on this PC's clock; empty turns the schedule off
sync_lock = threading.Lock()
STATIC = Path(__file__).parent / "static"


# ---------- Sync ----------

def pretty(code):
    """FOOD_AND_DRINK -> Food and drink"""
    return code.replace("_", " ").capitalize() if code else None


def to_doc(t, item):
    """Turn a Plaid transaction into the shape this app stores."""
    # Exact time if the bank gave one. Banks with no time send midnight UTC, which we treat as missing.
    when = t.get("authorized_datetime") or t.get("datetime")
    if when and when.endswith("T00:00:00Z"):
        when = None
    pfc = t.get("personal_finance_category") or {}
    primary = pfc.get("primary") or ""
    detailed = (pfc.get("detailed") or "").removeprefix(primary + "_")
    return {
        "id": t["transaction_id"],
        "item_id": item["id"],
        "account_id": t["account_id"],
        "institution": item.get("institution"),
        "date": t["date"],
        "datetime": when,  # UTC, e.g. 2026-12-05T19:24:00Z, or None
        "name": t["name"],
        "merchant": t.get("merchant_name") or t["name"],
        "amount": t["amount"],  # Plaid convention: positive = money out, negative = money in
        "currency": t.get("iso_currency_code"),
        "category": pretty(primary) or "Uncategorized",
        "subcategory": pretty(detailed),
        "pending": t["pending"],
        "channel": t.get("payment_channel"),
        "raw": t,  # the full Plaid record, in case you want more fields later
    }


def save_transactions(docs):
    """Save synced transactions, keeping any category you picked by hand (category_override)."""
    old = {d["id"]: d for d in db.all_docs("transactions")}
    for d in docs:
        if old.get(d["id"], {}).get("category_override"):
            d["category_override"] = old[d["id"]]["category_override"]
    db.put_docs("transactions", docs)


def to_account(a, item):
    return {
        "id": a["account_id"],
        "item_id": item["id"],
        "institution": item.get("institution"),
        "name": a.get("name"),
        "mask": a.get("mask"),
        "type": a.get("type"),
        "subtype": a.get("subtype"),
        "balance": (a.get("balances") or {}).get("current"),
    }


def sync_item(item):
    """Pull everything new since the item's saved cursor.

    Pages are collected first and only saved once the whole run succeeds,
    as Plaid recommends. If the data changes mid-run, start over from the
    saved cursor.
    """
    for _attempt in range(3):
        cursor = item.get("cursor")
        added, modified, removed = [], [], []
        try:
            while True:
                args = {"access_token": item["access_token"], "count": 500}
                if cursor:
                    args["cursor"] = cursor
                page = call("/transactions/sync", **args)
                added += page["added"]
                modified += page["modified"]
                removed += page["removed"]
                cursor = page["next_cursor"]
                if not page["has_more"]:
                    break
        except PlaidError as e:
            if e.code == "TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION":
                continue
            raise
        save_transactions([to_doc(t, item) for t in added + modified])
        db.delete_docs("transactions", [r["transaction_id"] for r in removed])
        # /accounts/get lists every shared account, including ones with no transactions yet.
        accounts = call("/accounts/get", access_token=item["access_token"])["accounts"]
        db.put_docs("accounts", [to_account(a, item) for a in accounts])
        item["cursor"] = cursor
        return {"added": len(added), "modified": len(modified), "removed": len(removed)}
    raise RuntimeError("Plaid data kept changing during sync; try again shortly")


price_cache = {}


def close_price(ticker, day):
    """Closing price on the last trading day on or before `day`, from Yahoo Finance. None if unavailable."""
    if (ticker, day) not in price_cache:
        start = datetime.combine(day, datetime.min.time()) - timedelta(days=7)
        end = datetime.combine(day, datetime.min.time()) + timedelta(days=1)
        try:
            resp = requests.get(
                f"https://query1.finance.yahoo.com/v8/finance/chart/{ticker}",
                params={"period1": int(start.timestamp()), "period2": int(end.timestamp()), "interval": "1d"},
                headers={"User-Agent": "Mozilla/5.0"}, timeout=20,
            )
            closes = resp.json()["chart"]["result"][0]["indicators"]["quote"][0]["close"]
            price_cache[(ticker, day)] = [c for c in closes if c][-1]
        except Exception:
            price_cache[(ticker, day)] = None
    return price_cache[(ticker, day)]


def investment_doc(t, item, securities, stock_plan_accounts):
    """Turn a Plaid investment transaction (401k contribution, buy, dividend...) into our shape.

    Two kinds count as income: retirement contributions, and stock vesting (RSUs), which
    Plaid reports with no price, so they're valued at that day's closing price.
    """
    security = securities.get(t.get("security_id")) or {}
    label = security.get("ticker_symbol") or security.get("name")
    category, subcategory, amount = "Investments", pretty(t.get("subtype") or t.get("type")), t["amount"]
    if t.get("subtype") == "contribution":
        category, subcategory = "Income", "Retirement contribution"
    is_vest = "RESTRICTED STOCK LAPSE" in t["name"].upper() or (
        t["account_id"] in stock_plan_accounts and t.get("type") == "transfer" and (t.get("quantity") or 0) > 0)
    if is_vest:
        ticker = security.get("ticker_symbol")
        price = ticker and close_price(ticker, datetime.fromisoformat(t["date"]).date())
        category, subcategory = "Income", "Stock vesting" if price else "Stock vesting (no price found)"
        amount = -round(t["quantity"] * (price or 0), 2)  # negative = money in
    return {
        "id": t["investment_transaction_id"],
        "item_id": item["id"],
        "account_id": t["account_id"],
        "institution": item.get("institution"),
        "date": t["date"],
        "datetime": None,
        "name": t["name"],
        "merchant": label or t["name"],
        "amount": amount,  # positive = cash used (e.g. a buy), negative = cash received (e.g. a sale)
        "currency": t.get("iso_currency_code"),
        "category": category,
        "subcategory": subcategory,
        "pending": False,
        "channel": None,
        "quantity": t.get("quantity"),
        "price": t.get("price"),
        "raw": t,
    }


def sync_investments(item):
    """Pull investment activity for the past 2 years. Plaid has no cursor here, so refetch the window.

    Returns how many were saved, or a note if this bank hasn't shared investment data yet.
    """
    end = datetime.now().date()
    start = end.replace(year=end.year - 2)
    found, securities, offset = [], {}, 0
    try:
        while True:
            page = call("/investments/transactions/get", access_token=item["access_token"],
                        start_date=start.isoformat(), end_date=end.isoformat(),
                        options={"count": 500, "offset": offset})
            found += page["investment_transactions"]
            securities.update({s["security_id"]: s for s in page["securities"]})
            offset = len(found)
            if offset >= page["total_investment_transactions"]:
                break
    except PlaidError as e:
        if e.code == "ADDITIONAL_CONSENT_REQUIRED":
            item["needs_investments_consent"] = True
            return "needs approval"
        if e.code in ("PRODUCT_NOT_READY", "NO_INVESTMENT_ACCOUNTS", "PRODUCTS_NOT_SUPPORTED"):
            return e.code.lower().replace("_", " ")
        raise
    item["needs_investments_consent"] = False
    stock_plans = {a["id"] for a in db.all_docs("accounts") if a["item_id"] == item["id"] and a["subtype"] == "stock plan"}
    save_transactions([investment_doc(t, item, securities, stock_plans) for t in found])
    return len(found)


def to_holding(h, security, account, item):
    return {
        "id": f"{h['account_id']}:{h['security_id']}",
        "item_id": item["id"],
        "account_id": h["account_id"],
        "institution": item.get("institution"),
        "account_name": (account or {}).get("name"),
        "account_subtype": (account or {}).get("subtype"),
        "tax": investments.tax_treatment((account or {}).get("subtype")),
        "security_id": h["security_id"],
        "ticker": security.get("ticker_symbol"),
        "name": security.get("name") or security.get("ticker_symbol") or "Unknown",
        "type": security.get("type"),
        "cash_equivalent": bool(security.get("is_cash_equivalent")),
        "quantity": h["quantity"],
        "price": h["institution_price"],
        "price_as_of": h.get("institution_price_as_of") or security.get("close_price_as_of"),
        "value": h["institution_value"],
        "cost_basis": h.get("cost_basis"),
        "currency": h.get("iso_currency_code"),
    }


def sync_holdings(item):
    """Replace this bank's holdings with what it reports today. Returns how many, or a note."""
    try:
        resp = call("/investments/holdings/get", access_token=item["access_token"])
    except PlaidError as e:
        if e.code == "ADDITIONAL_CONSENT_REQUIRED":
            item["needs_investments_consent"] = True
            return "needs approval"
        if e.code in ("PRODUCT_NOT_READY", "NO_INVESTMENT_ACCOUNTS", "PRODUCTS_NOT_SUPPORTED"):
            return e.code.lower().replace("_", " ")
        raise
    securities = {s["security_id"]: s for s in resp["securities"]}
    accounts = {a["id"]: a for a in db.all_docs("accounts")}
    docs = [to_holding(h, securities.get(h["security_id"], {}), accounts.get(h["account_id"]), item) for h in resp["holdings"]]
    db.delete_docs("holdings", [h["id"] for h in db.all_docs("holdings") if h["item_id"] == item["id"]])
    db.put_docs("holdings", docs)
    return len(docs)


def save_balances():
    """Save every account's balance after each sync, so net worth has a history.
    Plaid only gives today's balances, so the history starts the first time this runs."""
    now = datetime.now().isoformat(timespec="seconds")
    db.put_docs("balances", [{"id": now, "date": now[:10], "time": now,
                              "accounts": {a["id"]: a["balance"] for a in db.all_docs("accounts")}}])


def sync_all():
    with sync_lock:
        results = {}
        for item in db.all_docs("items"):
            try:
                result = sync_item(item)
                # Only banks with investment accounts (401k, brokerage) have investment activity.
                accounts = [a for a in db.all_docs("accounts") if a["item_id"] == item["id"]]
                if any(a["type"] == "investment" for a in accounts):
                    result["investments"] = sync_investments(item)
                    result["holdings"] = sync_holdings(item)
                results[item.get("institution") or item["id"]] = result
                item["last_error"] = None
            except Exception as e:  # keep going with the other banks
                results[item.get("institution") or item["id"]] = {"error": str(e)}
                item["last_error"] = str(e)
            item["last_synced"] = datetime.now().isoformat(timespec="seconds")
            db.put_docs("items", [item])
        save_balances()
        return results


def seconds_until(clock):
    """Seconds from now until the next time the PC's clock reads `clock` (HH:MM)."""
    hour, minute = map(int, clock.split(":"))
    now = datetime.now()
    nxt = now.replace(hour=hour, minute=minute, second=0, microsecond=0)
    if nxt <= now:
        nxt += timedelta(days=1)
    return (nxt - now).total_seconds()


async def scheduled_sync():
    """Sync once at startup, then every day at SYNC_AT."""
    while True:
        try:
            await asyncio.to_thread(sync_all)
        except Exception as e:
            print("Scheduled sync failed:", e)
        await asyncio.sleep(seconds_until(SYNC_AT))


@asynccontextmanager
async def lifespan(_app):
    task = asyncio.create_task(scheduled_sync()) if SYNC_AT else None
    yield
    if task:
        task.cancel()


app = FastAPI(lifespan=lifespan)


@app.middleware("http")
async def no_stale_files(request, call_next):
    """Make the browser check for a newer app.js/rules.js on every load, so changes show up on refresh."""
    response = await call_next(request)
    if request.url.path == "/" or request.url.path.startswith("/static"):
        response.headers["Cache-Control"] = "no-cache"
    return response


# ---------- API ----------

@app.exception_handler(PlaidError)
async def plaid_error(_request, e):
    return JSONResponse(status_code=400, content={"detail": str(e)})


@app.post("/api/link-token")
def create_link_token(item_id: str | None = None):
    """A token to connect a new bank, or with item_id, to ask an existing bank for investment data."""
    args = dict(
        client_name="My Budget",
        user={"client_user_id": "me"},
        country_codes=os.getenv("PLAID_COUNTRY_CODES", "US,CA").split(","),
        language="en",
        additional_consented_products=["investments"],
    )
    if item_id:
        item = db.get_doc("items", item_id)
        if not item:
            raise HTTPException(404)
        args["access_token"] = item["access_token"]  # update mode
    else:
        args.update(products=["transactions"], transactions={"days_requested": 730})
    resp = call("/link/token/create", **args)
    return {"link_token": resp["link_token"]}


class Exchange(BaseModel):
    public_token: str
    institution: str | None = None


@app.post("/api/exchange")
def exchange(body: Exchange):
    resp = call("/item/public_token/exchange", public_token=body.public_token)
    item = {
        "id": resp["item_id"],
        "access_token": resp["access_token"],
        "institution": body.institution,
        "cursor": None,
    }
    db.put_docs("items", [item])
    return {"ok": True}


@app.get("/api/items")
def list_items():
    hidden = {"access_token", "cursor"}
    return [{k: v for k, v in item.items() if k not in hidden} for item in db.all_docs("items")]


@app.delete("/api/items/{item_id}")
def remove_item(item_id: str):
    """Disconnect a bank and delete its data from this app."""
    item = db.get_doc("items", item_id)
    if not item:
        raise HTTPException(404)
    call("/item/remove", access_token=item["access_token"])
    for table in ("transactions", "accounts", "holdings"):
        db.delete_docs(table, [d["id"] for d in db.all_docs(table) if d["item_id"] == item_id])
    db.delete_docs("items", [item_id])
    return {"ok": True}


@app.post("/api/sync")
def sync_now():
    return sync_all()


@app.get("/api/transactions")
def list_transactions():
    txns = db.all_docs("transactions")
    for t in txns:
        t.pop("raw", None)
    return sorted(txns, key=lambda t: t["date"], reverse=True)


class CategoryOverride(BaseModel):
    category: str | None = None  # None goes back to the bank's category
    subcategory: str | None = None


@app.put("/api/transactions/{txn_id}/category")
def override_category(txn_id: str, body: CategoryOverride):
    """Set your own category for one transaction. Plaid's category stays in "category"."""
    t = db.get_doc("transactions", txn_id)
    if not t:
        raise HTTPException(404)
    t["category_override"] = {"category": body.category, "subcategory": body.subcategory} if body.category else None
    db.put_docs("transactions", [t])
    return {"ok": True}


@app.get("/api/accounts")
def list_accounts():
    return db.all_docs("accounts")


@app.get("/api/balances")
def list_balances():
    """Every sync's balances, oldest first."""
    return sorted(db.all_docs("balances"), key=lambda b: b.get("time") or b["date"])


# ---------- Investments ----------

def holdings_with_overrides():
    """Holdings, with any cost basis you typed in (Plaid has none for some, like RSUs) in place of the broker's."""
    mine = (db.get_doc("settings", "investments") or {}).get("basis") or {}
    out = []
    for h in db.all_docs("holdings"):
        if h["id"] in mine:
            h = {**h, "cost_basis": mine[h["id"]], "basis_from_you": True}
        out.append(h)
    return out


def retirement_rows():
    entered = (db.get_doc("settings", "investments") or {}).get("contributions") or {}
    accounts = {a["id"]: a for a in db.all_docs("accounts")}
    return investments.retirement(holdings_with_overrides(), accounts, db.all_docs("transactions"), entered)


def holdings_with_contributions():
    """Holdings, where a 401(k)/IRA with no broker basis uses what went into it (yours plus match) as its basis,
    split across the account's holdings by value."""
    rows = [r for r in retirement_rows() if r.get("put_in")]
    put_in = {r["account_id"]: r["put_in"] for r in rows}
    sp500 = {r["account_id"]: r.get("sp500_value") for r in rows}
    hs = holdings_with_overrides()
    invested = {}
    for h in hs:
        if h["account_id"] in put_in and not h.get("cash_equivalent") and h.get("type") != "cash":
            invested[h["account_id"]] = invested.get(h["account_id"], 0) + (h.get("value") or 0)
    out = []
    for h in hs:
        acct = h["account_id"]
        if h.get("cost_basis") is None and invested.get(acct) and not h.get("cash_equivalent") and h.get("type") != "cash":
            share = (h.get("value") or 0) / invested[acct]
            h = {**h, "cost_basis": put_in[acct] * share, "basis_from_contributions": True,
                 "contributions_sp500_value": sp500[acct] * share if sp500.get(acct) else None}
        out.append(h)
    return out


@app.get("/api/investments")
def investment_summary():
    """Holdings with their estimated tax lots, sales in taxable accounts, and buys in the last 30 days."""
    return investments.analyze(holdings_with_contributions(), db.all_docs("transactions"))


@app.get("/api/investments/history")
def investment_history():
    """Today's holdings priced over the past 2 years, next to the S&P 500."""
    return investments.history(holdings_with_overrides())


@app.get("/api/investments/retirement")
def retirement_growth():
    """Each 401(k)/IRA's growth: value minus contributions (Plaid's, plus earlier years you entered)."""
    return retirement_rows()


@app.get("/api/settings/{key}")
def get_settings(key: str):
    return db.get_doc("settings", key) or {"id": key}


@app.put("/api/settings/{key}")
def save_settings(key: str, doc: dict):
    doc["id"] = key
    db.put_docs("settings", [doc])
    return doc


# ---------- Rules ----------
# A rule changes how matching transactions count, e.g. "count 60% of rent" or
# "ignore the roommate's Venmo". The rules themselves are applied in the browser.

@app.get("/api/rules")
def list_rules():
    return sorted(db.all_docs("rules"), key=lambda r: r.get("created", ""))


@app.put("/api/rules/{rule_id}")
def save_rule(rule_id: str, rule: dict):
    rule["id"] = rule_id
    rule.setdefault("created", datetime.now().isoformat(timespec="seconds"))
    db.put_docs("rules", [rule])
    return rule


@app.delete("/api/rules/{rule_id}")
def delete_rule(rule_id: str):
    db.delete_docs("rules", [rule_id])
    return {"ok": True}


# ---------- Budgets ----------
# A monthly spending limit per category, keyed by the category's name.

class Budget(BaseModel):
    amount: float


@app.get("/api/budgets")
def list_budgets():
    return sorted(db.all_docs("budgets"), key=lambda b: b["category"])


@app.put("/api/budgets/{category}")
def save_budget(category: str, budget: Budget):
    doc = {"id": category, "category": category, "amount": budget.amount}
    db.put_docs("budgets", [doc])
    return doc


@app.delete("/api/budgets/{category}")
def delete_budget(category: str):
    db.delete_docs("budgets", [category])
    return {"ok": True}


# ---------- Merchant categories ----------
# "Anything from this merchant goes in this category", for past and future transactions.
# Applied in the browser, like the rules.

class MerchantRule(BaseModel):
    match: str
    category: str
    subcategory: str | None = None


@app.get("/api/merchant-rules")
def list_merchant_rules():
    return sorted(db.all_docs("merchant_rules"), key=lambda r: r["match"].lower())


@app.put("/api/merchant-rules/{rule_id}")
def save_merchant_rule(rule_id: str, rule: MerchantRule):
    old = db.get_doc("merchant_rules", rule_id) or {}
    doc = {"id": rule_id, **rule.model_dump(), "created": old.get("created") or datetime.now().isoformat(timespec="seconds")}
    db.put_docs("merchant_rules", [doc])
    return doc


@app.delete("/api/merchant-rules/{rule_id}")
def delete_merchant_rule(rule_id: str):
    db.delete_docs("merchant_rules", [rule_id])
    return {"ok": True}


# ---------- Frontend ----------

app.mount("/static", StaticFiles(directory=STATIC), name="static")


@app.get("/")
def index():
    return FileResponse(STATIC / "index.html")
