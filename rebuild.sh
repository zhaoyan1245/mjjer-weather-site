#!/bin/sh
# 重建天气站运行时镜像（改了 Dockerfile / 要更新 Node 或 Python / 要更新 MCP 依赖时才需要）
# 日常改 server/public 不用跑这个，deploy.sh 只重启容器
set -e
cd /opt/weather-node
echo "[1/4] 构建镜像 weather-node:22py"
# compose 里 weather-node 只引用镜像、不带 build 段（避免 up 时用错版本），所以这里直接 docker build
docker build -t weather-node:22py .
echo "[2/4] 重建容器"
docker compose up -d --force-recreate weather-node
echo "[3/4] 自检运行时"
sleep 4
docker exec weather-node python3 --version
docker exec weather-node node --version
docker exec weather-node /opt/mcp-venv/bin/python -c "import weatherwork_consumer_mcp as m; print('MCP 包', m.__name__, 'OK')"
echo "[4/4] 站点自检"
curl -s -o /dev/null -w "站点 %{http_code}\n" http://127.0.0.1:18081/
