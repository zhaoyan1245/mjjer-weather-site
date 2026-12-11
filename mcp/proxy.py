#!/usr/bin/env python3
"""华风爱科天气 MCP 的 HTTP 代理

为什么要有它：官方 MCP 是 stdio 协议，Node 后端（weather-node）没法直接说，
而 MCP 又与 REST 共用同一套配额（500 次/天），必须串行、可计数、能缓存。
这里把 stdio 包一层 HTTP：
    GET  /health          -> 进程状态 + 密钥是否配置 + 工具数
    GET  /tools           -> 工具清单
    POST /call            -> {"name": "...", "arguments": {...}} 调一个工具
响应里的 text 若本身是 JSON，会再解析一层，方便调用方直接用。

部署位置：随 weather-node 镜像一起，由 server/mcp.js 按需 spawn（详见那边的注释）。
只监听 127.0.0.1 —— 它是容器内的私有后端，不该对任何网络暴露。
"""
import json
import os
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

KEY = (os.environ.get("WEATHERCN_OPENAPI_KEY") or "").strip()
PORT = int(os.environ.get("PORT") or 8090)
LOCK = threading.Lock()
SEQ = [0]
BUF = {}
PROC = None
TOOLS = []


def _pump():
    for line in PROC.stdout:
        line = line.strip()
        if not line:
            continue
        try:
            msg = json.loads(line)
        except Exception:
            continue
        i = msg.get("id")
        if i is not None and i in BUF:
            BUF[i].append(msg)


def _entry():
    """优先用同目录（venv/bin）里的可执行文件，避免依赖 PATH 恰好对不对。"""
    exe = os.path.join(os.path.dirname(sys.executable), "weatherwork-consumer-mcp")
    return exe if os.path.exists(exe) else "weatherwork-consumer-mcp"


def start():
    global PROC
    env = dict(os.environ)
    env["WEATHERCN_OPENAPI_KEY"] = KEY
    PROC = subprocess.Popen(
        [_entry()], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL, env=env, text=True, bufsize=1)
    threading.Thread(target=_pump, daemon=True).start()
    rpc("initialize", {"protocolVersion": "2024-11-05", "capabilities": {},
                       "clientInfo": {"name": "weather-mcp-proxy", "version": "1"}})
    with LOCK:
        SEQ[0] += 1
        i = SEQ[0]
        BUF[i] = []
        PROC.stdin.write(json.dumps({"jsonrpc": "2.0", "method": "notifications/initialized", "params": {}}) + "\n")
        PROC.stdin.flush()
        BUF.pop(i, None)


def rpc(method, params, timeout=45):
    with LOCK:
        SEQ[0] += 1
        i = SEQ[0]
        BUF[i] = []
        try:
            PROC.stdin.write(json.dumps({"jsonrpc": "2.0", "id": i, "method": method, "params": params}) + "\n")
            PROC.stdin.flush()
        except Exception as e:
            BUF.pop(i, None)
            return {"error": {"message": "stdin failed: %s" % e}}
        t0 = time.time()
        while time.time() - t0 < timeout:
            if BUF.get(i):
                r = BUF[i].pop(0)
                BUF.pop(i, None)
                return r
            time.sleep(0.04)
        BUF.pop(i, None)
        return {"error": {"message": "timeout after %ss" % timeout}}


RESTARTS = []


def ensure_proc():
    """MCP 子进程被 OOM / kill 掉后，下一次请求自动拉起，别让调用方吃到 BrokenPipe。
    1 分钟内重启超过 5 次就放弃，避免拖着一个必然崩溃的进程空转。"""
    global TOOLS
    if PROC is not None and PROC.poll() is None:
        return True
    now = time.time()
    RESTARTS.append(now)
    while RESTARTS and now - RESTARTS[0] > 60:
        RESTARTS.pop(0)
    if len(RESTARTS) > 5:
        return False
    TOOLS = []
    try:
        start()
    except Exception:
        return False
    return True


def call_tool(name, args):
    r = rpc("tools/call", {"name": name, "arguments": args or {}})
    out = {"ok": False, "raw": r}
    res = r.get("result") or {}
    blocks = res.get("content") or []
    if blocks and blocks[0].get("type") == "text":
        txt = blocks[0].get("text") or ""
        try:
            parsed = json.loads(txt)
            out["data"] = parsed
            out["ok"] = not parsed.get("error")
        except Exception:
            out["text"] = txt
            out["ok"] = True
    if r.get("error"):
        out["error"] = r["error"]
    return out


class H(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def _send(self, obj, code=200):
        b = json.dumps(obj, ensure_ascii=False).encode()
        self.send_response(code)
        self.send_header("content-type", "application/json; charset=utf-8")
        self.send_header("content-length", str(len(b)))
        self.end_headers()
        self.wfile.write(b)

    def log_message(self, *a):
        pass

    def do_GET(self):
        p = self.path.split("?")[0]
        if p == "/health":
            if not TOOLS:
                r = rpc("tools/list", {})
                TOOLS.extend([t["name"] for t in (r.get("result") or {}).get("tools", [])])
            return self._send({"ok": PROC is not None and PROC.poll() is None,
                               "key": bool(KEY), "tools": len(TOOLS), "pid": PROC.pid if PROC else 0})
        if p == "/tools":
            if not TOOLS:
                r = rpc("tools/list", {})
                TOOLS.extend([t["name"] for t in (r.get("result") or {}).get("tools", [])])
            return self._send({"ok": True, "tools": TOOLS})
        return self._send({"ok": False, "msg": "not found"}, 404)

    def do_POST(self):
        n = int(self.headers.get("content-length") or 0)
        body = self.rfile.read(n) if n else b"{}"
        try:
            q = json.loads(body or b"{}")
        except Exception:
            return self._send({"ok": False, "msg": "bad json"}, 400)
        name = q.get("name") or ""
        if not name:
            return self._send({"ok": False, "msg": "name required"}, 400)
        if not ensure_proc():
            return self._send({"ok": False, "msg": "MCP 子进程连续崩溃，已暂停拉起"}, 503)
        t0 = time.time()
        out = call_tool(name, q.get("arguments") or {})
        out["ms"] = int((time.time() - t0) * 1000)
        out["tool"] = name
        return self._send(out)


if __name__ == "__main__":
    start()
    print("weather-mcp proxy listening 127.0.0.1:%d key=%s" % (PORT, bool(KEY)), flush=True)
    ThreadingHTTPServer(("127.0.0.1", PORT), H).serve_forever()