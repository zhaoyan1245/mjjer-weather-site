#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""修复重名景区被串写：按「名字 + 省份 bbox」用 Nominatim 重新定位，再取周边 3km 峰高。
只产候选。用法：python3 fix_dups.py /data out.json
"""
import json, os, re, sqlite3, sys, time, urllib.parse, urllib.request, math

UA = {'User-Agent': 'weather-mjjer-scenic-fix/1.0 (admin@mjjer.cn)'}
NAMES = ['天台山景区', '天台山', '青云山', '龙凤山', '莲花山', '凤凰山', '南山', '二郎山', '九龙山']


def get(u, timeout=25):
    req = urllib.request.Request(u, headers=UA)
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read().decode('utf-8', 'ignore'))


def clean(n):
    return re.sub(r'(风景名胜区|旅游景区|旅游区|风景区|景区|名胜区)$', '', str(n)).strip() or str(n)


def norm(p):
    for w in ('维吾尔自治区', '壮族自治区', '回族自治区', '自治区', '特别行政区', '省', '市'):
        p = str(p or '').replace(w, '')
    return p


def e25(lat, lon, span=0.03):
    pts = [(lat + (a - 2) * span, lon + (b - 2) * span) for a in range(5) for b in range(5)]
    la = ','.join('%.4f' % p[0] for p in pts)
    lo = ','.join('%.4f' % p[1] for p in pts)
    for k in range(3):
        try:
            j = get('https://api.open-meteo.com/v1/elevation?latitude=%s&longitude=%s' % (la, lo), 25)
            e = j.get('elevation') or []
            if len(e) == 25:
                return max(x for x in e if x is not None)
        except Exception:
            time.sleep(10)
    return None


def main():
    dd, out = sys.argv[1], sys.argv[2]
    BB = json.load(open(os.path.join(dd, 'prov-bbox.json'), encoding='utf-8'))
    con = sqlite3.connect(os.path.join(dd, 'scenic.db'))
    rows = [(i, n, p, float(lo), float(la), int(el or 0)) for i, n, p, lo, la, el in
            con.execute("SELECT id,name,province,lon,lat,elev FROM scenic WHERE name IN (%s)"
                        % ','.join("'%s'" % n for n in NAMES))]
    con.close()
    res = []
    for rid, name, prov, lon, lat, old in rows:
        b = None
        for k, v in BB.items():
            if norm(prov).startswith(k) or k in norm(prov):
                b = v
        q = clean(name)
        hit = None
        if b:
            vb = '%s,%s,%s,%s' % (b[0], b[3], b[1], b[2])   # left,top,right,bottom
            u = ('https://nominatim.openstreetmap.org/search?format=json&limit=3&bounded=1&viewbox=%s&q=%s'
                 % (vb, urllib.parse.quote(q)))
            try:
                for it in get(u):
                    la2, lo2 = float(it['lat']), float(it['lon'])
                    if b[0] <= lo2 <= b[1] and b[2] <= la2 <= b[3]:
                        hit = (la2, lo2, it.get('display_name', '')[:50])
                        break
            except Exception:
                pass
            time.sleep(1.2)
        if not hit:
            res.append({'id': rid, 'name': name, 'province': prov, 'fail': 1})
            continue
        el = e25(hit[0], hit[1])
        res.append({'id': rid, 'name': name, 'province': prov, 'lat': round(hit[0], 4),
                    'lon': round(hit[1], 4), 'elev': int(el) if el else old,
                    'oldLon': lon, 'oldLat': lat, 'oldElev': old, 'place': hit[2]})
        print(name, prov, '->', res[-1].get('lat'), res[-1].get('lon'), res[-1].get('elev'), flush=True)
        time.sleep(1.2)
    json.dump(res, open(out, 'w', encoding='utf-8'), ensure_ascii=False)
    print('DONE', len(res), '失败', sum(1 for x in res if x.get('fail')))


if __name__ == '__main__':
    main()