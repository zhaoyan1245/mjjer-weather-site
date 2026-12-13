#!/bin/sh
# 把容器里的 /data/backup（每日 03:30 由 scheduler 生成，留 7 份）往宿主机拉一份。
#
# 为什么要有这份：备份原本只落在 /data 数据卷里，
# 一条 `docker compose down -v`、或者卷被误删，数据连同备份一起没了。
# 宿主机这份是独立的第二副本，容器怎么折腾都不影响它。
#
# 只拉 backup，不拉 /data 全量：瓦片缓存 400MB 且 6 小时就过期，搬它没意义。
#
# 两条取数路径：
#   1) 容器在跑 → docker cp（走的是容器视角，最准）
#   2) 容器没在跑 / 被删了 → 直接读命名卷在宿主机上的挂载点
#      卷没挂到容器也照样能读，这样「容器挂了但想抢救备份」也能跑
set -u
SRC=/data/backup
DEST=/opt/weather-bak
VOL=/var/lib/docker/volumes/weather-data/_data/backup
KEEP=7
LOG=/var/log/wx-backup-pull.log
MAXLOG=1048576            # 1MB 轮转，这日志一年也长不到，纯属防意外刷屏

say() { echo "[$(date '+%F %T')] $*" >> "$LOG"; }

# 日志轮转：超过 1MB 就留一份 .1
if [ -f "$LOG" ] && [ "$(wc -c < "$LOG" 2>/dev/null || echo 0)" -gt "$MAXLOG" ]; then
  mv -f "$LOG" "$LOG.1" 2>/dev/null || true
fi

mkdir -p "$DEST" || { say "创建 $DEST 失败"; exit 1; }
# 上次异常退出留下的半截目录，顺手清掉（只清自己的 .incoming.*）
rm -rf "$DEST"/.incoming.* 2>/dev/null || true

TMP="$DEST/.incoming.$$"
rm -rf "$TMP"; mkdir -p "$TMP"

HOW=""
if docker inspect -f '{{.State.Running}}' weather-node 2>/dev/null | grep -q true; then
  if docker cp "weather-node:$SRC/." "$TMP/" >/dev/null 2>&1; then
    HOW="docker cp"
  fi
fi
if [ -z "$HOW" ]; then
  # 容器没起来：直接读卷目录。卷不存在时这一步会失败，保留上一份主机副本
  if [ -d "$VOL" ] && cp -a "$VOL/." "$TMP/" 2>/dev/null; then
    HOW="直接读卷 $VOL"
  else
    say "容器未运行且卷目录不可读，保留上一份主机副本"
    rm -rf "$TMP"
    exit 1
  fi
fi

n=$(find "$TMP" -type f 2>/dev/null | wc -l)
if [ "$n" -lt 1 ]; then
  say "取到 $n 个文件，判定异常，保留上一份主机副本"
  rm -rf "$TMP"
  exit 1
fi
# 空文件通常意味着容器里那次备份写坏了，宁可留旧的也不要用坏的覆盖
empty=$(find "$TMP" -type f -size 0 2>/dev/null | wc -l)

rm -rf "$DEST/backup.old"
[ -d "$DEST/backup" ] && mv "$DEST/backup" "$DEST/backup.old"
mv "$TMP" "$DEST/backup"
rm -rf "$DEST/backup.old"

# 主机侧自己再留 7 个日期快照，防止容器里那份被覆盖后主机也跟着只剩一份
STAMP=$(date +%Y%m%d)
SNAP="$DEST/snap/$STAMP"
mkdir -p "$SNAP"
cp -a "$DEST/backup/." "$SNAP/" 2>/dev/null
ls -1d "$DEST"/snap/* 2>/dev/null | sort | head -n -"$KEEP" | while read -r old; do rm -rf "$old"; done

say "同步完成（$HOW）：$n 个文件，$(du -sh "$DEST/backup" | cut -f1)，快照 $STAMP${empty:+，空文件 $empty 个}"
