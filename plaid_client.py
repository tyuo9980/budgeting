"""Minimal Plaid client: Plaid's API is plain JSON over POST, so no SDK needed."""
import os

import requests

HOSTS = {
    "sandbox": "https://sandbox.plaid.com",
    "production": "https://production.plaid.com",
}


class PlaidError(Exception):
    def __init__(self, body):
        self.code = body.get("error_code")
        super().__init__(f"{self.code}: {body.get('error_message')}")


def call(endpoint, **payload):
    env = os.getenv("PLAID_ENV", "sandbox")
    payload["client_id"] = os.environ["PLAID_CLIENT_ID"]
    payload["secret"] = os.getenv(f"PLAID_SECRET_{env.upper()}") or os.environ["PLAID_SECRET"]
    resp = requests.post(f"{HOSTS[env]}{endpoint}", json=payload, timeout=60)
    body = resp.json()
    if resp.status_code != 200:
        raise PlaidError(body)
    return body
