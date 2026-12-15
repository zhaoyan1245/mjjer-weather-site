#!/bin/sh
# 老链接加固：把带 NaN 坐标的地址送回干净首页
# 背景：前端旧版在坐标缺项时会生成 ?loc=NaN,31.30，刷新/收藏/分享会一直带着走。
# 前端已改成读到坏值就自愈，这里再加一道网关门，让存量外链和搜索引擎里的旧链接也干净。
# 幂等：可重复执行；配置里已有 wx-nan-guard 标记就什么都不做。
# 用法：sh /opt/mjjer-tools/guard-nan.sh
set -e

CONF=/opt/1panel/www/conf.d/weather.mjjer.cn.conf
MARK="# wx-nan-guard"
BOX=1Panel-openresty-pi6Y

if [ ! -f "$CONF" ]; then
  echo "找不到 $CONF，退出"
  exit 1
fi

if grep -q "$MARK" "$CONF"; then
  echo "配置里已存在加固规则，跳过写入"
else
  cp "$CONF" "$CONF.bak-$(date +%Y%m%d%H%M%S)"
  python3 - "$CONF" <<'PY'
import sys
p = sys.argv[1]
s = open(p, encoding='utf-8').read()
rule = """    # wx-nan-guard 前端旧版坐标缺项会写出 ?loc=NaN,xx 这种坏链接，
    # 刷新/收藏/分享会一直带着走。这里统一 302 回干净首页，让前端重新定位。
    # 用 $args 而不是 $request_uri，避免把 /api?location=... 一起误伤。
    if ($args ~* "(^|&)loc=[^&]*nan") {
        return 302 https://$host/;
    }

"""
anchor = "    location / {"
i = s.find(anchor)
if i < 0:
    sys.exit("没找到 location / 锚点")
s = s[:i] + rule + s[i:]
open(p, 'w', encoding='utf-8').write(s)
print("规则已插入")
PY
fi

if docker exec "$BOX" openresty -t 2>/tmp/guard-nan-test.log; then
  docker exec "$BOX" openresty -s reload
  echo "配置校验通过，已 reload"
else
  echo "配置校验失败，输出如下："
  cat /tmp/guard-nan-test.log
  LAST=$(ls -t "$CONF".bak-* 2>/dev/null | head -1)
  if [ -n "$LAST" ]; then cp "$LAST" "$CONF"; echo "已回滚到 $LAST"; fi
  exit 2
fi