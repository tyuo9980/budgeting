"""Tiny document store on top of SQLite.

Each table is just (id, data) where data is a JSON document.
That keeps the schema out of the way: change what you store any time.
"""
import json
import os
import sqlite3
from pathlib import Path

DB_PATH = Path(os.getenv("BUDGET_DB") or Path(__file__).parent / "budget.db")  # BUDGET_DB: try things on a copy
TABLES = ("items", "accounts", "transactions", "rules", "balances", "budgets", "merchant_rules",
          "holdings", "settings")


def connect():
    conn = sqlite3.connect(DB_PATH)
    for table in TABLES:
        conn.execute(f"CREATE TABLE IF NOT EXISTS {table} (id TEXT PRIMARY KEY, data TEXT NOT NULL)")
    return conn


def all_docs(table):
    with connect() as conn:
        return [json.loads(row[0]) for row in conn.execute(f"SELECT data FROM {table}")]


def get_doc(table, doc_id):
    with connect() as conn:
        row = conn.execute(f"SELECT data FROM {table} WHERE id = ?", (doc_id,)).fetchone()
    return json.loads(row[0]) if row else None


def put_docs(table, docs):
    """Insert or replace documents. Each doc must have an "id"."""
    with connect() as conn:
        conn.executemany(
            f"INSERT OR REPLACE INTO {table} (id, data) VALUES (?, ?)",
            [(d["id"], json.dumps(d)) for d in docs],
        )


def delete_docs(table, ids):
    with connect() as conn:
        conn.executemany(f"DELETE FROM {table} WHERE id = ?", [(i,) for i in ids])
