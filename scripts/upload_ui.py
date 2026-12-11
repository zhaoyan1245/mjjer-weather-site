#!/usr/bin/env python3
"""把 dist/ 同步到香港 VPS 的 public/，带 md5 双向核对和旧资源清理。

为什么要有这个脚本：
  以前前端是手敲 scp，踩过三类坑——
  1) scp 说成功，远程还是旧文件（构建 hash 变了，页面仍跑旧 JS）；
  2) 每次构建都产生新 hash 的文件名，旧文件堆在 public/assets 下没人删，
     已经攒到 104 个 / 20MB，全是再也不会被请求的死资源；
  3) 传一半断掉，index.html 引用的 chunk 不存在，直接白屏。

所以固定成：先拉一份远程 md5 表 → 只传有差异的文件 → 传完复核 → 全一致才清理旧资源。
任何一步对不上就中止，宁可线上继续跑旧版本，也不留半新半旧的状态。

用法：
  python3 scripts/upload_ui.py              # 直接同步 dist/
  python3 scripts/upload_ui.py --build      # 先 npm run build（会自动跑检查）再同步
  python3 scripts/upload_ui.py --dry-run    # 只报告差异，不动远程
  python3 scripts/upload_ui.py --prune-only # 只清理旧 assets，不传文件
"""

import argparse
import hashlib
import os
import subprocess
import sys
import time

# 主机和密码不进仓库：优先读环境变量，其次读 ~/.wx-deploy.env（与 deploy.sh 共用一份）
def _load_deploy_env():
    env_path = os.environ.get("WX_DEPLOY_ENV") or os.path.expanduser("~/.wx-deploy.env")
    try:
        with open(env_path, "r", encoding="utf-8") as f:
            for line in f:
                line = line.strip()
                if not line or line.startswith("#") or "=" not in line:
                    continue
                k, v = line.split("=", 1)
                os.environ.setdefault(k.strip(), v.strip().strip('"').strip("'"))
    except OSError:
        pass


_load_deploy_env()

HOST = os.environ.get("WX_HOST") or ""
if not HOST:
    sys.exit("缺少 WX_HOST：请在 ~/.wx-deploy.env 里写 WX_HOST=root@<你的IP> 和 WX_PASS=<密码>")
RDIR = "/opt/weather-node"
PUB = f"{RDIR}/public"
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DIST = os.path.join(ROOT, "dist")

SSH_OPTS = [
    "-o", "StrictHostKeyChecking=no",
    "-o", "UserKnownHostsFile=/dev/null",
    "-o", "LogLevel=ERROR",
    "-o", "ConnectTimeout=15",
]

# public 下这些是构建产物之外的运行时文件，脚本不碰
PROTECTED = {"admin-tools.html.bak"}   # 前缀匹配


def setup_askpass():
    p = os.path.expanduser("~/askpass.sh")
    if not os.path.exists(p):
        with open(p, "w") as f:
            f.write('#!/bin/sh\nprintf "%s\\n" "$WX_PASS"\n')
        os.chmod(p, 0o700)
    os.environ["SSH_ASKPASS"] = p
    os.environ["SSH_ASKPASS_REQUIRE"] = "force"
    os.environ["DISPLAY"] = ":0"


def run(cmd, timeout=300):
    try:
        r = subprocess.run(["setsid"] + cmd, stdin=subprocess.DEVNULL,
                           stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=timeout)
    except subprocess.TimeoutExpired:
        return 124, ""
    out = r.stdout.decode("utf-8", "replace")
    return r.returncode, "\n".join(l for l in out.splitlines() if "Warning" not in l).strip()


def ssh(cmd, timeout=300):
    return run(["ssh"] + SSH_OPTS + [HOST, cmd], timeout=timeout)


def scp(local, remote, timeout=300):
    return run(["scp"] + SSH_OPTS + ["-q", local, f"{HOST}:{remote}"], timeout=timeout)


def md5_bytes(path):
    h = hashlib.md5()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def local_tree():
    """dist 下所有文件，相对 dist 的 posix 路径"""
    out = {}
    for dirpath, _, files in os.walk(DIST):
        for fn in files:
            full = os.path.join(dirpath, fn)
            out[os.path.relpath(full, DIST).replace(os.sep, "/")] = full
    return out


def remote_table():
    """一次往返拿到整个 public 的 md5 表，避免逐文件 ssh（100+ 个字体分片会拖到几分钟）"""
    code, out = ssh(f"cd {PUB} && find . -type f -exec md5sum {{}} + 2>/dev/null")
    if code != 0:
        return None
    table = {}
    for line in out.splitlines():
        line = line.strip()
        if len(line) < 34:
            continue
        digest, _, path = line.partition("  ")
        path = path.lstrip("./")
        if len(digest) == 32 and path:
            table[path] = digest
    return table


