#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""拉取全国县级行政边界（阿里 DataV 行政区划），预处理成紧凑格式。

为什么要做这件事：原来判断「这个点属于哪个区县」用的是「到区县中心点的直线距离」，
站在北京北宫国家森林公园（丰台区王佐镇）会算出「门头沟区」，因为门头沟中心点比
丰台中心点更近。中心点法在城市交界、狭长区县上必然出错，只能靠真实边界多边形。

产出 /tmp/bounds/raw/*.json 与 /tmp/bounds/bounds.json。
"""
import json
import os
import sys
import math
import time
import urllib.request
from concurrent.futures import ThreadPoolExecutor

BASE = 'https://geo.datav.aliyun.com/areas_v3/bound/%s_full.json'
RAW = '/tmp/bounds/raw'
os.makedirs(RAW, exist_ok=True)


def fetch(adcode):
    p = os.path.join(RAW, '%s.json' % adcode)
    if os.path.exists(p) and os.path.getsize(p) > 200:
        try:
            return adcode, json.load(open(p, encoding='utf-8'))
        except Exception:
            pass
    for attempt in range(3):
        try:
            req = urllib.request.Request(BASE % adcode, headers={'User-Agent': 'Mozilla/5.0'})
            with urllib.request.urlopen(req, timeout=25) as r:
                txt = r.read().decode('utf-8')
            json.loads(txt)  # 校验
            open(p, 'w', encoding='utf-8').write(txt)
            return adcode, json.loads(txt)
        except Exception as e:
            if attempt == 2:
                print('  ✗ %s %s' % (adcode, e), file=sys.stderr)
                return adcode, None
            time.sleep(1.5 * (attempt + 1))
    return adcode, None


def main():
    # 1) 省级清单
    _, prov = fetch('100000')
    if not prov:
        print('拿不到省级清单', file=sys.stderr)
        return 1
    provs = [f['properties'] for f in prov['features']]
    print('省级 %d 个' % len(provs))

    # 2) 省级 _full → 市级（直辖市直接是区）
    need_city = [p['adcode'] for p in provs]
    districts = []
    cities = []
    with ThreadPoolExecutor(max_workers=6) as ex:
        for adcode, j in ex.map(fetch, need_city):
            if not j:
                continue
            for f in j.get('features', []):
                pr = f.get('properties') or {}
                if pr.get('level') == 'district':
                    districts.append(f)
                elif pr.get('level') == 'city':
                    cities.append(pr)
    print('市级 %d 个，直辖市辖区 %d 个' % (len(cities), len(districts)))

    # 3) 市级 _full → 县级
    city_codes = sorted({c['adcode'] for c in cities})
    with ThreadPoolExecutor(max_workers=6) as ex:
        for adcode, j in ex.map(fetch, city_codes):
            if not j:
                continue
            for f in j.get('features', []):
                pr = f.get('properties') or {}
                if pr.get('level') == 'district':
                    districts.append(f)
    print('县级合计 %d 个' % len(districts))

    # 4) 简化：道格拉斯-普克，容差 0.0015°（约 165m），只影响归属判断，不影响显示
    def rdp(pts, eps):
        if len(pts) < 3:
            return pts
        # 找离首尾连线最远的点
        ax, ay = pts[0]
        bx, by = pts[-1]
        dx, dy = bx - ax, by - ay
        norm = math.hypot(dx, dy)
        idx, dmax = -1, -1
        for i in range(1, len(pts) - 1):
            px, py = pts[i]
            if norm == 0:
                d = math.hypot(px - ax, py - ay)
            else:
                d = abs(dy * px - dx * py + bx * ay - by * ax) / norm
            if d > dmax:
                dmax, idx = d, i
        if dmax <= eps or idx < 0:
            return [pts[0], pts[-1]]
        left = rdp(pts[:idx + 1], eps)
        right = rdp(pts[idx:], eps)
        return left[:-1] + right

    out = {}
    total_pts = 0
    for f in districts:
        pr = f.get('properties') or {}
        ac = str(pr.get('adcode') or '')
        nm = pr.get('name') or ''
        if not ac or not nm:
            continue
        g = f.get('geometry') or {}
        if not g:
            continue
        polys = g['coordinates'] if g['type'] == 'MultiPolygon' else [g['coordinates']]
        rings = []
        for poly in polys:
            for ring in poly[:1]:  # 只要外环，洞忽略（飞地/空洞对归属判断影响极小）
                pts = [(round(x, 3), round(y, 3)) for x, y in ring]
                if len(pts) > 4:
                    pts = rdp(pts, 0.0015)
                if len(pts) >= 4:
                    rings.append(pts)
                    total_pts += len(pts)
        if rings:
            out[ac] = {'name': nm, 'prov': pr.get('parent', {}).get('adcode', '') if isinstance(pr.get('parent'), dict) else '', 'rings': rings}

    print('保留 %d 个区县，边界点 %d 个' % (len(out), total_pts))
    p = '/tmp/bounds/bounds.json'
    json.dump(out, open(p, 'w', encoding='utf-8'), ensure_ascii=False, separators=(',', ':'))
    print('写入 %s  %.1f MB' % (p, os.path.getsize(p) / 1e6))
    return 0


if __name__ == '__main__':
    sys.exit(main())