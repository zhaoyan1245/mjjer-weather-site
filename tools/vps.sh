#!/bin/bash
# 云主机 -> 香港 VPS 的免交互 ssh（密码走环境变量 WX_PASS，不落盘）
set -a; source "$HOME/.wx-deploy.env"; set +a; export WX_PASS
export SSH_ASKPASS="$HOME/.wx-deploy-askpass.sh" SSH_ASKPASS_REQUIRE=force DISPLAY=:0
exec setsid ssh -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR \
  -o PreferredAuthentications=password -o PubkeyAuthentication=no -o NumberOfPasswordPrompts=1 \
  "$WX_HOST" "$@"