#!/bin/bash
# 部署到香港 VPS（/opt/weather-node），带 md5 双向校验。
#
# 为什么有这个脚本：手工 scp 出过两次事故——
#   1) scp 报成功但远程还是旧文件（新值 md5 对不上才发现）
#   2) 多个窗口同时改仓库，谁覆盖谁看不出来
# 所以这里改成「传完必须逐文件核对 md5，全部一致才重启容器」，
# 不一致就打印差异并退出，绝不重启一个跑着旧代码的容器。
#
# 用法：
#   ./deploy.sh                       # 默认部署后端 + 后台页
#   ./deploy.sh server/core.js        # 只部署指定文件
#   ./deploy.sh --check               # 只核对远程与本地是否一致，不做任何改动

set -u
# 主机和密码不进仓库：从 ~/.wx-deploy.env 读（chmod 600，在仓库外）。
# 以前这里是明文 root 密码，一旦仓库被 clone / 转公开 / 加协作者，VPS 就等于交出去了。
DEPLOY_ENV="${WX_DEPLOY_ENV:-$HOME/.wx-deploy.env}"
if [ -f "$DEPLOY_ENV" ]; then
  # shellcheck disable=SC1090
  . "$DEPLOY_ENV"
fi
HOST="${WX_HOST:?缺少 WX_HOST：请在 $DEPLOY_ENV 里写 WX_HOST=root@<你的IP> 和 WX_PASS=<密码>}"
RDIR="/opt/weather-node"
BAK_STAMP=$(date +%m%d-%H%M)

DEFAULT_FILES="server/core.js server/providers.js server/admin.js server/search.js server/pysearch.js server/index.js server/weather.js server/scheduler.js server/scenic-audit.js server/scenicdb.js server/jobs/hf-probe.js public/admin-tools.html scripts/build_pinyin.py scripts/earthdata_renew.py"

CHECK_ONLY=0
if [ "${1:-}" = "--check" ]; then CHECK_ONLY=1; shift; fi
FILES="${*:-$DEFAULT_FILES}"

# ---- ssh 凭据（密码只从 ~/.wx-deploy.env 来，脚本里不留明文）----
ASKPASS="$HOME/.wx-deploy-askpass.sh"
# 注意生成出来的必须是 printf "%s\n" "$WX_PASS"：\n 不加引号会被 sh 拆成 n，密码尾上多一个字符
printf '#!/bin/sh\nprintf "%%s\\n" "$WX_PASS"\n' > "$ASKPASS"; chmod 700 "$ASKPASS"
: "${WX_PASS:?缺少 WX_PASS：请在 $DEPLOY_ENV 里写 WX_PASS=<密码>}"
export WX_PASS
export SSH_ASKPASS="$ASKPASS" SSH_ASKPASS_REQUIRE=force DISPLAY=:0
SSH="setsid ssh -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR"
SCP="setsid scp -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR -q"

say() { printf '%s\n' "$*"; }

# ---- 0. 部署前强制检查 ----
# pre-commit 能被 `git commit --no-verify` 绕过，这里是最后一道闸：
# 不管代码怎么进来的，重复定义 / 景区前缀越界没过就不许上生产。
if [ "$CHECK_ONLY" != "1" ]; then
  if ! node scripts/check-dupes.cjs --strict >/tmp/_dupcheck.log 2>&1; then
    say "== 部署前检查未通过 =="
    tail -20 /tmp/_dupcheck.log
    say "已中止部署，线上仍是旧版本。"
    exit 1
  fi
  say "== 部署前检查通过（$(grep -o '0 处 error.*' /tmp/_dupcheck.log || echo ok)） =="
  say ""
fi

# 取远程某个文件的 md5。ssh 偶发返回空会把「传成功」误判成「失败」，
# 所以这里重试三次，只认 32 位十六进制，拿不到就返回空让调用方判失败。
rmd5() {
  local f="$1" out="" i
  for i in 1 2 3; do
    out=$($SSH "$HOST" "md5sum $RDIR/$f" </dev/null 2>/dev/null | grep -aoE '^[0-9a-f]{32}' | head -1)
    [ -n "$out" ] && break
    sleep 1
  done
  printf '%s' "$out"
}

