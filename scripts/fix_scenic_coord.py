#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""景区坐标体检 + 修补（一次性运维脚本，不参与线上运行）

做两件事：
1. 找出 A 级景区库里坐标越界（不在自己省份框内）的记录；
2. 用和风 POI 精确名匹配拿正确坐标，写进 scenic-patch.json（运行时覆盖，不会被
   半小时一次的 scenic-import 冲掉），海拔按新坐标向 Open-Meteo 重算。

修不回来的列出来，人工处理。跑法：python3 fix_scenic_coord.py
"""

import gzip
import json
import os
import sqlite3
import sys
import time
import urllib.parse
import urllib.request

DB = '/opt/weather-node/data/scenic.db'
PATCH = '/opt/weather-node/data/scenic-patch.json'
ENV = '/opt/weather-node/.env'

BB = {
    "北京": (115.42, 117.51, 39.44, 41.06), "天津": (116.70, 118.06, 38.55, 40.25),
    "上海": (120.85, 122.12, 30.68, 31.88), "重庆": (105.29, 110.19, 28.16, 32.20),
    "河北": (113.45, 119.85, 36.05, 42.62), "山西": (110.23, 114.55, 34.58, 40.74),
    "内蒙": (97.17, 126.07, 37.40, 53.33), "辽宁": (118.84, 125.78, 38.72, 43.49),
    "吉林": (121.64, 131.31, 40.90, 46.30), "黑龙江": (121.18, 135.09, 43.42, 53.56),
    "江苏": (116.36, 121.96, 30.76, 35.13), "浙江": (118.02, 123.13, 27.03, 31.18),
    "安徽": (114.88, 119.65, 29.40, 34.65), "福建": (115.85, 120.45, 23.53, 28.32),
    "江西": (113.57, 118.48, 24.49, 30.08), "山东": (114.81, 122.71, 34.38, 38.40),
    "河南": (110.35, 116.65, 31.38, 36.37), "湖北": (108.37, 116.13, 29.03, 33.27),
    "湖南": (108.79, 114.26, 24.64, 30.13), "广东": (109.66, 117.31, 20.22, 25.52),
    "广西": (104.45, 112.06, 20.90, 26.39), "海南": (108.62, 111.05, 18.15, 20.15),
    "四川": (97.35, 108.55, 26.05, 34.31), "贵州": (103.60, 109.55, 24.60, 29.18),
    "云南": (97.53, 106.20, 21.14, 29.25), "西藏": (78.39, 99.11, 26.85, 36.53),
    "陕西": (105.49, 111.25, 31.71, 39.59), "甘肃": (92.34, 108.71, 32.60, 42.80),
    "青海": (89.35, 103.07, 31.60, 39.21), "宁夏": (104.28, 107.66, 35.24, 39.39),
    "新疆": (73.40, 96.39, 34.33, 49.18), "台湾": (119.30, 122.10, 21.85, 25.35),
    "香港": (113.80, 114.45, 22.13, 22.58), "澳门": (113.50, 113.65, 22.10, 22.22),
}


def key_of(prov):
    p = str(prov or '').strip()
    if not p:
        return ''
    for k in BB:
        if p.startswith(k) or k in p:
            return k
    return ''


def ok(prov, lon, lat):
    k = key_of(prov)
    if lon in (None, 0) or lat in (None, 0):
        return False
    if not k:
        return True
    b = BB[k]
    return b[0] <= lon <= b[1] and b[2] <= lat <= b[3]


def get(url, timeout=10):
    b = urllib.request.urlopen(url, timeout=timeout).read()
    if b[:2] == b'\x1f\x8b':
        b = gzip.decompress(b)
    return json.loads(b.decode())


def main():
    key = None
    for line in open(ENV, 'rb').read().decode('utf-8', 'ignore').splitlines():
        if line.startswith('QW_KEY'):
            key = line.split('=', 1)[1].strip().strip('"')
    if not key:
        print('没有 QW_KEY，退出')
        return 1

    conn = sqlite3.connect(DB)
    rows = conn.execute('SELECT name,province,lon,lat,elev FROM scenic').fetchall()
    bad = [r for r in rows if not ok(r[1], r[2], r[3])]
    print('总 %d 条，坐标越界 %d 条' % (len(rows), len(bad)))

    want = {}
    # 本轮已经确认过的坐标先带上（和风查不到的靠这条，来源写清楚）
    if os.path.exists(PATCH):
        want = json.load(open(PATCH, encoding='utf-8'))

    fixed, failed = [], []
    for i, (name, prov, lon, lat, elev) in enumerate(bad, 1):
        if name in want:
            continue
        q = urllib.parse.quote(name)
        u = ('https://geoapi.qweather.com/v2/poi/lookup?location=%s&type=scenic&number=20&key=%s'
             % (q, key))
        try:
            d = get(u, 9)
        except Exception as e:
            failed.append((name, prov, 'req: %s' % e))
            time.sleep(1.2)
            continue
        hit = None
        for p in d.get('poi', []) or []:
            pn = p.get('name', '')
            if pn != name and name not in pn and pn not in name:
                continue
            if key_of(p.get('adm1')) != key_of(prov):
                continue
            hit = p
            break
        if not hit:
            failed.append((name, prov, 'no-match'))
            time.sleep(1.2)
            continue
        nt = {'lon': round(float(hit['lon']), 5), 'lat': round(float(hit['lat']), 5),
              'note': '和风 POI 精确名匹配 %s，原坐标 %.4f,%.4f 越界(%s)'
                      % (time.strftime('%Y-%m-%d'), lon, lat, prov)}
        # 海拔按新坐标重算：原来的 elev 是用错坐标问 DEM 得来的，不能留
        try:
            el = get('https://api.open-meteo.com/v1/elevation?latitude=%s&longitude=%s'
                     % (nt['lat'], nt['lon']), 8)
            if el.get('elevation') and el['elevation'][0] is not None:
                nt['elev'] = int(round(el['elevation'][0]))
        except Exception:
            pass
        want[name] = nt
        fixed.append((name, prov, nt))
        print('  [修] %-28s %-6s %.4f,%.4f -> %s,%s elev=%s'
              % (name, prov, lon, lat, nt['lon'], nt['lat'], nt.get('elev')))
        time.sleep(1.2)

    json.dump(want, open(PATCH, 'w', encoding='utf-8'), ensure_ascii=False, indent=1)
    print('\n写入 %s：共 %d 条（本轮新增 %d）' % (PATCH, len(want), len(fixed)))
    print('未能自动修复 %d 条：' % len(failed))
    for n, p, r in failed:
        print('  -', n, p, r)
    return 0


if __name__ == '__main__':
    sys.exit(main())