#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""坐标纠偏 v3：Photon(OSM) 取同名候选 → 省 bbox 过滤 → 每个候选周边 DEM 取最高点
→ 选高程最高的候选（山岳景区应在山上，而不是山脚镇中心）。
只产候选，不写库。用法：python3 coord_fix3.py /data peaks-all.json out.json [limit]
"""
import json, os, re, sqlite3, sys, time, urllib.parse, urllib.request, math

UA = {'User-Agent': 'weather-mjjer-scenic-fix/1.0 (admin@mjjer.cn)'}
BB = {}


def get(url, timeout=20):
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
    for k, v in BB.items():
        if norm(prov).startswith(k) or k in norm(prov):
            return v[0] <= lon <= v[1] and v[2] <= lat <= v[3]
    return True


def photon(name):
    try:
        j = get('https://photon.komoot.io/api/?limit=12&q=' + urllib.parse.quote(name))
    except Exception:
        return []
    return [f for f in (j.get('features') or [])]


def dem_batch(pts):
    if not pts:
        return []
    q = 'https://api.opentopodata.org/v1/srtm90m?locations=' + '|'.join('%.4f,%.4f' % (a, b) for a, b in pts)
    try:
        j = get(q, 30)
        return [r.get('elevation') for r in (j.get('results') or [])]
    except Exception:
        return []


def grid(lat, lon, span=0.02):
    return [(lat + (a - 1) * span, lon + (b - 1) * span) for a in range(3) for b in range(3)]


def km(a, b, c, d):
    return math.sqrt(((a - c) * 111) ** 2 + ((b - d) * 96) ** 2)


def wiki(name):
    try:
        u = ('https://zh.wikipedia.org/w/api.php?action=query&prop=coordinates&format=json&redirects=1&titles='
             + urllib.parse.quote(name))
        for p in (get(u, 15).get('query', {}).get('pages') or {}).values():
            c = p.get('coordinates') or []
            if c:
                return ({'lat': c[0]['lat'], 'lon': c[0]['lon'], 'name': p.get('title')}, '维基')
    except Exception:
        pass
    return (None, '')


def main():
    global BB
    dd, inp, out = sys.argv[1], sys.argv[2], sys.argv[3]
    lim = int(sys.argv[4]) if len(sys.argv) > 4 else 0
    BB = json.load(open(os.path.join(dd, 'prov-bbox.json'), encoding='utf-8'))
    cand = json.load(open(os.path.join(dd, inp), encoding='utf-8'))
    con = sqlite3.connect(os.path.join(dd, 'scenic.db'))
    meta = {n: (p, lo, la, el) for n, p, lo, la, el in
            con.execute('SELECT name, province, lon, lat, elev FROM scenic')}
    con.close()
    items = cand[:lim] if lim else cand
    res = []
    for i, it in enumerate(items, 1):
        name = it['name']
        p, olon, olat, oel = meta.get(name, ('', 0, 0, 0))
        key = norm(p)
        pool = []
        q1 = clean(name)
        cands = photon(q1)
        if not cands and len(q1) > 4:
            cands = photon(q1[-4:])          # 去掉地名前缀再试（福鼎太姥山 → 太姥山）
        if not cands and len(q1) > 3:
            cands = photon(q1[-3:])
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
        if not pool:
            w, tag = wiki(clean(name))
            if w and inbb(w['lat'], w['lon'], p):
                pool.append({'lat': w['lat'], 'lon': w['lon'], 'src': tag + ':' + str(w['name']), 'place': p})
        if not pool:
            res.append({'name': name, 'prov': p, 'fail': 1})
            json.dump(res, open(out, 'w', encoding='utf-8'), ensure_ascii=False)
            time.sleep(0.4)
            continue
        pool = pool[:5]
        pts = []
        for c in pool:
            pts += grid(c['lat'], c['lon'])
        els = dem_batch(pts)
        best = None
        for k, c in enumerate(pool):
            sub = els[k * 9:(k + 1) * 9]
            vals = [(e, pts[k * 9 + j]) for j, e in enumerate(sub) if e is not None]
            if not vals:
                continue
            e, pt = max(vals)
            score = e - k * 250          # 相关性权重：排名每降一档，扣 250m 等效高程
            if best is None or score > best['score']:
                best = {'name': name, 'prov': p, 'lat': round(pt[0], 4), 'lon': round(pt[1], 4),
                        'elev': int(e), 'score': int(score), 'rank': k,
                        'src': c['src'], 'place': c['place'], 'oldElev': oel,
                        'oldLat': olat, 'oldLon': olon, 'anchor': [round(c['lat'], 4), round(c['lon'], 4)],
                        'shiftKm': round(km(pt[0], pt[1], olat, olon), 1),
                        'nCand': len(pool)}
        if not best:
            res.append({'name': name, 'prov': p, 'fail': 2})
        else:
            if not inbb(best['lat'], best['lon'], p):
                best['warn'] = 'bbox外'
            res.append(best)
        if i % 20 == 0:
            ok = sum(1 for x in res if not x.get('fail'))
            print('[%d/%d] 命中 %d' % (i, len(items), ok), flush=True)
        json.dump(res, open(out, 'w', encoding='utf-8'), ensure_ascii=False)
        time.sleep(1.2)
    json.dump(res, open(out, 'w', encoding='utf-8'), ensure_ascii=False)
    print('DONE 命中 %d/%d' % (sum(1 for x in res if not x.get('fail')), len(items)), flush=True)


if __name__ == '__main__':
    main()