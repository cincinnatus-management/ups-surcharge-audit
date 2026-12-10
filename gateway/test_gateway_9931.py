#!/usr/bin/env python3
"""End-to-end verification suite for gateway_9931.py.

Proves:
1. 401 Unauthorized on /v1/jobs without valid Bearer token.
2. 429 Too Many Requests with Retry-After under per-IP rate limit burst.
3. Keyless Base mainnet RPC verification:
   - 402 Payment Required when tx recipient != Cincinnatus Base wallet.
   - 200 OK + Bearer token mint on a real confirmed Base mainnet native ETH tx (self-test recipient).
   - 200 OK + Bearer token mint on a real confirmed Base mainnet ERC-20 USDC Transfer tx (self-test recipient).
   - 409 Conflict replay rejection on duplicate tx_hash.
4. 503 admission_refused -> 202 queued -> automatic retry -> 200 done.
5. Real live 127.0.0.1:9931 batch completion through the gateway with cloud_calls=0 and SHA-256 chain receipt.
"""

from __future__ import annotations

import json
import os
import tempfile
import threading
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, HTTPServer

from gateway_9931 import (
    BASE_USDC_CONTRACT,
    DEFAULT_RECIPIENT,
    ERC20_TRANSFER_TOPIC,
    BasePaymentVerifier,
    GatewayApp,
    GatewayStore,
    ThreadingHTTPServer,
    make_handler,
    utc_now,
)


