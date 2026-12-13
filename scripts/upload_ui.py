#!/usr/bin/env python3
"""前端上线入口（已并入镜像化部署链路）。

历史：这个脚本原来是「scp dist/ 到宿主机 /opt/weather-node/public」的专用同步器，
自己维护 md5 双向核对、旧 assets 清理。现在宿主机不再存任何代码目录，
前端必须烘进镜像，所以本脚本退化成 deploy.sh 的薄封装：

  python3 scripts/upload_ui.py            # = ./deploy.sh（构建前端 + 打流构建镜像 + 重建容器 + 核对）
  python3 scripts/upload_ui.py --dry-run  # = ./deploy.sh --check（只比差异，不动线上）
  python3 scripts/upload_ui.py --build    # 兼容旧参数，行为同默认

旧资源清理（--prune-only）已无意义：镜像里只有本次构建产物，
重建即天然清零，不会再堆 104 个死 chunk。
"""

import argparse
import os
import subprocess
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--build", action="store_true", help="兼容旧参数（默认就会构建）")
    ap.add_argument("--dry-run", action="store_true", help="只比对容器与本地差异")
    ap.add_argument("--prune-only", action="store_true", help="已废弃")
    a = ap.parse_args()

    if a.prune_only:
        print("--prune-only 已废弃：前端烘进镜像后每次重建都是干净产物，没有旧 chunk 需要清。")
        return 0

    cmd = ["./deploy.sh"] + (["--check"] if a.dry_run else [])
    print(f"→ {' '.join(cmd)}")
    return subprocess.call(cmd, cwd=ROOT)


if __name__ == "__main__":
    sys.exit(main())
