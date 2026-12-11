#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""批量找峰：对 /data/scenic-audit.json 的 elevSuspect 全量跑 SRTM 7×7 取峰。
只产候选，不写库。risk: low≤4km / mid≤8km / high>8km。

用法（VPS）：python3 peaks_all.py /opt/weather-node/data /tmp/peaks-all.json
"""
import json, sqlite3, sys, time, urllib.request, math, os

SPAN, N = 0.12, 7
DEM = 'https://api.opentopodata.org/v1/srtm90m'
MT = ['山', '峰', '顶', '岳', '岭', '嶂', '尖']
FLAT = ['古镇', '园林', '寺', '庙', '街', '村', '园', '佛', '祠', '陵', '墓', '宫', '塔',
        '湖', '洞', '泉', '瀑布', '渡', '港', '桥', '门', '站', '城', '居', '窟', '故里']


def mountainish(n):
    n = str(n or '')
    return any(k in n for k in MT) and not any(x in n for x in FLAT)


def dem(pts):
    q = '|'.join('%.4f,%.4f' % (a, b) for a, b in pts)
    url = DEM + '?locations=' + q
    req = urllib.request.Request(url, headers={'User-Agent': 'weather-mjjer-scenic-fix/1.0'})
    with urllib.request.urlopen(req, timeout=25) as r:
        return json.loads(r.read().decode())


def main():
    data_dir, out_path = sys.argv[1], sys.argv[2]
    audit = json.load(open(os.path.join(data_dir, 'scenic-audit.json'), encoding='utf-8'))
    rows = {n: (lo, la, el) for n, lo, la, el in _db(data_dir)}
    done = {x['name'] for x in (audit.get('applied') or [])}
    todo = [x for x in audit['elevSuspect'] if x['name'] not in done]
    out = []
    for i, it in enumerate(todo, 1):
        name = it['name']
        if not mountainish(name):
            continue
        r = rows.get(name)
        if not r:
            continue
        lon, lat, old = r
        pts = [(lat + (a / (N - 1) - .5) * 2 * SPAN, lon + (b / (N - 1) - .5) * 2 * SPAN)
               for a in range(N) for b in range(N)]
        try:
            j = dem(pts)
            best = None
            for x in j.get('results') or []:
                el = x.get('elevation')
                if el is None:
                    continue
                if best is None or el > best[0]:
                    best = (el, x['location']['lat'], x['location']['lng'])
        except Exception as e:
            out.append({'name': name, 'err': str(e)[:80]})
            time.sleep(1.4)
            continue
        if not best:
            out.append({'name': name, 'err': 'DEM 无数据'})
            continue
        el, blat, blon = best
        dkm = round(math.sqrt(((blat - lat) * 111) ** 2 + ((blon - lon) * 96) ** 2), 1)
        out.append({'name': name, 'level': it['level'], 'prov': it['province'],
                    'old': {'lon': lon, 'lat': lat, 'elev': old},
                    'next': {'lon': round(blon, 4), 'lat': round(blat, 4), 'elev': round(el)},
                    'gain': round(el) - (old or 0), 'moveKm': dkm,
                    'risk': 'high' if dkm > 8 else ('mid' if dkm > 4 else 'low')})
        if i % 20 == 0:
            print('[%d/%d] %s %.0fm move%.1f' % (i, len(todo), name, el, dkm), flush=True)
        json.dump(out, open(out_path, 'w', encoding='utf-8'), ensure_ascii=False)
        time.sleep(1.3)
    json.dump(out, open(out_path, 'w', encoding='utf-8'), ensure_ascii=False)
    print('DONE', len(out), flush=True)


def _db(data_dir):
    con = sqlite3.connect(os.path.join(data_dir, 'scenic.db'))
    cur = con.execute('SELECT name, lon, lat, elev FROM scenic')
    rows = [(n, float(lo), float(la), int(el or 0)) for n, lo, la, el in cur.fetchall()]
    con.close()
    return rows


if __name__ == '__main__':
    main()