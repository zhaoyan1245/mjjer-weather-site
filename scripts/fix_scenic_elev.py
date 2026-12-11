#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""景区代表海拔体检（一次性运维脚本，不参与线上运行）

问题：库里的 elev 是拿「景区 POI 单点」去问 DEM 得到的。POI 常常落在山脚停车场、
村镇、河谷，于是三清山 101m、天柱山 28m —— 按这个数算海拔订正，山顶温度会高出 8~10℃。

做法：名字带「山/峰/顶/岳/岭/嶂」且 elev < 300 的条目，在中心点周围 5×5 采 DEM，
若最高点比中心点高出 300m 以上（说明确实是山体），就用最高点当代表海拔；
高差不够的（海边小山包、城郊土丘）保持原值。

跑法：python3 fix_scenic_elev.py [--dry]
"""

import json
import sqlite3
import sys
import time
import urllib.request

DB = '/opt/weather-node/data/scenic.db'
KEY = ('山', '峰', '顶', '岳', '岭', '嶂', '尖', '寨')
# 名字带山体字样、但实际是平地上的景点，海拔就该是几十米，别被旁边的山拉高
EXC = ('古镇', '园林', '寺', '庙', '街', '村', '园', '佛', '祠', '陵', '墓', '宫', '塔',
       '湖', '洞', '泉', '瀑布', '渡', '港', '桥', '门', '站')
STEP = 0.02
N = 5
DRY = '--dry' in sys.argv
SKIP = int(sys.argv[sys.argv.index('--skip') + 1]) if '--skip' in sys.argv else 0
MAX = int(sys.argv[sys.argv.index('--max') + 1]) if '--max' in sys.argv else 10 ** 9


def get(url, timeout=12):
    return json.load(urllib.request.urlopen(url, timeout=timeout))


def grid(lat, lon):
    pts = []
    half = (N - 1) / 2
    for i in range(N):
        for j in range(N):
            pts.append((round(lat + (i - half) * STEP, 4), round(lon + (j - half) * STEP, 4)))
    return pts


def dem(pts):
    la = ','.join(str(p[0]) for p in pts)
    lo = ','.join(str(p[1]) for p in pts)
    d = get('https://api.open-meteo.com/v1/elevation?latitude=%s&longitude=%s' % (la, lo))
    return d.get('elevation') or []


def main():
    c = sqlite3.connect(DB, timeout=20)
    c.execute('PRAGMA busy_timeout=8000')
    rows = [r for r in c.execute('SELECT id,name,province,lon,lat,elev,level FROM scenic')
            if r[4] is not None and r[3] is not None]
    cand = [r for r in rows
            if any(k in r[1] for k in KEY) and (r[5] or 0) < 300
            and not any(x in r[1] for x in EXC)]
    print('候选 %d 条（名字带山体字样且 elev<300）' % len(cand))
    changed = []
    cand = cand[SKIP:SKIP + MAX]
    print('本轮处理 %d 条' % len(cand))
    for i, (rid, name, prov, lon, lat, elev, level) in enumerate(cand, 1):
        try:
            hs = dem(grid(float(lat), float(lon)))
        except Exception as e:
            print('  [跳] %s %s' % (name, e))
            time.sleep(1)
            continue
        hs = [h for h in hs if h is not None]
        if not hs:
            continue
        lo, hi = min(hs), max(hs)
        base = elev or 0
        if hi - base >= 300 and hi - lo >= 250:
            changed.append((name, prov, base, hi))
            print('  [改] %-24s %-6s %4d -> %4d  (谷 %d / 峰 %d)' % (name, prov, base, round(hi), round(lo), round(hi)))
            if not DRY:
                c.execute('UPDATE scenic SET elev=? WHERE id=?', (int(round(hi)), rid))
        time.sleep(0.8)
    if not DRY:
        c.commit()
    print('\n共修 %d 条%s' % (len(changed), '（dry-run 未写库）' if DRY else ''))
    return 0


if __name__ == '__main__':
    sys.exit(main())