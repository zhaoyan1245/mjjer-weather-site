#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""坐标纠偏：对 clean 名单逐条向多源要坐标（维基 → Nominatim(省内 bbox) → Wikidata）。
只产候选，不写库。用法：python3 coord_fix.py /data peaks-all.json out.json [limit]
"""
import json, os, sqlite3, sys, time, urllib.parse, urllib.request, math

UA = {'User-Agent': 'weather-mjjer-scenic-fix/1.0 (contact: admin@mjjer.cn)'}


def get(url, timeout=20):
    req = urllib.request.Request(url, headers=UA)
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read().decode('utf-8', 'ignore'))


def wiki(name):
    u = 'https://zh.wikipedia.org/w/api.php?action=query&prop=coordinates&format=json&redirects=1&titles=' + urllib.parse.quote(name)
    try:
        j = get(u)
        for p in (j.get('query', {}).get('pages') or {}).values():
            c = p.get('coordinates') or []
            if c:
                return c[0]['lat'], c[0]['lon'], '维基:' + p.get('title', name)
    except Exception:
        pass
    u2 = ('https://zh.wikipedia.org/w/api.php?action=query&generator=search&gsrsearch=' +
          urllib.parse.quote(name + ' 景区') + '&gsrlimit=1&prop=coordinates&format=json')
    try:
        j = get(u2)
        for p in (j.get('query', {}).get('pages') or {}).values():
            c = p.get('coordinates') or []
            if c:
                t = p.get('title', '')
                if t[:2] != name[:2]:
                    return None
                return c[0]['lat'], c[0]['lon'], '维基搜:' + t
    except Exception:
        pass
    return None


def nominatim(name, viewbox):
    q = 'https://nominatim.openstreetmap.org/search?format=json&limit=1&q=' + urllib.parse.quote(name)
    if viewbox:
        q += '&viewbox=%s&bounded=1' % viewbox
    try:
        j = get(q)
        if j:
            return float(j[0]['lat']), float(j[0]['lon']), 'OSM:' + j[0].get('display_name', '')[:40]
    except Exception:
        pass
    return None


def dem(pts):
    q = 'https://api.opentopodata.org/v1/srtm90m?locations=' + '|'.join('%.4f,%.4f' % (a, b) for a, b in pts)
    return get(q, 25)


def km(a, b, c, d):
    return math.sqrt(((a - c) * 111) ** 2 + ((b - d) * 96) ** 2)


def main():
    dd, inp, out = sys.argv[1], sys.argv[2], sys.argv[3]
    lim = int(sys.argv[4]) if len(sys.argv) > 4 else 0
    cand = json.load(open(os.path.join(dd, inp), encoding='utf-8'))
    boxes = {}
    try:
        boxes = json.load(open(os.path.join(dd, 'prov-bbox.json'), encoding='utf-8'))
    except Exception:
        pass
    con = sqlite3.connect(os.path.join(dd, 'scenic.db'))
    prov = {n: p for n, p in con.execute('SELECT name, province FROM scenic')}
    old = {n: (lo, la) for n, lo, la in con.execute('SELECT name, lon, lat FROM scenic')}
    con.close()
    items = cand[:lim] if lim else cand
    res = []
    for i, it in enumerate(items, 1):
        name = it['name']
        p = prov.get(name, '')
        vb = boxes.get(p)
        hit = wiki(name)
        if not hit:
            time.sleep(1.2)
            hit = nominatim(name, vb)
        if not hit:
            res.append({'name': name, 'fail': 1, 'prov': p})
        else:
            lat, lon, src = hit
            ol = old.get(name, (0, 0))
            res.append({'name': name, 'lat': round(lat, 4), 'lon': round(lon, 4), 'src': src,
                        'prov': p, 'shiftKm': round(km(lat, lon, ol[1], ol[0]), 1)})
        if i % 20 == 0:
            ok = sum(1 for x in res if not x.get('fail'))
            print('[%d/%d] 命中 %d' % (i, len(items), ok), flush=True)
            json.dump(res, open(out, 'w', encoding='utf-8'), ensure_ascii=False)
        time.sleep(0.3)
    json.dump(res, open(out, 'w', encoding='utf-8'), ensure_ascii=False)
    ok = sum(1 for x in res if not x.get('fail'))
    print('DONE 命中 %d/%d' % (ok, len(items)), flush=True)


if __name__ == '__main__':
    main()