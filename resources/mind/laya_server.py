"""Laya, Stitch's System 1 (docs/MIND.md section 15).

A tiny loopback server around Convai Innovations' Laya decision model (Apache-2.0, github.com/NandhaKishorM/laya):
POST /decide {"state": str, "questions": {name: {type, instructions, criteria}}} answers every question in one
forward pass and returns, per question, a probability for each option (normalised here from whatever shape the
installed `laya` version reports). GET /health. A bearer token guards both; it binds 127.0.0.1 only and exits when
its stdin closes (Stitch quit).

Run: python laya_server.py --port 3990 --token <t> [--device cpu|cuda] [--model convaiinnovations/laya]
"""

import argparse
import json
import os
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

router = None
ready = threading.Event()
load_error = None


def load(device: str, model: str) -> None:
    global router, load_error
    try:
        os.environ.setdefault("LAYA_DEVICE", device)
        from laya import Router  # type: ignore

        try:
            router = Router(default=model, preload=True) if model else Router(preload=True)
        except TypeError:
            router = Router()
        ready.set()
    except Exception as e:  # noqa: BLE001 - reported over /health
        load_error = f"{type(e).__name__}: {e}"
        ready.set()


def probs_of(answer, criteria):
    """label -> probability from a Laya answer, whatever its shape."""
    labels = list((criteria or {}).keys())
    if isinstance(answer, dict):
        for key in ("probabilities", "probs", "distribution", "scores", "option_probs"):
            v = answer.get(key)
            if isinstance(v, dict) and v:
                total = sum(float(x) for x in v.values()) or 1.0
                return {str(k): float(x) / total for k, x in v.items()}
            if isinstance(v, (list, tuple)) and len(v) == len(labels):
                total = sum(float(x) for x in v) or 1.0
                return {labels[i]: float(v[i]) / total for i in range(len(labels))}
        choice = answer.get("choice") or answer.get("label")
        conf = float(answer.get("confidence", 0.6) or 0.6)
        if choice is not None and labels:
            rest = (1.0 - conf) / max(1, len(labels) - 1)
            return {l: (conf if l == choice else rest) for l in labels}
        if "noul" in answer:
            p = float(answer["noul"])
            return {"yes": p, "no": 1.0 - p}
    return {}


class Handler(BaseHTTPRequestHandler):
    token = ""

    def log_message(self, *args):  # quiet
        pass

    def _auth(self) -> bool:
        if self.headers.get("Authorization") != f"Bearer {self.token}":
            self.send_response(401)
            self.end_headers()
            return False
        return True

    def _json(self, code: int, body) -> None:
        data = json.dumps(body, default=str).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        if not self._auth():
            return
        if self.path == "/health":
            self._json(200, {"ready": ready.is_set() and router is not None, "loading": not ready.is_set(), "error": load_error})
        else:
            self._json(404, {"error": "not found"})

    def do_POST(self):
        if not self._auth():
            return
        if self.path != "/decide":
            return self._json(404, {"error": "not found"})
        ready.wait(600)
        if router is None:
            return self._json(503, {"error": load_error or "not loaded"})
        try:
            n = int(self.headers.get("Content-Length", "0"))
            req = json.loads(self.rfile.read(n) or b"{}")
            questions = req.get("questions") or {}
            result = router.predict(req.get("state", ""), questions)
            answers = result.get("answers", {}) if isinstance(result, dict) else {}
            out = {name: probs_of(answers.get(name), q.get("criteria")) for name, q in questions.items()}
            self._json(200, {"probs": out, "model": (result.get("routing") or {}).get("model") if isinstance(result, dict) else None})
        except Exception as e:  # noqa: BLE001
            self._json(500, {"error": f"{type(e).__name__}: {e}"})


def watch_stdin() -> None:
    try:
        while sys.stdin.read(1):
            pass
    except Exception:  # noqa: BLE001
        pass
    os._exit(0)


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, required=True)
    ap.add_argument("--token", required=True)
    ap.add_argument("--device", default="cpu")
    ap.add_argument("--model", default="")
    a = ap.parse_args()
    Handler.token = a.token
    threading.Thread(target=watch_stdin, daemon=True).start()
    threading.Thread(target=load, args=(a.device, a.model), daemon=True).start()
    ThreadingHTTPServer(("127.0.0.1", a.port), Handler).serve_forever()


if __name__ == "__main__":
    main()
