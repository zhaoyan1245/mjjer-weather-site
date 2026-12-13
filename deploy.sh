#!/bin/bash
# 部署到香港 VPS：构建上下文用 tar 通过 SSH 打流送进 docker build，宿主机不留任何代码目录。
#
# 为什么这么做：代码烘进镜像之后，宿主机再留一份 server/ public/ 只是构建上下文的副产物，
# 既容易和镜像里的版本对不上，也违背「除了备份和必要脚本，东西都放容器里」的原则。
# 现在宿主上只剩：docker-compose.yml、.env、备份与运维脚本。
#
# 用法：
#   ./deploy.sh                 # 全量：Dockerfile + server/ public/ scripts/ mcp/ 打流构建
#   ./deploy.sh --no-cache      # 连基础镜像层一起重建（改了 apk/pip 依赖时用）
#   ./deploy.sh --check         # 只比容器内 /app 与本地仓库是否一致，不改动任何东西
#
# 单个文件的小改动用 ./hotfix.sh，不必走完整构建。

set -u
DEPLOY_ENV="${WX_DEPLOY_ENV:-$HOME/.wx-deploy.env}"
if [ -f "$DEPLOY_ENV" ]; then
  # shellcheck disable=SC1090
  . "$DEPLOY_ENV"
fi
HOST="${WX_HOST:?缺少 WX_HOST：请在 $DEPLOY_ENV 里写 WX_HOST=root@<你的IP> 和 WX_PASS=<密码>}"
RDIR="/opt/weather-node"
IMG="weather-node:22py"
PREV="weather-node:prev"
DIRS="server scripts mcp"      # 与容器同名的目录（public 由 dist 生成，单独处理）

NO_CACHE=0
NO_BUILD=0
CHECK_ONLY=0
for a in "$@"; do
  case "$a" in
    --no-cache) NO_CACHE=1 ;;
    --no-build) NO_BUILD=1 ;;
    --check) CHECK_ONLY=1 ;;
    *) echo "未知参数：$a"; exit 2 ;;
  esac
done

# ---- ssh 凭据（密码只从 ~/.wx-deploy.env 来，脚本里不留明文）----
ASKPASS="$HOME/.wx-deploy-askpass.sh"
printf '#!/bin/sh\nprintf "%%s\\n" "$WX_PASS"\n' > "$ASKPASS"; chmod 700 "$ASKPASS"
: "${WX_PASS:?缺少 WX_PASS：请在 $DEPLOY_ENV 里写}"
export WX_PASS SSH_ASKPASS="$ASKPASS" SSH_ASKPASS_REQUIRE=force DISPLAY=:0
SSH="setsid ssh -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR -o Compression=no"

say() { printf '%s\n' "$*"; }

# 本地清单：形如 "server/core.js  md5"，与容器内算出来的格式完全对齐才能直接 diff
local_manifest() {
  {
    for d in $DIRS; do
      [ -d "$d" ] || continue
      # server/.wxcache 是本地跑 dev 时的数据目录（WX_DATA 默认值），已在 .dockerignore 里排除
      ( cd "$d" && find . -type f -not -path './.wxcache/*' -exec md5sum {} + 2>/dev/null | sed "s#  \./#  $d/#" )
    done
    if [ -d dist ]; then
      ( cd dist && find . -type f -exec md5sum {} + 2>/dev/null | sed "s#  \./#  public/#" )
    fi
  } | LC_ALL=C sort -k2   # 两边同一套排序规则，否则 locale 不同会出假差异
}
remote_manifest() {
  $SSH "$HOST" "for d in server public scripts mcp; do docker exec weather-node sh -c \"cd /app/\$d 2>/dev/null && find . -type f -exec md5sum {} +\" 2>/dev/null | sed \"s#  \./#  \$d/#\"; done | LC_ALL=C sort -k2" \
    </dev/null 2>/dev/null | tr -d '\r'
}

if [ "$CHECK_ONLY" = "1" ]; then
  say "== 容器内 /app 与本地仓库的差异 =="
  local_manifest > /tmp/_local_manifest.txt
  remote_manifest > /tmp/_remote_manifest.txt
  if diff -q /tmp/_local_manifest.txt /tmp/_remote_manifest.txt >/dev/null 2>&1; then
    say "  完全一致（$(wc -l < /tmp/_local_manifest.txt) 个文件）"
  else
    say "  以下不一致（< 本地 / > 容器）："
    diff /tmp/_local_manifest.txt /tmp/_remote_manifest.txt | grep -E '^[<>]' | head -30
    say "  → 线上比本地新，通常是有过 hotfix 还没固化，跑一次 ./deploy.sh 即对齐"
  fi
  exit 0
fi

# ---- 0. 部署前强制检查 ----
# pre-commit 能被 `git commit --no-verify` 绕过，这里是最后一道闸：
# 不管代码怎么进来的，重复定义 / 景区前缀越界没过就不许上生产。
if ! node scripts/check-dupes.cjs --strict >/tmp/_dupcheck.log 2>&1; then
  say "== 部署前检查未通过 =="
  tail -20 /tmp/_dupcheck.log
  say "已中止部署，线上仍是旧版本。"
  exit 1
fi
say "== 部署前检查通过（$(grep -o '0 处 error.*' /tmp/_dupcheck.log || echo ok)） =="

for d in $DIRS; do [ -d "$d" ] || { say "  ✗ 缺少目录 $d"; exit 1; }; done

