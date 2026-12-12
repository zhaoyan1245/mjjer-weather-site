#!/bin/bash
# 把本地 js 推到 weather-node 容器里执行：./vps-runjs.sh <本地.js>
set -e
SRC="$1"
cd "$(dirname "$0")"
B64=$(base64 -w0 <"$SRC")
./vps.sh "echo $B64 | base64 -d > /tmp/_r.js && docker cp /tmp/_r.js weather-node:/tmp/_r.js && docker exec weather-node node /tmp/_r.js"