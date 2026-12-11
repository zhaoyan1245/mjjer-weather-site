#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""5A 山水景区「代表海拔 + 点位」找峰（一次性运维脚本，不参与线上运行）

问题：库里的 elev 来自「景区 POI 单点问 DEM」。POI 常落在山脚停车场/邻镇，
于是天柱山 28m、三清山 101m、太姥山 2m —— 按这个数做海拔订正，山上温度会高 8~10℃。

做法：以库坐标为中心开 7×7 网格（±0.12°，约 12km），批量问 SRTM 90m，
取最高点当「代表峰顶」，坐标与海拔一起换。只处理名字带山体字样、elev<600 的 5A。
默认只打印不写库，确认后加 --apply。

数据源 api.opentopodata.org（SRTM 90m），限速 1 次/秒。
跑法：python3 fix_scenic_peak.py [--apply]
"""

import json
import sqlite3
import sys
import time
import urllib.request

DB = '/opt/weather-node/data/scenic.db'
K = ('山', '峰', '顶', '岳', '岭', '嶂', '尖')
EXC = ('古镇', '园林', '寺', '庙', '街', '村', '园', '佛', '祠', '陵', '墓', '宫', '塔',
       '湖', '洞', '泉', '瀑布', '渡', '港', '桥', '门', '站', '城', '居', '窟', '故里')
SPAN = 0.12  # 半跨度：实际框为 ±0.12°（约 ±13km）
N = 7
APPLY = '--apply' in sys.argv


def fetch(pts):
    loc = '|'.join('%.4f,%.4f' % (p[0], p[1]) for p in pts)
    u = 'https://api.opentopodata.org/v1/srtm90m?locations=' + loc
    req = urllib.request.Request(u, headers={'User-Agent': 'weather-mjjer-scenic-fix/1.0'})
    d = json.load(urllib.request.urlopen(req, timeout=25))
    return d.get('results') or []


def main():
    c = sqlite3.connect(DB, timeout=20)
    c.execute('PRAGMA busy_timeout=8000')
    rows = [r for r in c.execute("SELECT id,name,province,lon,lat,elev,level FROM scenic WHERE level='5A'")
            if any(k in r[1] for k in K) and not any(x in r[1] for x in EXC) and (r[5] or 0) < 600]
    print('待查 %d 条' % len(rows))
    out = []
    for rid, name, prov, lon, lat, elev, level in rows:
        lat, lon = float(lat), float(lon)
        pts = [(lat + (i / (N - 1) - 0.5) * 2 * SPAN, lon + (j / (N - 1) - 0.5) * 2 * SPAN)
               for i in range(N) for j in range(N)]
        try:
            res = fetch(pts)
        except Exception as e:
            print('  [跳] %-22s %s' % (name, e))
            time.sleep(3)
            continue
        best = None
        for r in res:
            el = r.get('elevation')
            if el is None:
                continue
            if not best or el > best[2]:
                best = (r['location']['lat'], r['location']['lng'], el)
        if not best:
            continue
        newEl = best[2]
        dKm = (((best[0] - lat) * 111) ** 2 + ((best[1] - lon) * 96) ** 2) ** 0.5
        if newEl - (elev or 0) >= 300:
            print('  [%s] %-22s %-6s elev %4d -> %4d  (+%d)  点位移 %.1fkm'
                  % ('改' if APPLY else '候选', name, prov, elev or 0, round(newEl), round(newEl - (elev or 0)), dKm))
            out.append((rid, name, best[0], best[1], round(newEl)))
            if APPLY:
                c.execute('UPDATE scenic SET lat=?,lon=?,elev=? WHERE id=?', (best[0], best[1], round(newEl), rid))
        time.sleep(1.1)
    if APPLY:
        c.commit()
    print('\n合计 %d 条%s' % (len(out), '（已写库）' if APPLY else '（未写库，加 --apply 生效）'))
    json.dump([{'name': n, 'lat': a, 'lon': b, 'elev': e} for _, n, a, b, e in out],
              open('/tmp/peak-candidates.json', 'w', encoding='utf-8'), ensure_ascii=False, indent=1)
    return 0


if __name__ == '__main__':
    sys.exit(main())