def http_json(url: str, method: str = "GET", body=None, headers=None, timeout: float = 30.0):
    hdrs = dict(headers or {})
    data = None
    if body is not None:
        data = json.dumps(body).encode("utf-8")
        hdrs["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, headers=hdrs, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return resp.status, dict(resp.headers), json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        raw = exc.read().decode("utf-8", "replace")
        try:
            parsed = json.loads(raw)
        except Exception:
            parsed = {"raw": raw}
        return exc.code, dict(exc.headers), parsed


def find_real_base_samples(verifier: BasePaymentVerifier):
    """Fetch one real confirmed Base native ETH tx (>=0.0005 ETH) and one real Base USDC Transfer (>=1 USDC)."""
    head = int(verifier.rpc_call("eth_blockNumber", []), 16)
    eth_sample = None
    for b in range(head - 2, head - 20, -1):
        blk = verifier.rpc_call("eth_getBlockByNumber", [hex(b), True])
        if not blk:
            continue
        for tx in blk.get("transactions") or []:
            to_addr = (tx.get("to") or "").lower()
            val = int(tx.get("value") or "0x0", 16)
            if to_addr and to_addr != DEFAULT_RECIPIENT.lower() and val >= 500_000_000_000_000:
                rec = verifier.rpc_call("eth_getTransactionReceipt", [tx["hash"]])
                if rec and str(rec.get("status", "")).lower() == "0x1":
                    eth_sample = {"tx_hash": tx["hash"], "recipient": to_addr, "value_eth": round(val / 1e18, 9), "block": b}
                    break
        if eth_sample:
            break
    assert eth_sample, "Could not find recent Base ETH tx sample"

    logs = verifier.rpc_call(
        "eth_getLogs",
        [
            {
                "fromBlock": hex(head - 8),
                "toBlock": hex(head - 2),
                "address": BASE_USDC_CONTRACT,
                "topics": [ERC20_TRANSFER_TOPIC],
            }
        ],
    )
    usdc_sample = None
    for lg in logs or []:
        topics = lg.get("topics") or []
        amt = int(lg.get("data") or "0x0", 16)
        if len(topics) >= 3 and amt >= 1_000_000:
            to_addr = "0x" + topics[2][-40:].lower()
            if to_addr != DEFAULT_RECIPIENT.lower():
                rec = verifier.rpc_call("eth_getTransactionReceipt", [lg["transactionHash"]])
                if rec and str(rec.get("status", "")).lower() == "0x1":
                    usdc_sample = {
                        "tx_hash": lg["transactionHash"],
                        "recipient": to_addr,
                        "amount_usdc": round(amt / 1_000_000, 6),
                        "block": int(lg["blockNumber"], 16),
                    }
                    break
    assert usdc_sample, "Could not find recent Base USDC Transfer sample"
    return head, eth_sample, usdc_sample


def start_gateway(upstream_url, db_path, recipient, admin_token="", rate_limit_max=50, retry_delay_s=0.3):
    store = GatewayStore(db_path)
    verifier = BasePaymentVerifier(recipient=recipient)
    app = GatewayApp(
        upstream_url=upstream_url,
        store=store,
        verifier=verifier,
        admin_token=admin_token,
        rate_limit_max=rate_limit_max,
        rate_limit_window_s=60.0,
        retry_delay_s=retry_delay_s,
    )
    app.start_worker()
    srv = ThreadingHTTPServer(("127.0.0.1", 0), make_handler(app))
    port = srv.server_address[1]
    th = threading.Thread(target=srv.serve_forever, daemon=True)
    th.start()
    return f"http://127.0.0.1:{port}", srv, app


def start_flaky_503_upstream():
    state = {"chat_calls": 0}

    class MockHandler(BaseHTTPRequestHandler):
        def log_message(self, fmt, *args):
            pass

        def _send(self, code, obj):
            raw = json.dumps(obj).encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def do_GET(self):
            if self.path == "/health":
                self._send(200, {"status": "ok"})
            elif self.path == "/v1/models":
                self._send(200, {"data": [{"id": "mock-local-9931"}]})
            else:
                self._send(404, {})

        def do_POST(self):
            _ = self.rfile.read(int(self.headers.get("Content-Length", "0") or "0"))
            state["chat_calls"] += 1
            if state["chat_calls"] == 1:
                self._send(503, {"error": "admission_refused", "detail": "simulated busy slot"})
                return
            self._send(200, {"choices": [{"message": {"content": "42"}}]})

    srv = HTTPServer(("127.0.0.1", 0), MockHandler)
    port = srv.server_address[1]
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return f"http://127.0.0.1:{port}", srv, state


def main():
    report = {"utc": utc_now(), "tests": {}}
    probe_verifier = BasePaymentVerifier(recipient=DEFAULT_RECIPIENT)
    head_block, eth_sample, usdc_sample = find_real_base_samples(probe_verifier)
    report["base_mainnet_head_block"] = head_block
    report["base_samples"] = {"eth": eth_sample, "usdc": usdc_sample}

    with tempfile.TemporaryDirectory(prefix="gw9931_test_") as td:
        # Test 1 & 2 & 3a: Auth 401, Rate limit 429, Real wallet 402 rejection on wrong-recipient tx
        base_url, srv, app = start_gateway(
            "http://127.0.0.1:9931",
            os.path.join(td, "prod_wallet.db"),
            recipient=DEFAULT_RECIPIENT,
            rate_limit_max=4,
        )
        try:
            st_h, _, body_h = http_json(base_url + "/health")
            assert st_h == 200 and body_h["upstream_9931_ok"] is True, (st_h, body_h)

            st_noauth, _, _ = http_json(base_url + "/v1/jobs", "POST", {"items": [{"id": "a", "prompt": "hi", "expect_contains": "hi"}]})
            assert st_noauth == 401, st_noauth

            st_badpay, _, body_badpay = http_json(base_url + "/v1/token", "POST", {"tx_hash": eth_sample["tx_hash"], "asset": "ETH"})
            assert st_badpay == 402, (st_badpay, body_badpay)

            # 4th call allowed, 5th call triggers 429
            st_4, _, _ = http_json(base_url + "/health")
            st_5, hdr_5, body_5 = http_json(base_url + "/health")
            assert st_4 == 200 and st_5 == 429 and "Retry-After" in hdr_5, (st_4, st_5, hdr_5, body_5)
            report["tests"]["auth_401_rate_429_wrong_recipient_402"] = {
                "passed": True,
                "health_status": st_h,
                "noauth_status": st_noauth,
                "wrong_recipient_status": st_badpay,
                "rate_limit_status": st_5,
                "retry_after": hdr_5.get("Retry-After"),
            }
        finally:
            srv.shutdown(); srv.server_close(); app.stop_worker()

        # Test 3b & 4: Real Base ETH tx verification + 409 replay protection + 503->202 queued retry
        mock_url, mock_srv, mock_state = start_flaky_503_upstream()
        base_url2, srv2, app2 = start_gateway(
            mock_url,
            os.path.join(td, "eth_503.db"),
            recipient=eth_sample["recipient"],
            rate_limit_max=50,
            retry_delay_s=0.3,
        )
        try:
            st_tok, _, body_tok = http_json(base_url2 + "/v1/token", "POST", {"tx_hash": eth_sample["tx_hash"], "asset": "ETH"})
            assert st_tok == 200 and body_tok["token"].startswith("cinc_") and body_tok["payment"]["asset"] == "ETH", (st_tok, body_tok)
            st_dup, _, _ = http_json(base_url2 + "/v1/token", "POST", {"tx_hash": eth_sample["tx_hash"], "asset": "ETH"})
            assert st_dup == 409, st_dup

            tok = body_tok["token"]
            st_job, _, body_job = http_json(
                base_url2 + "/v1/jobs",
                "POST",
                {"items": [{"id": "retry1", "prompt": "17+25", "expect_contains": "42"}]},
                headers={"Authorization": f"Bearer {tok}"},
            )
            assert st_job == 202 and body_job["status"] == "queued", (st_job, body_job)
            job_id = body_job["job_id"]

            saw_202 = False
            final_body = None
            for _ in range(40):
                st_p, _, body_p = http_json(base_url2 + f"/v1/jobs/{job_id}", headers={"Authorization": f"Bearer {tok}"})
                if st_p == 202:
                    saw_202 = True
                    time.sleep(0.15)
                elif st_p == 200:
                    final_body = body_p
                    break
                else:
                    raise AssertionError(f"Unexpected poll status {st_p}: {body_p}")
            assert final_body and final_body["status"] == "done" and final_body["attempts"] >= 2 and mock_state["chat_calls"] == 2, (final_body, mock_state)
            report["tests"]["base_eth_verify_replay_409_and_503_to_202_retry"] = {
                "passed": True,
                "tx_hash": eth_sample["tx_hash"],
                "native_amount_eth": body_tok["payment"]["native_amount"],
                "replay_status": st_dup,
                "submit_status": st_job,
                "saw_202_poll": saw_202,
                "attempts": final_body["attempts"],
                "upstream_calls": mock_state["chat_calls"],
                "final_sha256": final_body["receipt"]["final_sha256"],
            }
        finally:
            srv2.shutdown(); srv2.server_close(); app2.stop_worker()
            mock_srv.shutdown(); mock_srv.server_close()

        # Test 3c & 5: Real Base USDC ERC-20 Transfer verification + REAL live :9931 completion through gateway
        base_url3, srv3, app3 = start_gateway(
            "http://127.0.0.1:9931",
            os.path.join(td, "usdc_live9931.db"),
            recipient=usdc_sample["recipient"],
            rate_limit_max=50,
        )
        try:
            st_tok_u, _, body_tok_u = http_json(base_url3 + "/v1/token", "POST", {"tx_hash": usdc_sample["tx_hash"], "asset": "USDC"})
            assert st_tok_u == 200 and body_tok_u["payment"]["asset"] == "USDC", (st_tok_u, body_tok_u)
            tok_u = body_tok_u["token"]

            st_j, _, body_j = http_json(
                base_url3 + "/v1/jobs",
                "POST",
                {
                    "items": [
                        {"id": "arith", "prompt": "Reply with only the number: 17+25", "expect_contains": "42"},
                        {"id": "echo", "prompt": "Reply with only the word: AUDIT", "expect_contains": "AUDIT"},
                    ]
                },
                headers={"Authorization": f"Bearer {tok_u}"},
            )
            assert st_j == 202 and body_j["status"] == "queued", (st_j, body_j)
            jid = body_j["job_id"]
            live_final = None
            for _ in range(120):
                st_p, _, body_p = http_json(base_url3 + f"/v1/jobs/{jid}", headers={"Authorization": f"Bearer {tok_u}"})
                if st_p == 202:
                    time.sleep(0.5)
                elif st_p == 200:
                    live_final = body_p
                    break
                else:
                    raise AssertionError(f"Unexpected live poll status {st_p}: {body_p}")
            assert live_final and live_final["status"] == "done", live_final
            rec = live_final["receipt"]
            assert rec["total"] == 2 and rec["passed"] == 2 and rec["cloud_calls"] == 0, rec
            report["tests"]["base_usdc_verify_and_live_9931_completion"] = {
                "passed": True,
                "tx_hash": usdc_sample["tx_hash"],
                "native_amount_usdc": body_tok_u["payment"]["native_amount"],
                "submit_status": st_j,
                "model": rec["model"],
                "total": rec["total"],
                "passed_items": rec["passed"],
                "cloud_calls": rec["cloud_calls"],
                "final_sha256": rec["final_sha256"],
            }
        finally:
            srv3.shutdown(); srv3.server_close(); app3.stop_worker()

    out_dir = r"C:\Users\Couch\AppData\Local\hermes\cincinnatus\staging\dispatcher\batch-audit-gateway"
    os.makedirs(out_dir, exist_ok=True)
    out_path = os.path.join(out_dir, "m2b_gateway_verification_receipt.json")
    with open(out_path, "w", encoding="utf-8") as f:
        json.dump(report, f, indent=2)
    print(json.dumps(report, indent=2))
    print("RECEIPT_WRITTEN:", out_path)


if __name__ == "__main__":
    main()
