#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""景区山顶海拔重估：以现有坐标为锚，±span（默认 0.10°≈11km）9×9 网格密集采样，
取最高点作为「山顶气温」的代表海拔。坐标不动，只改海拔。
高程源：opentopodata SRTM（POST 批量，1000 次/天）。
用法：python3 peaks_fine2.py /data out.json [span]
"""
import json, os, sqlite3, sys, time, urllib.request, math

UA = {'User-Agent': 'weather-mjjer-scenic-fix/1.0', 'Content-Type': 'application/json'}


def dem_get(pts, tries=3):
    la = ','.join('%.4f' % a for a, b in pts)
    lo = ','.join('%.4f' % b for a, b in pts)
    u = 'https://api.open-meteo.com/v1/elevation?latitude=%s&longitude=%s' % (la, lo)
    for k in range(tries):
        try:
            req = urllib.request.Request(u, headers={'User-Agent': 'weather-mjjer-scenic-fix/1.0'})
            with urllib.request.urlopen(req, timeout=45) as r:
                js = json.loads(r.read().decode())
            return [x.get('elevation') for x in (js.get('results') or [])]
        except Exception:
            time.sleep(8 + k * 10)
    raise RuntimeError('dem err')


def main():
    dd, out = sys.argv[1], sys.argv[2]
    span = float(sys.argv[3]) if len(sys.argv) > 3 else 0.10
    N = 9
    con = sqlite3.connect(os.path.join(dd, 'scenic.db'))
    rows = [(n, p, float(lo), float(la), int(el or 0))
            for n, p, lo, la, el in con.execute('SELECT name, province, lon, lat, elev FROM scenic')]
    con.close()
    audit = json.load(open(os.path.join(dd, 'scenic-audit.json'), encoding='utf-8'))
    want = {x['name'] for x in audit['elevSuspect']}
    todo = [r for r in rows if r[0] in want]
    res = []
    CH = 1
    for s in range(0, len(todo), CH):
        chunk = todo[s:s + CH]
        pts = []
        for _, _, lon, lat, _ in chunk:
            for a in range(N):
                for b in range(N):
                    pts.append((lat + (a / (N - 1) - .5) * 2 * span, lon + (b / (N - 1) - .5) * 2 * span))
        try:
            els = dem_get(pts)
        except Exception as e:
            print('ERR', s, e, flush=True)
            continue
        for k, (name, prov, lon, lat, old) in enumerate(chunk):
            sub = els[k * N * N:(k + 1) * N * N]
            vals = [(e, pts[k * N * N + j]) for j, e in enumerate(sub) if e is not None]
            if not vals:
                continue
            e, pt = max(vals)
            mid = sub[(N * N) // 2]
            d = math.sqrt(((pt[0] - lat) * 111) ** 2 + ((pt[1] - lon) * 96) ** 2)
            res.append({'name': name, 'prov': prov, 'lon': lon, 'lat': lat, 'oldElev': old,
                        'baseElev': mid, 'peak': int(e), 'gain': int(e) - old,
                        'peakLat': round(pt[0], 4), 'peakLon': round(pt[1], 4),
                        'moveKm': round(d, 1)})
        time.sleep(1.8)
        if s % 40 == 0:
            print('[%d/%d]' % (s, len(todo)), flush=True)
    json.dump(res, open(out, 'w', encoding='utf-8'), ensure_ascii=False)
    print('DONE', len(res), flush=True)


if __name__ == '__main__':
    main()