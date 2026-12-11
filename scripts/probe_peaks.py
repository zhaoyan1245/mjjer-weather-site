#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""对指定景区做密集 DEM 扫描，找出周边最高点。

为什么需要：之前的自动化只在 ±3km 内找峰，而「主峰在景区深处、入口在山脚」的景区
（千山、茅山这类）峰在 5~10km 外，采不到，于是海拔一直停在门口的几百米。
这里把窗口放大到 ±0.15°（约 16km），步长 0.02°（约 2.2km），用 15×15 网格覆盖，
再对最高点附近做一次局部加密，确认不是把隔壁山头的值捡回来。

数据源：Open-Meteo elevation（Copernicus GLO-90）。
坑：不能带 Content-Type: application/json，否则 400；请求间隔要 ≥1.8s，否则 429。
"""
import json
import sys
import time
import urllib.request

API = 'https://api.open-meteo.com/v1/elevation'
GAP = 1.9


def elev(points):
    """points: [(lat, lon), ...] 最多 100 个，超了自动分批。"""
    out = []
    for i in range(0, len(points), 100):
        chunk = points[i:i + 100]
        lat = ','.join('%.5f' % p[0] for p in chunk)
        lon = ','.join('%.5f' % p[1] for p in chunk)
        url = '%s?latitude=%s&longitude=%s' % (API, lat, lon)
        for attempt in range(4):
            try:
                req = urllib.request.Request(url, headers={'User-Agent': 'Mozilla/5.0'})
                with urllib.request.urlopen(req, timeout=30) as r:
                    j = json.loads(r.read().decode('utf-8'))
                e = j.get('elevation')
                if isinstance(e, list) and len(e) == len(chunk):
                    out.extend([x if isinstance(x, (int, float)) else None for x in e])
                    break
                raise ValueError('返回结构异常: %s' % str(j)[:100])
            except Exception as ex:
                if attempt == 3:
                    print('    ! 批次失败 %s' % ex, file=sys.stderr)
                    out.extend([None] * len(chunk))
                else:
                    time.sleep(3 * (attempt + 1))
        time.sleep(GAP)
    return out


def scan(name, lat, lon, span=0.15, step=0.02):
    pts, meta = [], []
    n = int(round(span / step))
    for i in range(-n, n + 1):
        for j in range(-n, n + 1):
            la = round(lat + i * step, 5)
            lo = round(lon + j * step, 5)
            pts.append((la, lo))
            meta.append((la, lo))
    vals = elev(pts)
    best, bestp = -1, None
    for (la, lo), v in zip(meta, vals):
        if v is not None and v > best:
            best, bestp = v, (la, lo)
    if not bestp:
        return {'name': name, 'ok': False, 'msg': '无有效高程'}
    # 局部加密：在最高点 ±0.02° 内 5×5，步长 0.01°
    pts2, meta2 = [], []
    for i in range(-2, 3):
        for j in range(-2, 3):
            la = round(bestp[0] + i * 0.01, 5)
            lo = round(bestp[1] + j * 0.01, 5)
            pts2.append((la, lo))
            meta2.append((la, lo))
    vals2 = elev(pts2)
    best2, bestp2 = best, bestp
    for (la, lo), v in zip(meta2, vals2):
        if v is not None and v > best2:
            best2, bestp2 = v, (la, lo)
    import math
    dkm = math.hypot((bestp2[0] - lat) * 111, (bestp2[1] - lon) * 111 * math.cos(math.radians(lat)))
    return {'name': name, 'ok': True, 'elev': best2, 'peak': bestp2,
            'distKm': round(dkm, 1), 'near': best}


if __name__ == '__main__':
    cases = [
        ('千山景区', 41.0600, 123.0200, 708),
        ('句容茅山景区', 31.7500, 119.2800, 372),
        ('广州白云山', 23.1800, 113.3000, 382),
        ('泉州清源山', 24.9400, 118.6000, 498),
        ('滁州琅琊山', 32.2800, 118.2800, 321),
    ]
    res = []
    for name, la, lo, truth in cases:
        r = scan(name, la, lo)
        r['truth'] = truth
        res.append(r)
        if r['ok']:
            print('%-14s DEM最高 %4dm（真值约 %3dm）峰在 %.1fkm 外' % (name, r['elev'], truth, r['distKm']))
        else:
            print('%-14s 失败 %s' % (name, r['msg']))
    json.dump(res, open('/tmp/elev_probe.json', 'w'), ensure_ascii=False)