# ---- 1. 本地 md5 ----
MISMATCH=0
say "== 本地 vs 远程 =="
for f in $FILES; do
  [ -f "$f" ] || { say "  ✗ 本地缺失 $f"; MISMATCH=1; continue; }
  lsum=$(md5sum "$f" | cut -d' ' -f1)
  rsum=$(rmd5 "$f")
  if [ "$lsum" = "$rsum" ]; then
    say "  = $f"
  else
    say "  ≠ $f  本地 ${lsum:0:8} / 远程 ${rsum:0:8}"
    MISMATCH=1
  fi
done

if [ "$CHECK_ONLY" = "1" ]; then
  [ "$MISMATCH" = "0" ] && say "全部一致" || say "存在差异（未做任何改动）"
  exit $MISMATCH
fi
[ "$MISMATCH" = "0" ] && { say "远程已是最新，无需部署"; exit 0; }

# ---- 2. 备份远程旧文件 ----
say ""
say "== 备份远程旧文件到 $RDIR/.deploy-bak/$BAK_STAMP =="
$SSH "$HOST" "mkdir -p $RDIR/.deploy-bak/$BAK_STAMP && cd $RDIR && for f in $FILES; do [ -f \"\$f\" ] && mkdir -p .deploy-bak/$BAK_STAMP/\$(dirname \$f) && cp \$f .deploy-bak/$BAK_STAMP/\$f; done; echo done" </dev/null 2>&1 | grep -av Warning

# ---- 3. 上传 ----
say ""
say "== 上传 =="
for f in $FILES; do
  [ -f "$f" ] || continue
  $SCP "$f" "$HOST:$RDIR/$f" </dev/null 2>/dev/null && say "  ↑ $f"
done

# ---- 4. 复核 ----
say ""
say "== 复核 =="
STILL=0
for f in $FILES; do
  [ -f "$f" ] || continue
  lsum=$(md5sum "$f" | cut -d' ' -f1)
  # 容器内路径也要核一遍：server/ 和 public/ 是挂载进去的
  rsum=$(rmd5 "$f")
  if [ "$lsum" = "$rsum" ]; then
    say "  ✓ $f"
  else
    say "  ✗ $f 仍然不一致（本地 ${lsum:0:8} / 远程 ${rsum:0:8}）——已中止，容器未重启"
    STILL=1
  fi
done

if [ "$STILL" = "1" ]; then
  say ""
  say "部署失败：有文件没传上去。旧版本仍在运行，可用下面的命令回滚："
  say "  ssh $HOST 'cd $RDIR && cp -r .deploy-bak/$BAK_STAMP/* .'"
  exit 1
fi

# ---- 5. 重启 + 健康检查 ----
say ""
say "== 重启容器 =="
$SSH "$HOST" "docker restart weather-node >/dev/null && sleep 9 && docker logs --tail 2 weather-node" </dev/null 2>&1 | grep -av Warning

say ""
say "== 健康检查 =="
CODE=$($SSH "$HOST" "curl -s -m 25 'https://weather.mjjer.cn/api?location=118.17,30.13' | head -c 200" </dev/null 2>/dev/null | grep -av Warning)
case "$CODE" in
  *'"code":"200"'*) say "  ✓ 主天气接口 200" ;;
  *) say "  ✗ 主天气接口异常：${CODE:0:120}"
     say "  回滚：ssh $HOST 'cd $RDIR && cp -r .deploy-bak/$BAK_STAMP/* . && docker restart weather-node'"
     exit 1 ;;
esac

ST=$($SSH "$HOST" "docker exec weather-node node -e 'const C=require(\"/app/server/core.js\");const s=C.stateRead();console.log(JSON.stringify({q:s.quota,src:s.src,lim:s.limits}))'" </dev/null 2>/dev/null | grep -av Warning)
say "  状态：$ST"
say ""
say "完成。"