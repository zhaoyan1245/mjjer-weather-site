#!/bin/bash
# 热修：把改动直接塞进正在跑的容器，几秒生效，不重建镜像。
#
# 什么时候用：改一行 CSS、调个阈值、线上急着验证——不值得跑一次 build。
# 什么时候别用：正式发版。容器可写层里的改动**只在本次容器生命周期内有效**，
#   下一次 deploy.sh 重建容器，就会回到镜像里那份代码。
#
# 宿主机上已经没有任何代码目录了，所以本脚本把文件直接以 tar 流送进容器：
#   本地文件 → SSH tar 流 → `docker cp -` 落在 /app 下同名路径 → md5 核对 → 重启
#
# 用法：
#   ./hotfix.sh server/radar.js public/index.html   # 注意 public/* 对应 dist/ 里的产物路径
#   ./hotfix.sh --diff                              # 比对容器 /app 与本地仓库
#   ./hotfix.sh --reload                            # 只重启容器
#   ./hotfix.sh --fixup                             # 把容器里的热修痕迹固化说明（提示跑 deploy.sh）

set -u
DEPLOY_ENV="${WX_DEPLOY_ENV:-$HOME/.wx-deploy.env}"
[ -f "$DEPLOY_ENV" ] && . "$DEPLOY_ENV"
HOST="${WX_HOST:?缺少 WX_HOST：请在 $DEPLOY_ENV 里写}"

ASKPASS="$HOME/.wx-deploy-askpass.sh"
printf '#!/bin/sh\nprintf "%%s\\n" "$WX_PASS"\n' > "$ASKPASS"; chmod 700 "$ASKPASS"
: "${WX_PASS:?缺少 WX_PASS：请在 $DEPLOY_ENV 里写}"
export WX_PASS SSH_ASKPASS="$ASKPASS" SSH_ASKPASS_REQUIRE=force DISPLAY=:0
SSH="setsid ssh -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR -o Compression=no"

say() { printf '%s\n' "$*"; }
health() {
  $SSH "$HOST" "curl -s -o /dev/null -w '  站点 %{http_code}\n' https://weather.mjjer.cn/ && \
    docker exec weather-node sh -c 'curl -s -o /dev/null -w \"  容器内 %{http_code}\n\" http://127.0.0.1/'" </dev/null 2>&1 | grep -av Warning
}

case "${1:-}" in
  --diff)
    say "== 容器内 /app 与本地仓库的差异（无输出＝一致） =="
    ./deploy.sh --check | sed -n '2,20p'
    exit 0 ;;
  --reload)
    say "== 重启容器 =="
    $SSH "$HOST" "docker restart weather-node >/dev/null && sleep 8" </dev/null 2>&1 | grep -av Warning
    health
    exit 0 ;;
  --fixup)
    say "热修痕迹要固化，跑一次 ./deploy.sh（会按本地仓库重建镜像）。"
    exit 0 ;;
esac

FILES="$*"
[ -z "$FILES" ] && { say "用法：./hotfix.sh <相对路径> [...] | --diff | --reload"; exit 2; }
for f in $FILES; do [ -f "$f" ] || { say "  ✗ 本地没有这个文件：$f"; exit 2; }; done

# 一次 tar 流把所有文件送进去（保持相对路径），docker cp 从 stdin 读 tar 解到 /app/
say "== 写入容器 /app（tar 流，宿主机不落地） =="
OUT=$(tar czf - $FILES 2>/dev/null | $SSH "$HOST" "docker cp - weather-node:/app/ >/dev/null 2>&1 && echo CP_OK" 2>&1 | grep -av Warning | tr -d '\r' | tail -1)
[ "$OUT" = "CP_OK" ] || { say "  ✗ 写入失败：$OUT"; exit 1; }

BAD=0
for f in $FILES; do
  LOCAL=$(md5sum "$f" | cut -d' ' -f1)
  CID=$(echo "$f" | sed 's#^public/#public/#' )   # 容器内路径与仓库布局一致，public/* 已在镜像里
  GOT=$($SSH "$HOST" "docker exec weather-node md5sum /app/$CID 2>/dev/null | cut -d' ' -f1" </dev/null 2>/dev/null | tr -d '\r' | grep -aoE '^[0-9a-f]{32}' | head -1)
  if [ "$LOCAL" = "$GOT" ]; then say "  ✓ $f"; else say "  ✗ $f（本地 $LOCAL / 容器 ${GOT:-读取失败}）"; BAD=1; fi
done
[ "$BAD" = "1" ] && { say "有文件校验不一致，未重启（容器里可能半新半旧，重跑一次）"; exit 1; }

say "== 重启容器 =="
$SSH "$HOST" "docker restart weather-node >/dev/null && sleep 8" </dev/null 2>&1 | grep -av Warning
health
say ""
say "已生效。注意：改动只在本次容器内有效，要固化请跑 ./deploy.sh。"