def prune(remote, local, dry_run=False, keep_days=30):
    """删掉 public/assets 下本次构建不再引用的文件，先挪到备份目录"""
    stale = sorted(p for p in remote if p.startswith("assets/") and p not in local)
    if not stale:
        print("  没有需要清理的旧资源")
        return 0
    total = 0
    for p in stale:
        code, out = ssh(f"stat -c %s {PUB}/{p} 2>/dev/null", timeout=30)
        if out.isdigit():
            total += int(out)
    print(f"  {len(stale)} 个旧文件待清理，约 {total/1024/1024:.1f} MB")
    if dry_run:
        for s in stale[:8]:
            print(f"    - {s}")
        if len(stale) > 8:
            print(f"    ... 共 {len(stale)} 个")
        return total

    stamp = time.strftime("%m%d-%H%M")
    bak = f"{RDIR}/.assets-bak/{stamp}"
    ssh(f"mkdir -p {bak}")
    # 一次打包挪走，别逐个 mv（101 个文件就是 101 次往返）
    listing = "\n".join(stale)
    code, out = ssh(
        f"cd {PUB} && printf '%s\\n' {sh_quote(listing)} | tar czf /tmp/oldassets.tgz -T - 2>/dev/null "
        f"&& tar xzf /tmp/oldassets.tgz -C {bak} && printf '%s\\n' {sh_quote(listing)} | xargs -r rm -f "
        f"&& rm -f /tmp/oldassets.tgz && echo OK"
    )
    if "OK" not in out:
        print(f"  清理失败，assets 保持原样：{out[:200]}")
        return 0
    print(f"  已挪到 {bak}")
    ssh(f"find {RDIR}/.assets-bak -maxdepth 1 -mindepth 1 -type d -mtime +{keep_days} -exec rm -rf {{}} + 2>/dev/null")
    print(f"  {keep_days} 天前的备份已自动清掉")
    # tar 打包后原目录可能留下空子目录
    ssh(f"find {PUB}/assets -mindepth 1 -type d -empty -delete 2>/dev/null")
    return total


def sh_quote(s):
    return "'" + s.replace("'", "'\\''") + "'"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--build", action="store_true")
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--prune-only", action="store_true")
    ap.add_argument("--keep-days", type=int, default=30)
    args = ap.parse_args()

    if args.build:
        print("== 构建 ==")
        if subprocess.run(["npm", "run", "build"], cwd=ROOT).returncode != 0:
            print("构建失败（检查或打包没过），已中止")
            return 1

    if not os.path.isdir(DIST) or not os.path.exists(os.path.join(DIST, "index.html")):
        print(f"{DIST} 不存在或不完整，先跑 npm run build 或加 --build")
        return 1

    setup_askpass()
    local = local_tree()
    own = {k: v for k, v in local.items() if not any(k.startswith(p) for p in PROTECTED)}
    nbytes = sum(os.path.getsize(p) for p in own.values())
    print(f"== 本地 dist ==")
    print(f"  {len(own)} 个文件 / {nbytes/1024/1024:.1f} MB")

    print("\n== 拉远程 md5 表 ==")
    remote = remote_table()
    if remote is None:
        print("  读取失败，检查网络或密码")
        return 1
    print(f"  远程 {len(remote)} 个文件")

    if args.prune_only:
        print("\n== 清理旧资源 ==")
        prune(remote, own, args.dry_run, args.keep_days)
        return 0

    need = sorted(k for k, v in own.items() if remote.get(k) != md5_bytes(v))
    same = len(own) - len(need)
    print(f"\n== 差异 ==")
    print(f"  {same} 个一致，{len(need)} 个需要上传")
    for k in need[:10]:
        print(f"    ↑ {k}")
    if len(need) > 10:
        print(f"    ... 共 {len(need)} 个")

    if args.dry_run:
        print("\n== 清理预览 ==")
        prune(remote, own, True, args.keep_days)
        print("\ndry-run 结束，未改动远程")
        return 0

    if need:
        print("\n== 上传 ==")
        if len(need) <= 8:
            for k in need:
                c, o = scp(own[k], f"{PUB}/{k}")
                if c != 0:
                    print(f"  ✗ {k}：{o[:160]}")
                    return 1
            print(f"  ↑ 逐个传了 {len(need)} 个")
        else:
            # 文件多时打包一次传，省掉 N 次往返
            tmp = "/tmp/ui_upload.tgz"
            r = subprocess.run(["tar", "czf", tmp, "-C", DIST] + need)
            if r.returncode != 0:
                print("  打包失败")
                return 1
            for d in {os.path.dirname(k) for k in need if "/" in k}:
                ssh(f"mkdir -p {PUB}/{d}")
            c, o = scp(tmp, "/tmp/ui_upload.tgz")
            if c != 0:
                print(f"  传输失败：{o[:160]}")
                return 1
            c, o = ssh(f"cd {PUB} && tar xzf /tmp/ui_upload.tgz && rm -f /tmp/ui_upload.tgz && echo OK")
            if "OK" not in o:
                print(f"  解包失败：{o[:200]}")
                return 1
            os.remove(tmp)
            print(f"  ↑ 打包传了 {len(need)} 个")

        print("\n== 复核 md5 ==")
        remote2 = remote_table()
        if remote2 is None:
            print("  复核时读不到远程表，已中止清理（文件已传，请手动确认）")
            return 1
        bad = [k for k in need if remote2.get(k) != md5_bytes(own[k])]
        if bad:
            print(f"  ✗ {len(bad)} 个仍不一致：{', '.join(bad[:6])}")
            print("  已中止清理，容器未动")
            return 1
        print(f"  ✓ {len(need)} 个全部一致")
        remote = remote2

    print("\n== 清理旧资源 ==")
    prune(remote, own, False, args.keep_days)

    print("\n== 线上检查 ==")
    c, out = ssh("curl -s -m 20 -o /dev/null -w '%{http_code}' https://weather.mjjer.cn/", timeout=60)
    print(f"  首页 HTTP {out.strip()}")
    c, out = ssh("curl -s -m 20 https://weather.mjjer.cn/index.html | grep -o 'index-[A-Za-z0-9_-]*\\.js' | head -1", timeout=60)
    print(f"  线上引用 {out.strip() or '（未取到）'}")
    c, out = ssh(f"du -sh {PUB}/assets | cut -f1", timeout=60)
    print(f"  assets 目录现在 {out.strip()}")
    print("\n完成。")
    return 0


if __name__ == "__main__":
    sys.exit(main())