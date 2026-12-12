#!/bin/bash
# 云主机 -> 香港 VPS 的免交互 scp（密码走环境变量 WX_PASS，不落盘）
# 用法：./scp.sh <本地文件> <VPS路径>，例如 ./scp.sh server/weather.js root@x.x.x.x:/opt/weather-node/server/weather.js
set -a; source "$HOME/.wx-deploy.env"; set +a; export WX_PASS
export SSH_ASKPASS="$HOME/.wx-deploy-askpass.sh" SSH_ASKPASS_REQUIRE=force DISPLAY=:0
exec setsid scp -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR \
  -o PreferredAuthentications=password -o PubkeyAuthentication=no -o NumberOfPasswordPrompts=1 \
  "$@"
