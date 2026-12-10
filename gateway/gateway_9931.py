#!/usr/bin/env python3
"""Prepaid local batch-verification gateway for Cincinnatus Management LLC.

Security & architecture invariants:
- Binds strictly to loopback (127.0.0.1); expose externally only via reverse tunnel.
- Upstream inference is strictly loopback http://127.0.0.1:9931 (zero cloud API calls).
- Bearer-token authentication required on all /v1/jobs endpoints (401 without valid token).
- Per-IP sliding-window rate limiting on all endpoints (429 with Retry-After).
- Batch job queue converts :9931 HTTP 503 (admission_refused / busy) into 202 queued with retry.
- Keyless on-chain prepaid verification on Base mainnet (native ETH or ERC-20 USDC) via public RPC
  with SQLite replay protection and IRS Notice 2014-21 receipt metadata (tx_hash, UTC, asset, amount).
"""

from __future__ import annotations

import argparse
import collections
import contextlib
import hashlib
import hmac
import json
import os
import re
import secrets
import sqlite3
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, HTTPServer
from socketserver import ThreadingMixIn
from typing import Any, Dict, List, Optional, Tuple

DEFAULT_RECIPIENT = "0xDAF6fb7E46C8aC7eE58fD2FA76675d62489948a1"
BASE_USDC_CONTRACT = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913"
ERC20_TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef"
DEFAULT_BASE_RPCS = [
    "https://mainnet.base.org",
    "https://base-rpc.publicnode.com",
]
TX_HASH_RE = re.compile(r"^0x[0-9a-fA-F]{64}$")
ETH_ADDR_RE = re.compile(r"^0x[0-9a-fA-F]{40}$")


def utc_now() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


