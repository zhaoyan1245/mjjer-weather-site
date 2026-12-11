#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""坐标纠偏 v2：Photon(OSM) 为主、维基精确标题为辅，按省份校验，SRTM 高程复核。
只产候选，不写库。用法：python3 coord_fix2.py /data peaks-all.json out.json [limit]
"""
import json, os, re, sqlite3, sys, time, urllib.parse, urllib.request, math

UA = {'User-Agent': 'weather-mjjer-scenic-fix/1.0 (admin@mjjer.cn)'}


def get(url, timeout=18):
    req = urllib.request.Request(url, headers=UA)
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read().decode('utf-8', 'ignore'))


def clean(name):
    n = re.sub(r'（.*?）|\(.*?\)', '', str(name))
    n = re.sub(r'(风景名胜区|旅游景区|旅游区|风景区|景区|名胜区|国家森林公园|森林公园|公园)$', '', n.strip())
    return n.strip() or str(name)


def norm(p):
    return str(p or '').replace('省', '').replace('市', '').replace('自治区', '').replace('壮族', '').replace('回族', '').replace('维吾尔', '').replace('特别行政区', '')


def photon(name, prov):
    u = 'https://photon.komoot.io/api/?limit=10&q=' + urllib.parse.quote(name)
    try:
        j = get(u)
    except Exception:
        return None
    p = norm(prov)
    best = None
    for f in j.get('features') or []:
        pr = f.get('properties') or {}
        st = norm(pr.get('state'))
        hit = bool(p) and (p in st or st in p)
        c = f['geometry']['coordinates']
        cand = {'lat': round(c[1], 4), 'lon': round(c[0], 4), 'src': 'OSM:' + str(pr.get('name')),
                'inProv': hit, 'place': '%s/%s' % (pr.get('state'), pr.get('county') or pr.get('city') or '')}
        if hit:
            return cand
        if best is None:
            best = cand
    return best if best and False else None


def wiki(name):
    u = ('https://zh.wikipedia.org/w/api.php?action=query&prop=coordinates&format=json&redirects=1&titles='
         + urllib.parse.quote(name))
    try:
        for p in (get(u).get('query', {}).get('pages') or {}).values():
            c = p.get('coordinates') or []
            if c:
                return {'lat': round(c[0]['lat'], 4), 'lon': round(c[0]['lon'], 4), 'src': '维基:' + str(p.get('title'))}
    except Exception:
        pass
    return None


def dem1(lat, lon):
    try:
        j = get('https://api.opentopodata.org/v1/srtm90m?locations=%.4f,%.4f' % (lat, lon), 20)
        r = (j.get('results') or [{}])[0]
        return r.get('elevation')
    except Exception:
        return None


def km(a, b, c, d):
    return math.sqrt(((a - c) * 111) ** 2 + ((b - d) * 96) ** 2)


def main():
    dd, inp, out = sys.argv[1], sys.argv[2], sys.argv[3]
    lim = int(sys.argv[4]) if len(sys.argv) > 4 else 0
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
        hit = photon(clean(name), p) or wiki(clean(name)) or wiki(name)
        if not hit:
            res.append({'name': name, 'prov': p, 'fail': 1})
        else:
            elev = dem1(hit['lat'], hit['lon'])
            res.append({'name': name, 'prov': p, 'lat': hit['lat'], 'lon': hit['lon'],
                        'elev': int(elev) if elev is not None else None, 'src': hit['src'],
                        'shiftKm': round(km(hit['lat'], hit['lon'], olat, olon), 1), 'oldElev': oel})
        if i % 25 == 0:
            ok = sum(1 for x in res if not x.get('fail'))
            print('[%d/%d] 命中 %d' % (i, len(items), ok), flush=True)
            json.dump(res, open(out, 'w', encoding='utf-8'), ensure_ascii=False)
        time.sleep(0.55)
    json.dump(res, open(out, 'w', encoding='utf-8'), ensure_ascii=False)
    ok = sum(1 for x in res if not x.get('fail'))
    print('DONE 命中 %d/%d' % (ok, len(items)), flush=True)


if __name__ == '__main__':
    main()