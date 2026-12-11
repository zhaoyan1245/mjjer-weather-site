#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Earthdata token 到期自检与续期 —— 在 weather-node 容器内运行

为什么不需要碰 VPS 宿主机：
    应用侧（server/earthdata.js）读 token 的顺序是「/data/earthdata-token.txt 优先，
    环境变量兜底」。这个文件在 /data 数据卷里，容器内有写权限。所以续期脚本只要把
    新 token 写进这个文件，下一次接口调用立刻就是新 token —— 不用改 .env，不用重建
    容器，宿主机上什么都不用配。

    .env 里的 EARTHDATA_TOKEN 只是首次部署的种子；哪天 /data 丢了，重新填一次就行。

为什么用标准库 urllib 而不用 requests：
    镜像里虽然有 /opt/mcp-venv，但这个脚本一天只跑一次、只发两三个请求，
    少一个依赖就少一处以后会因为环境变动而挂掉的地方。
"""

import base64
import json
import os
import pathlib
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

ISS = "https://urs.earthdata.nasa.gov"
TOKEN_FILE = pathlib.Path("/data/earthdata-token.txt")
THRESHOLD_DAYS = 21      # 剩余天数少于这个值就续期
MAX_TOKENS = 2           # EDL 官方限制：每个账号最多 2 个有效 token（2026-07 文档）
REVOKE_AT = 2            # 满了就得先作废再建，否则 create 直接 403 max_token_limit


def load_token():
    """文件优先，但文件里的票**必须能解析**才算数。

    以前只判「非空」，一旦文件被写坏（半截、残留换行、写到一半被读），
    就会一路走到「不是合法 JWT」并报 ERR，而明明 .env 里还有一张好票躺在兜里。
    现在坏票自动退回种子票，别让一次写坏把整条链路卡死。
    """
    try:
        t = TOKEN_FILE.read_text(encoding="utf-8").strip()
    except OSError:
        t = ""
    if t and exp_of(t):
        return t
    env = os.environ.get("EARTHDATA_TOKEN", "").strip()
    if t and not exp_of(t):
        print(f"文件里的 token 解析不了（{len(t)} 字符），临时回退到环境变量种子", file=sys.stderr)
    return env if exp_of(env) else (t or env)


def exp_of(token):
    """从 JWT 里取 exp。不验签——只是看自己这张票什么时候到期。"""
    try:
        seg = token.split(".")[1]
        seg += "=" * (-len(seg) % 4)          # base64url 补齐 padding
        payload = json.loads(base64.urlsafe_b64decode(seg.encode("ascii")))
        exp = payload.get("exp")
        return int(exp) if isinstance(exp, (int, float)) else None
    except Exception:
        return None


def days_left(token):
    exp = exp_of(token)
    if not exp:
        return None
    return round((exp - time.time()) / 86400)


def creds():
    u = os.environ.get("EARTHDATA_USER", "").strip()
    p = os.environ.get("EARTHDATA_PASS", "")
    return (u, p) if u and p else (None, None)


def basic_auth(user, password):
    raw = f"{user}:{password}".encode("utf-8")
    return "Basic " + base64.b64encode(raw).decode("ascii")


def call(method, path, auth, body=None, timeout=25):
    data = body.encode("utf-8") if body else None
    req = urllib.request.Request(ISS + path, data=data, method=method)
    req.add_header("Authorization", auth)
    req.add_header("Accept", "application/json")
    if data:
        req.add_header("Content-Type", "application/x-www-form-urlencoded")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return resp.status, resp.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode("utf-8", "replace")[:200]
    except Exception as e:                     # 网络/超时/证书
        return 0, str(e)[:200]


def call_bearer(method, path, token, body=None, timeout=25):
    """用 Bearer 调接口（renew_token 只认这种方式，不认 Basic）。"""
    data = body.encode("utf-8") if body else None
    req = urllib.request.Request(ISS + path, data=data, method=method)
    req.add_header("Authorization", "Bearer " + token)
    req.add_header("Accept", "application/json")
    if data:
        req.add_header("Content-Type", "application/x-www-form-urlencoded")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return resp.status, resp.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode("utf-8", "replace")[:200]
    except Exception as e:
        return 0, str(e)[:200]


def renew_with_bearer(token):
    """原地换票：旧票作废、新票到手，不占用新的名额。
    这是首选路径——EDL 只给 2 个名额，create 式续期迟早会撞上限。"""
    status, text = call_bearer("POST", "/api/users/renew_token", token)
    if status != 200:
        return None, f"renew HTTP {status} {text[:120]}"
    try:
        j = json.loads(text)
    except Exception:
        return None, "renew 返回不是 JSON"
    tok = j.get("access_token")
    return (tok, None) if tok else (None, "renew 返回里没有 access_token")


def revoke_token(auth, token):
    """POST /api/users/revoke_token + body token=...  官方文档给的删除方式。"""
    status, _ = call("POST", "/api/users/revoke_token", auth, "token=" + urllib.parse.quote(token, safe=""))
    return status in (200, 204)


def list_tokens(auth):
    status, text = call("GET", "/api/users/tokens", auth)
    if status != 200:
        return []
    try:
        j = json.loads(text)
        return j if isinstance(j, list) else []
    except Exception:
        return []


def create_token(auth):
    status, text = call("POST", "/api/users/token", auth, "token_name=mjjer-weather-auto")
    if status not in (200, 201):
        return None, f"HTTP {status} {text[:120]}"
    try:
        j = json.loads(text)
    except Exception:
        return None, "返回不是 JSON"
    tok = j.get("access_token")
    return (tok, None) if tok else (None, "返回里没有 access_token")


def delete_token(auth, token):
    return revoke_token(auth, token)


def save(token):
    """原子写：写同目录临时文件再 os.replace。

    原来是直接 write_text，它先把文件截成 0 字节再写内容。正好在那一瞬间
    有别的请求/自检读文件，拿到的就是空串或半截 —— 这就是「续期成功两秒后
    又冒出不是合法 JWT」的来源。os.replace 是同一分区的 rename，原子生效。
    """
    tmp = TOKEN_FILE.with_name(TOKEN_FILE.name + ".tmp")
    tmp.write_text(token.strip(), encoding="utf-8")
    try:
        os.chmod(tmp, 0o600)
    except OSError:
        pass
    os.replace(tmp, TOKEN_FILE)


def main():
    cur = load_token()
    if not cur:
        print("ERR|没有可用 token：/data/earthdata-token.txt 和 EARTHDATA_TOKEN 都是空的")
        return 0

    left = days_left(cur)
    if left is None:
        print("ERR|现有 token 不是合法 JWT，无法判断到期时间")
        return 0

    forced = os.environ.get("ED_FORCE") == "1"
    if not forced and left > THRESHOLD_DAYS:
        print(f"SKIP|token 还有 {left} 天到期，未到阈值（{THRESHOLD_DAYS} 天），本次跳过")
        return 0

    user, password = creds()
    if not user:
        print(f"ERR|token 只剩 {left} 天，但容器里没有 EARTHDATA_USER / EARTHDATA_PASS，无法自动续期")
        return 1

    auth = basic_auth(user, password)

    # 首选：用当前 token 原地续期，旧票当场作废、不占新名额
    fresh, err = renew_with_bearer(cur)
    note = "原地换票（旧票已失效）"

    if not fresh:
        # 退路：先把旧票作废腾出名额，再建新票。
        # EDL 每人只给 2 个名额，占满时 create 会直接 403 max_token_limit。
        revoke_token(auth, cur)
        for t in list_tokens(auth):
            if t.get("access_token") in (cur, fresh):
                continue
            revoke_token(auth, t.get("access_token", ""))
        fresh, err2 = create_token(auth)
        if not fresh:
            print(f"ERR|续期失败（现票还剩 {left} 天）：renew 不通（{err}）；revoke+create 也不通（{err2}）")
            return 1
        note = "作废旧票后新建"

    save(fresh)
    new_left = days_left(fresh)
    print(f"OK|已续期：新 token 有效 {new_left} 天，{note}；原票剩余 {left} 天；新值已写入 {TOKEN_FILE}，应用侧立即生效")
    return 0


if __name__ == "__main__":
    sys.exit(main())