def sha256_hex(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def ensure_loopback_url(url: str) -> str:
    parsed = urllib.parse.urlparse(url)
    if parsed.scheme not in ("http", "https") or parsed.hostname not in ("127.0.0.1", "localhost"):
        raise ValueError(f"Upstream must be loopback only (127.0.0.1/localhost), got: {url}")
    return url.rstrip("/")


class RateLimiter:
    def __init__(self, max_requests: int = 30, window_s: float = 60.0) -> None:
        self.max_requests = max_requests
        self.window_s = window_s
        self._lock = threading.Lock()
        self._hits: Dict[str, collections.deque] = {}

    def allow(self, key: str) -> Tuple[bool, int]:
        now = time.monotonic()
        cutoff = now - self.window_s
        with self._lock:
            q = self._hits.setdefault(key, collections.deque())
            while q and q[0] < cutoff:
                q.popleft()
            if len(q) >= self.max_requests:
                retry_after = max(1, int(self.window_s - (now - q[0])) + 1)
                return False, retry_after
            q.append(now)
            return True, 0


class BasePaymentVerifier:
    """Keyless JSON-RPC verifier for Base mainnet native ETH and ERC-20 USDC payments."""

    def __init__(
        self,
        recipient: str = DEFAULT_RECIPIENT,
        rpc_urls: Optional[List[str]] = None,
        min_eth_wei: int = 500_000_000_000_000,   # 0.0005 ETH per batch credit
        min_usdc_micro: int = 1_000_000,          # 1.00 USDC (6 decimals) per batch credit
        min_confirmations: int = 1,
        timeout_s: float = 15.0,
    ) -> None:
        if not ETH_ADDR_RE.match(recipient):
            raise ValueError(f"Invalid EVM recipient address: {recipient}")
        self.recipient = recipient.lower()
        self.rpc_urls = rpc_urls or list(DEFAULT_BASE_RPCS)
        self.min_eth_wei = min_eth_wei
        self.min_usdc_micro = min_usdc_micro
        self.min_confirmations = min_confirmations
        self.timeout_s = timeout_s

    def rpc_call(self, method: str, params: List[Any]) -> Any:
        payload = json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}).encode("utf-8")
        last_err: Optional[Exception] = None
        for url in self.rpc_urls:
            try:
                req = urllib.request.Request(
                    url,
                    data=payload,
                    headers={"Content-Type": "application/json", "User-Agent": "cincinnatus-gateway/1.0"},
                )
                with urllib.request.urlopen(req, timeout=self.timeout_s) as resp:
                    body = json.loads(resp.read().decode("utf-8"))
                if "error" in body and body["error"]:
                    raise RuntimeError(f"RPC error from {url}: {body['error']}")
                return body.get("result")
            except Exception as exc:
                last_err = exc
        raise RuntimeError(f"All Base RPC endpoints failed for {method}: {last_err}")

    def verify_tx(self, tx_hash: str, asset: str = "AUTO") -> Dict[str, Any]:
        tx_hash = (tx_hash or "").strip().lower()
        asset = (asset or "AUTO").strip().upper()
        if not TX_HASH_RE.match(tx_hash):
            raise ValueError("Invalid tx_hash format; expected 0x + 64 hex chars")
        if asset not in ("AUTO", "ETH", "USDC"):
            raise ValueError("Unsupported asset; Base-only rail accepts ETH or USDC")

        receipt = self.rpc_call("eth_getTransactionReceipt", [tx_hash])
        if not receipt:
            raise PermissionError("Transaction receipt not found or not yet mined on Base")
        if str(receipt.get("status", "")).lower() != "0x1":
            raise PermissionError("Transaction failed on-chain (receipt.status != 0x1)")

        tx_block = int(receipt["blockNumber"], 16)
        head_block = int(self.rpc_call("eth_blockNumber", []), 16)
        confirmations = max(0, head_block - tx_block + 1)
        if confirmations < self.min_confirmations:
            raise PermissionError(
                f"Insufficient confirmations on Base ({confirmations} < {self.min_confirmations})"
            )

        from_addr = (receipt.get("from") or "").lower()

        # 1) Check Base ERC-20 USDC Transfer logs to recipient
        if asset in ("AUTO", "USDC"):
            usdc_micro = 0
            usdc_from = from_addr
            for log in receipt.get("logs") or []:
                addr = (log.get("address") or "").lower()
                topics = log.get("topics") or []
                if addr != BASE_USDC_CONTRACT or len(topics) < 3:
                    continue
                if (topics[0] or "").lower() != ERC20_TRANSFER_TOPIC:
                    continue
                to_topic = (topics[2] or "").lower()
                if len(to_topic) == 66 and ("0x" + to_topic[-40:]) == self.recipient:
                    amount = int(log.get("data") or "0x0", 16)
                    usdc_micro += amount
                    from_topic = (topics[1] or "").lower()
                    if len(from_topic) == 66:
                        usdc_from = "0x" + from_topic[-40:]
            if usdc_micro >= self.min_usdc_micro:
                credits = min(100, usdc_micro // self.min_usdc_micro)
                return {
                    "chain": "base",
                    "tx_hash": tx_hash,
                    "asset": "USDC",
                    "raw_units": str(usdc_micro),
                    "native_amount": round(usdc_micro / 1_000_000, 6),
                    "from_addr": usdc_from,
                    "to_addr": self.recipient,
                    "block_number": tx_block,
                    "confirmations": confirmations,
                    "verified_utc": utc_now(),
                    "credits_granted": int(credits),
                    "usd_fmv_basis": "1 USDC = 1.00 USD peg at verification UTC (verify spot on booking)",
                }
            if asset == "USDC":
                raise PermissionError(
                    f"No qualifying Base USDC Transfer >= {self.min_usdc_micro / 1_000_000:.2f} USDC to {self.recipient}"
                )

        # 2) Check native Base ETH transfer to recipient
        if asset in ("AUTO", "ETH"):
            tx = self.rpc_call("eth_getTransactionByHash", [tx_hash])
            if not tx:
                raise PermissionError("Transaction body not found on Base")
            to_addr = (tx.get("to") or "").lower()
            value_wei = int(tx.get("value") or "0x0", 16)
            if to_addr == self.recipient and value_wei >= self.min_eth_wei:
                credits = min(100, value_wei // self.min_eth_wei)
                return {
                    "chain": "base",
                    "tx_hash": tx_hash,
                    "asset": "ETH",
                    "raw_units": str(value_wei),
                    "native_amount": round(value_wei / 1e18, 9),
                    "from_addr": (tx.get("from") or from_addr).lower(),
                    "to_addr": self.recipient,
                    "block_number": tx_block,
                    "confirmations": confirmations,
                    "verified_utc": utc_now(),
                    "credits_granted": int(credits),
                    "usd_fmv_basis": "Record spot ETH/USD FMV at verified_utc per IRS Notice 2014-21",
                }
            raise PermissionError(
                f"No qualifying Base ETH transfer >= {self.min_eth_wei / 1e18:.6f} ETH to {self.recipient}"
            )

        raise PermissionError("Payment verification failed")


class GatewayStore:
    def __init__(self, db_path: str) -> None:
        os.makedirs(os.path.dirname(os.path.abspath(db_path)), exist_ok=True)
        self.db_path = db_path
        self._lock = threading.Lock()
        self._init_db()

    @contextlib.contextmanager
    def _conn(self):
        conn = sqlite3.connect(self.db_path, timeout=30.0)
        conn.row_factory = sqlite3.Row
        try:
            with conn:
                yield conn
        finally:
            conn.close()

    def _init_db(self) -> None:
        with self._lock, self._conn() as conn:
            conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS consumed_txs (
                    tx_hash TEXT PRIMARY KEY,
                    chain TEXT NOT NULL,
                    asset TEXT NOT NULL,
                    native_amount REAL NOT NULL,
                    raw_units TEXT NOT NULL,
                    from_addr TEXT NOT NULL,
                    to_addr TEXT NOT NULL,
                    block_number INTEGER NOT NULL,
                    confirmations INTEGER NOT NULL,
                    verified_utc TEXT NOT NULL,
                    credits_granted INTEGER NOT NULL,
                    usd_fmv_basis TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS tokens (
                    token_sha256 TEXT PRIMARY KEY,
                    tx_hash TEXT UNIQUE NOT NULL,
                    asset TEXT NOT NULL,
                    credits_total INTEGER NOT NULL,
                    credits_used INTEGER NOT NULL DEFAULT 0,
                    created_utc TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS jobs (
                    job_id TEXT PRIMARY KEY,
                    token_sha256 TEXT NOT NULL,
                    status TEXT NOT NULL,
                    model TEXT,
                    items_json TEXT NOT NULL,
                    receipt_json TEXT,
                    attempts INTEGER NOT NULL DEFAULT 0,
                    last_error TEXT,
                    created_utc TEXT NOT NULL,
                    updated_utc TEXT NOT NULL
                );
                """
            )

    def claim_tx_and_mint_token(self, payment: Dict[str, Any]) -> Tuple[str, int]:
        raw_token = "cinc_" + secrets.token_urlsafe(24)
        token_hash = sha256_hex(raw_token)
        now = utc_now()
        with self._lock, self._conn() as conn:
            exists = conn.execute(
                "SELECT 1 FROM consumed_txs WHERE tx_hash = ?", (payment["tx_hash"],)
            ).fetchone()
            if exists:
                raise FileExistsError("Transaction hash already redeemed")
            conn.execute(
                """INSERT INTO consumed_txs (
                    tx_hash, chain, asset, native_amount, raw_units, from_addr, to_addr,
                    block_number, confirmations, verified_utc, credits_granted, usd_fmv_basis
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                (
                    payment["tx_hash"],
                    payment["chain"],
                    payment["asset"],
                    payment["native_amount"],
                    payment["raw_units"],
                    payment["from_addr"],
                    payment["to_addr"],
                    payment["block_number"],
                    payment["confirmations"],
                    payment["verified_utc"],
                    payment["credits_granted"],
                    payment["usd_fmv_basis"],
                ),
            )
            conn.execute(
                """INSERT INTO tokens (token_sha256, tx_hash, asset, credits_total, credits_used, created_utc)
                VALUES (?, ?, ?, ?, 0, ?)""",
                (token_hash, payment["tx_hash"], payment["asset"], payment["credits_granted"], now),
            )
        return raw_token, int(payment["credits_granted"])

    def get_token(self, token_hash: str) -> Optional[Dict[str, Any]]:
        with self._lock, self._conn() as conn:
            row = conn.execute("SELECT * FROM tokens WHERE token_sha256 = ?", (token_hash,)).fetchone()
            return dict(row) if row else None

    def consume_credit_and_enqueue(
        self, token_hash: str, is_admin: bool, items: List[Dict[str, Any]], model: Optional[str]
    ) -> Dict[str, Any]:
        job_id = "job_" + secrets.token_hex(8)
        now = utc_now()
        with self._lock, self._conn() as conn:
            if not is_admin:
                row = conn.execute(
                    "SELECT credits_total, credits_used FROM tokens WHERE token_sha256 = ?", (token_hash,)
                ).fetchone()
                if not row:
                    raise PermissionError("Invalid bearer token")
                if row["credits_used"] >= row["credits_total"]:
                    raise ValueError("Token credits exhausted; redeem a new Base tx at POST /v1/token")
                conn.execute(
                    "UPDATE tokens SET credits_used = credits_used + 1 WHERE token_sha256 = ?", (token_hash,)
                )
            conn.execute(
                """INSERT INTO jobs (job_id, token_sha256, status, model, items_json, attempts, created_utc, updated_utc)
                VALUES (?, ?, 'queued', ?, ?, 0, ?, ?)""",
                (job_id, token_hash, model, json.dumps(items), now, now),
            )
            depth = conn.execute("SELECT COUNT(*) FROM jobs WHERE status IN ('queued', 'running')").fetchone()[0]
        return {"job_id": job_id, "status": "queued", "poll_url": f"/v1/jobs/{job_id}", "queue_depth": depth}

    def queue_depth(self) -> int:
        with self._lock, self._conn() as conn:
            return int(conn.execute("SELECT COUNT(*) FROM jobs WHERE status IN ('queued', 'running')").fetchone()[0])

    def next_queued_job(self) -> Optional[Dict[str, Any]]:
        with self._lock, self._conn() as conn:
            row = conn.execute(
                "SELECT * FROM jobs WHERE status = 'queued' ORDER BY created_utc ASC LIMIT 1"
            ).fetchone()
            if not row:
                return None
            conn.execute(
                "UPDATE jobs SET status = 'running', attempts = attempts + 1, updated_utc = ? WHERE job_id = ?",
                (utc_now(), row["job_id"]),
            )
            return dict(row)

    def requeue_job(self, job_id: str, reason: str) -> None:
        with self._lock, self._conn() as conn:
            conn.execute(
                "UPDATE jobs SET status = 'queued', last_error = ?, updated_utc = ? WHERE job_id = ?",
                (reason[:500], utc_now(), job_id),
            )

    def finish_job(self, job_id: str, receipt: Dict[str, Any]) -> None:
        with self._lock, self._conn() as conn:
            conn.execute(
                "UPDATE jobs SET status = 'done', receipt_json = ?, last_error = NULL, updated_utc = ? WHERE job_id = ?",
                (json.dumps(receipt), utc_now(), job_id),
            )

    def fail_job(self, job_id: str, reason: str) -> None:
        with self._lock, self._conn() as conn:
            conn.execute(
                "UPDATE jobs SET status = 'failed', last_error = ?, updated_utc = ? WHERE job_id = ?",
                (reason[:500], utc_now(), job_id),
            )

    def get_job(self, job_id: str) -> Optional[Dict[str, Any]]:
        with self._lock, self._conn() as conn:
            row = conn.execute("SELECT * FROM jobs WHERE job_id = ?", (job_id,)).fetchone()
            return dict(row) if row else None


class UpstreamBusyError(Exception):
    pass


def upstream_json(base_url: str, path: str, body: Optional[Dict[str, Any]] = None, timeout_s: float = 180.0) -> Any:
    data = None if body is None else json.dumps(body).encode("utf-8")
    req = urllib.request.Request(
        base_url + path,
        data=data,
        headers={"Content-Type": "application/json"},
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout_s) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode("utf-8", "replace")[:300]
        if exc.code == 503:
            raise UpstreamBusyError(f"503 admission_refused/busy: {detail}") from exc
        raise RuntimeError(f"Upstream HTTP {exc.code}: {detail}") from exc
    except urllib.error.URLError as exc:
        raise UpstreamBusyError(f"Upstream unavailable: {exc.reason}") from exc


def run_local_batch(upstream_url: str, items: List[Dict[str, Any]], requested_model: Optional[str]) -> Dict[str, Any]:
    """Reuses the exact deterministic :9931 SHA-256 chain receipt algorithm from batch_verify_9931.py."""
    health = upstream_json(upstream_url, "/health", timeout_s=10.0)
    if health.get("status") != "ok":
        raise UpstreamBusyError(f"Upstream /health not ok: {health}")
    models = [m["id"] for m in upstream_json(upstream_url, "/v1/models", timeout_s=10.0).get("data", [])]
    if not models:
        raise UpstreamBusyError("No models reported by :9931 /v1/models")
    model = requested_model if (requested_model and requested_model in models) else models[0]

    prev = "0" * 64
    rows: List[Dict[str, Any]] = []
    passed_count = 0
    for it in items:
        t0 = time.time()
        resp = upstream_json(
            upstream_url,
            "/v1/chat/completions",
            {
                "model": model,
                "temperature": 0,
                "seed": 1,
                "max_tokens": 1024,
                "messages": [{"role": "user", "content": it["prompt"]}],
            },
            timeout_s=180.0,
        )
        out = resp["choices"][0]["message"].get("content") or ""
        passed = it["expect_contains"] in out
        passed_count += int(passed)
        row = {
            "id": it["id"],
            "passed": passed,
            "output": out,
            "error": None,
            "seconds": round(time.time() - t0, 2),
        }
        prev = hashlib.sha256((prev + json.dumps(row, sort_keys=True)).encode("utf-8")).hexdigest()
        row["chain_sha256"] = prev
        rows.append(row)

    return {
        "endpoint": upstream_url,
        "model": model,
        "available_models": models,
        "utc": utc_now(),
        "total": len(rows),
        "passed": passed_count,
        "cloud_calls": 0,
        "items": rows,
        "final_sha256": prev,
    }


class GatewayApp:
    def __init__(
        self,
        upstream_url: str,
        store: GatewayStore,
        verifier: BasePaymentVerifier,
        admin_token: Optional[str] = None,
        rate_limit_max: int = 30,
        rate_limit_window_s: float = 60.0,
        retry_delay_s: float = 2.0,
    ) -> None:
        self.upstream_url = ensure_loopback_url(upstream_url)
        self.store = store
        self.verifier = verifier
        self.admin_token = admin_token or ""
        self.admin_token_hash = sha256_hex(self.admin_token) if self.admin_token else ""
        self.limiter = RateLimiter(max_requests=rate_limit_max, window_s=rate_limit_window_s)
        self.retry_delay_s = retry_delay_s
        self._stop = threading.Event()
        self._wake = threading.Event()
        self._worker = threading.Thread(target=self._worker_loop, daemon=True, name="gateway-9931-worker")

    def start_worker(self) -> None:
        self._worker.start()

    def stop_worker(self) -> None:
        self._stop.set()
        self._wake.set()
        self._worker.join(timeout=5.0)

    def notify_worker(self) -> None:
        self._wake.set()

    def authenticate(self, auth_header: str) -> Tuple[bool, bool, str]:
        if not auth_header or not auth_header.startswith("Bearer "):
            return False, False, ""
        raw = auth_header[7:].strip()
        if not raw:
            return False, False, ""
        if self.admin_token and hmac.compare_digest(raw, self.admin_token):
            return True, True, self.admin_token_hash
        th = sha256_hex(raw)
        if self.store.get_token(th):
            return True, False, th
        return False, False, ""

    def _worker_loop(self) -> None:
        while not self._stop.is_set():
            job = self.store.next_queued_job()
            if not job:
                self._wake.wait(timeout=0.5)
                self._wake.clear()
                continue
            job_id = job["job_id"]
            try:
                items = json.loads(job["items_json"])
                receipt = run_local_batch(self.upstream_url, items, job.get("model"))
                self.store.finish_job(job_id, receipt)
            except UpstreamBusyError as exc:
                self.store.requeue_job(job_id, str(exc))
                self._stop.wait(timeout=self.retry_delay_s)
            except Exception as exc:
                self.store.fail_job(job_id, repr(exc))


class ThreadingHTTPServer(ThreadingMixIn, HTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def make_handler(app: GatewayApp):
    class Handler(BaseHTTPRequestHandler):
        server_version = "CincinnatusGateway/1.0"

        def log_message(self, fmt: str, *args: Any) -> None:
            # Never log raw Authorization headers or secrets.
            pass

        def _client_ip(self) -> str:
            cf_ip = self.headers.get("CF-Connecting-IP")
            if cf_ip:
                return cf_ip.strip()
            return self.client_address[0]

        def _send_json(self, code: int, payload: Dict[str, Any], extra_headers: Optional[Dict[str, str]] = None) -> None:
            raw = json.dumps(payload, indent=2).encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(raw)))
            self.send_header("Cache-Control", "no-store")
            if extra_headers:
                for k, v in extra_headers.items():
                    self.send_header(k, v)
            self.end_headers()
            self.wfile.write(raw)

        def _check_rate_limit(self) -> bool:
            ok, retry_after = app.limiter.allow(self._client_ip())
            if not ok:
                self._send_json(
                    429,
                    {"error": "rate_limit_exceeded", "retry_after_seconds": retry_after},
                    {"Retry-After": str(retry_after)},
                )
                return False
            return True

        def _read_json_body(self, max_bytes: int = 131_072) -> Dict[str, Any]:
            length = int(self.headers.get("Content-Length", "0") or "0")
            if length <= 0 or length > max_bytes:
                raise ValueError(f"Request body must be 1..{max_bytes} bytes")
            raw = self.rfile.read(length)
            obj = json.loads(raw.decode("utf-8"))
            if not isinstance(obj, dict):
                raise ValueError("JSON body must be an object")
            return obj

        def do_GET(self) -> None:
            if not self._check_rate_limit():
                return
            path = urllib.parse.urlparse(self.path).path

            if path == "/":
                self._send_json(
                    200,
                    {
                        "service": "surcharge-audit-batch-gateway",
                        "entity": "Cincinnatus Management LLC",
                        "status": "ok",
                        "endpoints": ["GET /health", "POST /v1/token", "POST /v1/jobs", "GET /v1/jobs/{job_id}"],
                        "docs": "https://cincinnatusmanagement.com/ups-surcharge-audit/api.html",
                        "privacy_notice": "Opt-in server-verified batch API; separate from free browser-only client-side checker.",
                    },
                )
                return

            if path == "/health":
                upstream_ok = False
                models: List[str] = []
                try:
                    h = upstream_json(app.upstream_url, "/health", timeout_s=3.0)
                    upstream_ok = h.get("status") == "ok"
                    if upstream_ok:
                        models = [m["id"] for m in upstream_json(app.upstream_url, "/v1/models", timeout_s=3.0).get("data", [])]
                except Exception:
                    upstream_ok = False
                self._send_json(
                    200,
                    {
                        "status": "ok",
                        "service": "surcharge-audit-batch-gateway",
                        "entity": "Cincinnatus Management LLC",
                        "utc": utc_now(),
                        "upstream_9931_ok": upstream_ok,
                        "upstream_models": models,
                        "cloud_calls": 0,
                        "queue_depth": app.store.queue_depth(),
                        "settlement": {
                            "chain": "base",
                            "chain_id": 8453,
                            "recipient": app.verifier.recipient,
                            "accepted_assets": [
                                {"asset": "ETH", "min_amount": app.verifier.min_eth_wei / 1e18, "unit": "ETH", "credits_per_unit": 1},
                                {"asset": "USDC", "contract": BASE_USDC_CONTRACT, "min_amount": app.verifier.min_usdc_micro / 1_000_000, "unit": "USDC", "credits_per_unit": 1},
                            ],
                            "min_confirmations": app.verifier.min_confirmations,
                        },
                        "privacy_notice": "Opt-in server-verified batch API; separate from free client-side browser checker.",
                    },
                )
                return

            if path.startswith("/v1/jobs/"):
                authed, is_admin, token_hash = app.authenticate(self.headers.get("Authorization", ""))
                if not authed:
                    self._send_json(401, {"error": "unauthorized", "detail": "Valid Bearer token required"})
                    return
                job_id = path[len("/v1/jobs/"):].strip()
                job = app.store.get_job(job_id)
                if not job or (not is_admin and job["token_sha256"] != token_hash):
                    self._send_json(404, {"error": "not_found", "job_id": job_id})
                    return
                status = job["status"]
                payload: Dict[str, Any] = {
                    "job_id": job["job_id"],
                    "status": status,
                    "attempts": job["attempts"],
                    "created_utc": job["created_utc"],
                    "updated_utc": job["updated_utc"],
                }
                if job.get("last_error"):
                    payload["last_error"] = job["last_error"]
                if status in ("queued", "running"):
                    self._send_json(202, payload)
                    return
                if status == "done":
                    payload["receipt"] = json.loads(job["receipt_json"])
                    self._send_json(200, payload)
                    return
                self._send_json(500, payload)
                return

            self._send_json(404, {"error": "not_found"})

        def do_POST(self) -> None:
            if not self._check_rate_limit():
                return
            path = urllib.parse.urlparse(self.path).path

            if path == "/v1/token":
                try:
                    body = self._read_json_body(max_bytes=8192)
                    tx_hash = body.get("tx_hash", "")
                    asset = body.get("asset", "AUTO")
                    payment = app.verifier.verify_tx(tx_hash, asset=asset)
                    raw_token, credits = app.store.claim_tx_and_mint_token(payment)
                    self._send_json(
                        200,
                        {
                            "token": raw_token,
                            "token_type": "Bearer",
                            "credits_granted": credits,
                            "payment": payment,
                        },
                    )
                except ValueError as exc:
                    self._send_json(400, {"error": "bad_request", "detail": str(exc)})
                except PermissionError as exc:
                    self._send_json(402, {"error": "payment_required", "detail": str(exc)})
                except FileExistsError as exc:
                    self._send_json(409, {"error": "already_redeemed", "detail": str(exc)})
                except Exception as exc:
                    self._send_json(502, {"error": "rpc_verification_error", "detail": str(exc)})
                return

            if path == "/v1/jobs":
                authed, is_admin, token_hash = app.authenticate(self.headers.get("Authorization", ""))
                if not authed:
                    self._send_json(401, {"error": "unauthorized", "detail": "Valid Bearer token required"})
                    return
                try:
                    body = self._read_json_body()
                    items = body.get("items")
                    model = body.get("model")
                    if not isinstance(items, list) or not (1 <= len(items) <= 25):
                        raise ValueError("items must be a list of 1..25 verification objects")
                    clean_items = []
                    for idx, it in enumerate(items):
                        if not isinstance(it, dict):
                            raise ValueError(f"item {idx} must be an object")
                        item_id = str(it.get("id", f"item-{idx}"))[:64]
                        prompt = str(it.get("prompt", ""))
                        expect = str(it.get("expect_contains", ""))
                        if not prompt or len(prompt) > 4000:
                            raise ValueError(f"item {item_id} prompt must be 1..4000 chars")
                        clean_items.append({"id": item_id, "prompt": prompt, "expect_contains": expect})
                    enqueued = app.store.consume_credit_and_enqueue(token_hash, is_admin, clean_items, model)
                    app.notify_worker()
                    self._send_json(202, enqueued)
                except ValueError as exc:
                    self._send_json(400, {"error": "bad_request", "detail": str(exc)})
                except PermissionError as exc:
                    self._send_json(401, {"error": "unauthorized", "detail": str(exc)})
                return

            self._send_json(404, {"error": "not_found"})

    return Handler


def main() -> None:
    ap = argparse.ArgumentParser(description="Cincinnatus Base-only prepaid :9931 batch verification gateway")
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=8791)
    ap.add_argument("--upstream", default="http://127.0.0.1:9931")
    ap.add_argument("--db", default="gateway_ledger.db")
    ap.add_argument("--recipient", default=DEFAULT_RECIPIENT)
    ap.add_argument("--rate-limit-max", type=int, default=30)
    ap.add_argument("--rate-limit-window", type=float, default=60.0)
    ap.add_argument("--retry-delay", type=float, default=2.0)
    args = ap.parse_args()

    if args.host not in ("127.0.0.1", "localhost"):
        raise SystemExit("Refusing non-loopback bind; expose externally only via reverse tunnel")

    store = GatewayStore(args.db)
    verifier = BasePaymentVerifier(recipient=args.recipient)
    app = GatewayApp(
        upstream_url=args.upstream,
        store=store,
        verifier=verifier,
        admin_token=os.environ.get("GATEWAY_ADMIN_TOKEN", ""),
        rate_limit_max=args.rate_limit_max,
        rate_limit_window_s=args.rate_limit_window,
        retry_delay_s=args.retry_delay,
    )
    app.start_worker()
    server = ThreadingHTTPServer((args.host, args.port), make_handler(app))
    print(json.dumps({"event": "gateway_listening", "bind": f"http://{args.host}:{args.port}", "upstream": app.upstream_url, "recipient": verifier.recipient, "utc": utc_now()}), flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
        app.stop_worker()


if __name__ == "__main__":
    main()