# 前端不能直接打 repo 里的 public/ —— 那只是 Vite 的静态源（字体、gate.js、后台页），
# 真正的 index.html 和 assets/ 是 npm run build 生成的 dist/。以前靠 upload_ui 单独推 dist，
# 现在统一走镜像，就必须先 build，再把 dist 当作 public 打进镜像。
if [ "$NO_BUILD" = "1" ] && [ -d dist ]; then
  say ""
  say "== 跳过前端构建（--no-build），用现有 dist =="
else
  say ""
  say "== 构建前端 =="
  if ! npm run build >/tmp/_fe_build.log 2>&1; then
    tail -15 /tmp/_fe_build.log; say "前端构建失败，已中止"; exit 1
  fi
  say "  ✓ $(grep -o 'index-[A-Za-z0-9_-]*\.js' /tmp/_fe_build.log | head -1) + $(grep -o 'style-[A-Za-z0-9_-]*\.css' /tmp/_fe_build.log | head -1)"
fi
[ -f dist/index.html ] || { say "  ✗ dist/index.html 不存在，前端没构建成功"; exit 1; }

# ---- 1. 打流构建 ----
# 关键点：tar 的 stdout 直接接 ssh 的 stdin，docker build 从标准输入读上下文。
# 整个过程宿主机只收到一个 tar 流，磁盘上不落地任何 server/ public/ 目录。
say ""
say "== 构建镜像（上下文走 SSH 流，不写宿主机磁盘） =="
BUILD_ARGS="-q -t $IMG"
[ "$NO_CACHE" = "1" ] && BUILD_ARGS="--no-cache $BUILD_ARGS"
# BuildKit 不支持从 stdin 读上下文（`-` 会报 no local sources enabled），
# 所以先解到 /dev/shm（内存盘）里再 build，结束立刻删 —— 磁盘上从头到尾没有这份代码。
STAGE=/dev/shm/wx-build
tar czf - Dockerfile docker-compose.yml .dockerignore server scripts mcp dist --transform 's#^dist#public#' 2>/dev/null \
  | $SSH "$HOST" "rm -rf $STAGE && mkdir -p $STAGE && tar xzf - -C $STAGE && \
      { docker tag $IMG $PREV >/dev/null 2>&1 || true; } && \
      { docker build $BUILD_ARGS $STAGE >/tmp/wx-build.log 2>&1 && rc=0 || rc=1; }; \
      rm -rf $STAGE; echo EXIT=\$rc; tail -3 /tmp/wx-build.log" \
  2>&1 | grep -av Warning > /tmp/_build_out.txt
cat /tmp/_build_out.txt
grep -q 'EXIT=0' /tmp/_build_out.txt || {
  say "== 构建失败，容器未动（线上仍是旧版本） =="
  exit 1
}
say "  ✓ 镜像已更新；旧镜像留作 $PREV，必要时回滚"

# ---- 2. 强制重建容器 ----
say ""
say "== 重建容器 =="
$SSH "$HOST" "cd $RDIR && docker compose up -d --force-recreate weather-node >/dev/null 2>&1 && sleep 9 && docker logs --tail 2 weather-node" </dev/null 2>&1 | grep -av Warning

# ---- 3. 逐文件核对容器内 md5 ----
# 这一步替代了以前的 scp 后核对：现在文件不在宿主上，唯一可信的对照物是容器内 /app 里那份
say ""
say "== 核对容器内文件 =="
local_manifest > /tmp/_local_manifest.txt
remote_manifest > /tmp/_remote_manifest.txt
if diff -q /tmp/_local_manifest.txt /tmp/_remote_manifest.txt >/dev/null 2>&1; then
  say "  ✓ $(wc -l < /tmp/_local_manifest.txt) 个文件全部一致"
else
  say "  ✗ 有不一致（< 本地 / > 容器）："
  diff /tmp/_local_manifest.txt /tmp/_remote_manifest.txt | grep -E '^[<>]' | head -20
  say "  容器已重建但内容对不上，先查 .dockerignore 有没有漏文件"
  exit 1
fi

# ---- 4. 健康检查 ----
say ""
say "== 健康检查 =="
CODE=$($SSH "$HOST" "curl -s -m 25 'https://weather.mjjer.cn/api?location=118.17,30.13' | head -c 200" </dev/null 2>/dev/null | grep -av Warning)
case "$CODE" in
  *'"code":"200"'*) say "  ✓ 主天气接口 200" ;;
  *) say "  ✗ 主天气接口异常：${CODE:0:120}"
     say "  回滚：ssh $HOST 'docker tag $PREV $IMG && cd $RDIR && docker compose up -d --force-recreate weather-node'"
     exit 1 ;;
esac
$SSH "$HOST" "docker exec weather-node sh -c 'curl -s -o /dev/null -w \"  ✓ 容器内首页 %{http_code}\n\" http://127.0.0.1/'" </dev/null 2>&1 | grep -av Warning
ST=$($SSH "$HOST" "docker exec weather-node node -e 'const C=require(\"/app/server/core.js\");const s=C.stateRead();console.log(JSON.stringify({q:s.quota,src:s.src}))'" </dev/null 2>/dev/null | grep -av Warning)
say "  状态：$ST"

# ---- 5. 海拔契约回归（口径自洽性，不校验绝对温度）----
# 12-13 那次「点山脚档还是山顶温度」就是因为没有这一层：链路各自跑通，切档才炸。
# 这里只跑三清山一组（10 秒级），全量用 node scripts/check-elev-contract.cjs。
say ""
say "== 海拔契约 =="
if node scripts/check-elev-contract.cjs --quick 2>&1 | grep -E '^\s+[✓✗]|^\[elev-contract\]' | sed 's/^/  /'; then :; fi
say ""
say "完成。宿主机上没有写入任何代码文件。"
