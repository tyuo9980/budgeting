# Budget

A personal budgeting app that runs on your own PC. It pulls your transactions from Plaid
into a local SQLite file (`budget.db`) and shows them in a filterable table with charts.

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

## How syncing works

Plaid can't send webhooks to a PC without a public URL, so the app pulls instead.
It calls Plaid's `/transactions/sync` with a saved cursor, which returns only what's new,
changed or removed since last time. That happens when the app starts, every
`SYNC_EVERY_HOURS` (default 24) while it's running, and whenever you click **Sync now**.

## Files

- `app.py`: the API and the sync logic
- `plaid_client.py`: a few lines that POST to Plaid
- `db.py`: stores everything as JSON documents in SQLite (tables: items, accounts, transactions)
- `static/`: the page (`index.html`) and its script (`app.js`), using Chart.js

`budget.db` holds your bank access tokens, so keep it private. Both it and `.env` are in `.gitignore`.

## Your own fixes

To relabel transactions Plaid gets wrong, copy `static/my-relabels.example.js` to
`static/my-relabels.js` and edit it. That file stays out of git, like `.env` and `budget.db`.
