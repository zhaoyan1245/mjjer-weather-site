#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""批量筛查「景区海拔显著偏低」——用 DEM 粗扫做量级判断。

方法：以景区坐标为心，±0.08°（约 9km）取 9×9 网格（步长 0.02°，约 2.2km），
取网格内最高高程。DEM 会系统性偏低 70~300m（网格根本没踩在峰顶），
所以这里不用它定值，只用它判「量级对不对」：

  dem_max - 当前 elev > 400m   → 当前值严重偏低，多半是游客中心/山脚值
  100 ~ 400m                   → 可疑，需要人工看
  < 100m                       → 量级一致，放过

结果写 /tmp/scan_result.json，支持断点续跑。
"""
import json
import os
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from probe_peaks import elev as grid_elev  # noqa: E402

OUT = '/tmp/scan_result.json'
GAP = 1.6


def main():
    rows = json.load(open('/tmp/scenic_list.json'))
    done = {}
    if os.path.exists(OUT):
        try:
            done = {str(x['id']): x for x in json.load(open(OUT))}
        except Exception:
            done = {}

    todo = [r for r in rows if str(r['id']) not in done]
    print('待扫 %d 条（已完成 %d）' % (len(todo), len(done)))

    for i, r in enumerate(todo):
        lat, lon, cur = float(r['lat']), float(r['lon']), float(r['elev'] or 0)
        pts = []
        for dy in range(-4, 5):
            for dx in range(-4, 5):
                pts.append((round(lat + dy * 0.02, 4), round(lon + dx * 0.02, 4)))
        vals = grid_elev(pts)
        good = [v for v in vals if isinstance(v, (int, float))]
        dem = max(good) if good else None
        rec = dict(r, dem=dem, diff=(round(dem - cur) if dem is not None else None),
                   ok=bool(good), n=len(good))
        done[str(r['id'])] = rec
        if (i + 1) % 5 == 0 or i == len(todo) - 1:
            json.dump(list(done.values()), open(OUT, 'w'), ensure_ascii=False)
            big = sum(1 for x in done.values() if (x.get('diff') or 0) > 400)
            print('  %d/%d  严重偏低 %d 条' % (i + 1, len(todo), big), flush=True)
        time.sleep(GAP)

    json.dump(list(done.values()), open(OUT, 'w'), ensure_ascii=False)
    print('完成，共 %d 条' % len(done))


if __name__ == '__main__':
    main()