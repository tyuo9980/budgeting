# FinPlan

A personal budgeting app that runs on your own PC. It pulls your transactions from Plaid
into a local SQLite file (`budget.db`) and shows them in a filterable table with charts.

- **Cash flow**: spending, income and net by month, net worth, cumulative savings, spending by category,
  and every transaction (with month over month and recurring charges tabs)
- **Investments**: holdings across brokerages, RSUs and 401(k)s, growth against basis, tax lots and
  short/long-term gains, and how your holdings did next to the S&P 500
- **Tax planning**: this year's income and refund estimate, a bracket chart for planning gains,
  gain and loss harvesting with wash-sale checks, and realized gains

The screenshots below use made-up demo data (see [Try it with demo data](#try-it-with-demo-data)).

![Cash flow](docs/screenshots/cash-flow.png)
![Investments](docs/screenshots/investments.png)
![Tax planning](docs/screenshots/tax-planning.png)

## Setup (once)

1. Copy `.env.example` to `.env` and paste in your Plaid `client_id` and your sandbox and production secrets
   (https://dashboard.plaid.com/developers/keys). Start with `PLAID_ENV=sandbox`.
2. Install the dependencies:

   ```
   python -m venv .venv
   .venv\Scripts\python -m pip install -r requirements.txt
   ```

## Run

```
.venv\Scripts\python -m uvicorn app:app --port 8000
```

Open http://localhost:8000, click **Connect a bank**, and pick a bank.
In sandbox, use any bank with username `user_good` and password `pass_good`.
When that works, switch `.env` to `PLAID_ENV=production`,
restart, and connect your real banks.

## Try it with demo data

`demo/make_demo_db.py` writes `demo/demo.db`: a made-up person's checking, savings, credit card, brokerage,
RSUs and 401(k). Accounts, merchants and amounts are invented; stock prices are real (Yahoo Finance).
It has no bank logins, so nothing syncs:

```
.venv\Scripts\python demo\make_demo_db.py
set BUDGET_DB=demo\demo.db
.venv\Scripts\python -m uvicorn app:app --port 8002
```

## How syncing works

Plaid can't send webhooks to a PC without a public URL, so the app pulls instead.
It calls Plaid's `/transactions/sync` with a saved cursor, which returns only what's new,
changed or removed since last time. That happens when the app starts, every
day at `SYNC_AT` (default 06:00 on your PC's clock) while it's running, and whenever you click **Sync now**.

## Files

- `app.py`: the API and the sync logic
- `investments.py`: tax lots, realized gains and price history for the Investments page
- `plaid_client.py`: a few lines that POST to Plaid
- `db.py`: stores everything as JSON documents in SQLite (tables: items, accounts, transactions)
- `static/`: the page (`index.html`) and its script (`app.js`), using Chart.js

`budget.db` holds your bank access tokens, so keep it private. Both it and `.env` are in `.gitignore`.

## Investments and tax planning

The Investments page shows holdings from Plaid's `/investments/holdings/get` (refreshed on every sync),
their growth against basis (RSUs: value at vest; 401(k)s: what went in, with match), how today's holdings did next to
the S&P 500 (daily prices from Yahoo Finance), 401(k)/IRA growth, and a net worth projection. Plaid doesn't send tax
lots, so they're rebuilt from the last 2 years of buys and sells, oldest sold first; your broker's lot list wins if they differ.

The Tax planning page works out your rates from 2026 federal brackets plus New York, New York City or California
(SALT and itemizing included), estimates the year's income from paychecks plus your salary, and plans gain harvesting
in a low-income year with a bracket chart. It also has loss harvesting with wash-sale checks, lots turning long term
soon, and realized gains. Tax settings, projection inputs, contributions and any basis you type in are saved in the
`settings` table.

Month over month and recurring charges are tabs in the dashboard's transactions card.

To try changes on a copy of your data, point the app at another file: `BUDGET_DB=/path/to/copy.db`.

## Your own fixes

To relabel transactions Plaid gets wrong, copy `static/my-relabels.example.js` to
`static/my-relabels.js` and edit it. That file stays out of git, like `.env` and `budget.db`.

## Running on a Raspberry Pi

Copy the folder (with your `.env`, `budget.db` and `static/my-relabels.js`) to the Pi, then:

```
python3 -m venv .venv && .venv/bin/pip install -r requirements.txt
```

and run it as a systemd service (`/etc/systemd/system/budget.service`) so it starts on boot:

```
[Service]
User=pi
WorkingDirectory=/home/pi/budget
Environment=TZ=America/New_York
ExecStart=/home/pi/budget/.venv/bin/python -m uvicorn app:app --host 0.0.0.0 --port 8000
Restart=always

[Install]
WantedBy=multi-user.target
```

`TZ` sets which clock `SYNC_AT` uses. Keep it on your home network: the database holds your bank access tokens.
