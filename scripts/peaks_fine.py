#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""景区海拔重估（精细版）：以现有坐标为锚，取 ±0.03°（约 6.6km）网格最高点作为景区代表海拔。
坐标不动，只改海拔。高程源用 Open-Meteo（批量、免费），比 SRTM 慢接口快得多。
用法：python3 peaks_fine.py /data out.json [span]
"""
import json, os, sqlite3, sys, time, urllib.request, math

UA = {'User-Agent': 'weather-mjjer-scenic-fix/1.0'}


def elevs(pts, tries=4):
    loc = '|'.join('%.4f,%.4f' % (p[0], p[1]) for p in pts)
    u = 'https://api.opentopodata.org/v1/srtm90m?locations=' + loc
    for k in range(tries):
        try:
            req = urllib.request.Request(u, headers=UA)
            with urllib.request.urlopen(req, timeout=40) as r:
                js = json.loads(r.read().decode())
            return [x.get('elevation') for x in (js.get('results') or [])]
        except Exception:
            time.sleep(2 + k * 3)
    raise RuntimeError('dem err')


def main():
    dd, out = sys.argv[1], sys.argv[2]
    span = float(sys.argv[3]) if len(sys.argv) > 3 else 0.03
    con = sqlite3.connect(os.path.join(dd, 'scenic.db'))
    rows = [(n, p, float(lo), float(la), int(el or 0))
            for n, p, lo, la, el in con.execute('SELECT name, province, lon, lat, elev FROM scenic')]
    con.close()
    audit = json.load(open(os.path.join(dd, 'scenic-audit.json'), encoding='utf-8'))
    want = {x['name'] for x in audit['elevSuspect']}
    todo = [r for r in rows if r[0] in want]
    # 每批 4 条 × 25 点 = 100 点（Open-Meteo 单次上限）
    res = []
    CH = 4
    for s in range(0, len(todo), CH):
        chunk = todo[s:s + CH]
        pts = []
        for _, _, lon, lat, _ in chunk:
            for a in range(5):
                for b in range(5):
                    pts.append((lat + (a - 2) * span, lon + (b - 2) * span))
        try:
            els = elevs(pts)
        except Exception as e:
            print('ERR', s, e, flush=True)
            continue
        for k, (name, prov, lon, lat, old) in enumerate(chunk):
            sub = els[k * 25:(k + 1) * 25]
            vals = [(e, pts[k * 25 + j]) for j, e in enumerate(sub) if e is not None]
            if not vals:
                continue
            e, pt = max(vals)
            d = math.sqrt(((pt[0] - lat) * 111) ** 2 + ((pt[1] - lon) * 96) ** 2)
            base = sub[12] if len(sub) > 12 and sub[12] is not None else None
            res.append({'name': name, 'prov': prov, 'lon': lon, 'lat': lat, 'oldElev': old,
                        'baseElev': base, 'peak': int(e), 'gain': int(e) - old,
                        'peakLat': round(pt[0], 4), 'peakLon': round(pt[1], 4),
                        'moveKm': round(d, 1)})
        time.sleep(1.3)
        if s % 40 == 0:
            print('[%d/%d]' % (s, len(todo)), flush=True)
    json.dump(res, open(out, 'w', encoding='utf-8'), ensure_ascii=False)
    print('DONE', len(res), flush=True)


if __name__ == '__main__':
    main()