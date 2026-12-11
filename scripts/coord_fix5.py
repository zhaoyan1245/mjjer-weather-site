#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""坐标纠偏 v5（并发版）：Photon(OSM) 同名候选 → 省 bbox 过滤 → Open-Meteo 批量高程
→ 候选打分 elev - rank*250 → 取该候选周边 ±2.2km 最高点作景区代表点。
只产候选，不写库。用法：python3 coord_fix5.py /data peaks-all.json out.json [threads]
"""
import json, os, re, sqlite3, sys, time, urllib.parse, urllib.request, math
from concurrent.futures import ThreadPoolExecutor

UA = {'User-Agent': 'weather-mjjer-scenic-fix/1.0 (admin@mjjer.cn)'}
BB = {}


def get(url, timeout=12):
    req = urllib.request.Request(url, headers=UA)
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read().decode('utf-8', 'ignore'))


def clean(name):
    n = re.sub(r'（.*?）|\(.*?\)', '', str(name))
    n = re.sub(r'(风景名胜区|旅游景区|旅游区|风景区|景区|名胜区|国家森林公园|森林公园|公园)$', '', n.strip())
    return n.strip() or str(name)


def norm(p):
    for w in ('维吾尔自治区', '壮族自治区', '回族自治区', '自治区', '特别行政区', '省', '市'):
        p = str(p or '').replace(w, '')
    return p


def inbb(lat, lon, prov):
    k = norm(prov)
    for kk, v in BB.items():
        if k.startswith(kk) or kk in k:
            return v[0] <= lon <= v[1] and v[2] <= lat <= v[3]
    return True


def photon(q):
    for k in range(3):
        try:
            f = get('https://photon.komoot.io/api/?limit=12&q=' + urllib.parse.quote(q)).get('features') or []
            if f:
                return f
        except Exception:
            pass
        time.sleep(0.8 + k)
    return []


def elevs(pts):
    if not pts:
        return []
    la = ','.join('%.4f' % p[0] for p in pts)
    lo = ','.join('%.4f' % p[1] for p in pts)
    try:
        return get('https://api.open-meteo.com/v1/elevation?latitude=%s&longitude=%s' % (la, lo), 20).get('elevation') or []
    except Exception:
        return []


def grid(lat, lon, span=0.02):
    return [(lat + (a - 1) * span, lon + (b - 1) * span) for a in range(3) for b in range(3)]


def km(a, b, c, d):
    return math.sqrt(((a - c) * 111) ** 2 + ((b - d) * 96) ** 2)


def one(args):
    name, p, olon, olat, oel = args
    q1 = clean(name)
    cands = photon(q1)
    if not cands and len(q1) > 4:
        cands = photon(q1[-4:])
    if not cands and len(q1) > 3:
        cands = photon(q1[-3:])
    key = norm(p)
    pool = []
    for f in cands:
        pr = f.get('properties') or {}
        st = norm(pr.get('state'))
        if not (key and (key in st or st in key)):
            continue
        c = f['geometry']['coordinates']
        if not inbb(c[1], c[0], p):
            continue
        pool.append({'lat': c[1], 'lon': c[0], 'src': 'OSM:' + str(pr.get('name')),
                     'place': '%s/%s' % (pr.get('state') or '', pr.get('county') or pr.get('city') or '')})
        if len(pool) >= 5:
            break
    if not pool:
        return {'name': name, 'prov': p, 'fail': 1}
    pts = []
    for c in pool:
        pts += grid(c['lat'], c['lon'])
    els = elevs(pts)
    if len(els) < len(pts):
        return {'name': name, 'prov': p, 'fail': 3}
    best = None
    for k, c in enumerate(pool):
        sub = els[k * 9:(k + 1) * 9]
        vals = [(e, pts[k * 9 + j]) for j, e in enumerate(sub) if e is not None]
        if not vals:
            continue
        e, pt = max(vals)
        score = e - k * 250
        if best is None or score > best['score']:
            best = {'name': name, 'prov': p, 'lat': round(pt[0], 4), 'lon': round(pt[1], 4),
                    'elev': int(e), 'score': int(score), 'rank': k, 'src': c['src'],
                    'place': c['place'], 'oldElev': oel, 'oldLat': olat, 'oldLon': olon,
                    'anchor': [round(c['lat'], 4), round(c['lon'], 4)], 'nCand': len(pool),
                    'shiftKm': round(km(pt[0], pt[1], olat, olon), 1)}
    return best or {'name': name, 'prov': p, 'fail': 4}


def main():
    global BB
    dd, inp, out = sys.argv[1], sys.argv[2], sys.argv[3]
    th = int(sys.argv[4]) if len(sys.argv) > 4 else 8
    BB = json.load(open(os.path.join(dd, 'prov-bbox.json'), encoding='utf-8'))
    cand = json.load(open(os.path.join(dd, inp), encoding='utf-8'))
    con = sqlite3.connect(os.path.join(dd, 'scenic.db'))
    meta = {n: (p, lo, la, el) for n, p, lo, la, el in
            con.execute('SELECT name, province, lon, lat, elev FROM scenic')}
    con.close()
    tasks = [(x['name'],) + meta.get(x['name'], ('', 0, 0, 0)) for x in cand]
    res = []
    with ThreadPoolExecutor(max_workers=th) as ex:
        for i, r in enumerate(ex.map(one, tasks), 1):
            res.append(r)
            print('  %d %s' % (i, r['name'] if not r.get('fail') else 'FAIL:' + str(r.get('fail'))), flush=True)
            if i % 10 == 0:
                print('[%d/%d] 命中 %d' % (i, len(tasks), sum(1 for x in res if not x.get('fail'))), flush=True)
                json.dump(res, open(out, 'w', encoding='utf-8'), ensure_ascii=False)
    json.dump(res, open(out, 'w', encoding='utf-8'), ensure_ascii=False)
    print('DONE 命中 %d/%d' % (sum(1 for x in res if not x.get('fail')), len(tasks)), flush=True)


if __name__ == '__main__':
    main()