#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""越界景区坐标修复：用 OSM Nominatim 找候选（VPS 上跑，限速 1.2s/次），
再用 opentopodata SRTM 取高程。只产候选，不写库；写库走 admin=scenicapply。

用法：python3 osm_fix_bad.py /tmp/bad.json /tmp/osm-cand.json
"""
import json, sys, time, urllib.parse, urllib.request

UA = 'weather-mjjer/1.0 (scenic coord audit)'
NOMI = 'https://nominatim.openstreetmap.org/search'
DEM = 'https://api.opentopodata.org/v1/srtm90m'

def get(url, timeout=15):
    req = urllib.request.Request(url, headers={'User-Agent': UA, 'Accept-Language': 'zh-CN,zh'})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read().decode('utf-8', 'replace'))

def nomi(q, limit=5):
    url = NOMI + '?' + urllib.parse.urlencode({
        'q': q, 'format': 'json', 'limit': limit, 'countrycodes': 'cn',
        'accept-language': 'zh', 'addressdetails': 1,
    })
    try:
        return get(url)
    except Exception as e:
        return []

SUFFIX = ['风景名胜区', '风景区', '旅游度假区', '旅游区', '度假区', '景区', '旅游']

def clean(name):
    s = name
    for a, b in [('（', '('), ('）', ')')]:
        s = s.replace(a, b)
    while '(' in s and ')' in s:
        i, j = s.index('('), s.index(')')
        if j > i:
            s = s[:i] + s[j + 1:]
        else:
            break
    for suf in SUFFIX:
        if s.endswith(suf) and len(s) > len(suf) + 1:
            s = s[: -len(suf)]
            break
    return s.strip()

def dem(lat, lon):
    try:
        j = get(DEM + '?' + urllib.parse.urlencode({'locations': f'{lat},{lon}'}))
        return j['results'][0]['elevation']
    except Exception:
        return None

def main():
    src, dst = sys.argv[1], sys.argv[2]
    rows = json.load(open(src, encoding='utf-8'))
    out = []
    for i, r in enumerate(rows, 1):
        name, prov = r['name'], r['province'].replace('省', '').replace('自治区', '').replace('市', '')
        tries = [name, clean(name), prov + clean(name)]
        cands, seen = [], set()
        for q in tries:
            for c in nomi(q):
                key = (round(float(c['lat']), 4), round(float(c['lon']), 4))
                if key in seen:
                    continue
                seen.add(key)
                disp = c.get('display_name', '')
                cands.append({
                    'q': q,
                    'name': c.get('name') or c.get('display_name', '').split(',')[0],
                    'lat': float(c['lat']), 'lon': float(c['lon']),
                    'cls': c.get('class'), 'type': c.get('type'),
                    'disp': disp[:80],
                    'inProv': prov in disp,
                })
            time.sleep(1.2)
        good = [c for c in cands if c['inProv']]
        pick = (good or cands)[:3]
        for c in pick:
            c['elev'] = dem(c['lat'], c['lon'])
            time.sleep(0.6)
        out.append({'name': name, 'prov': r['province'], 'old': [r['lon'], r['lat'], r['elev']],
                    'hit': len(cands), 'inProv': len(good), 'cand': pick})
        print(f"[{i}/{len(rows)}] {name}: 候选{len(cands)} 省内{len(good)}", flush=True)
        json.dump(out, open(dst, 'w', encoding='utf-8'), ensure_ascii=False, indent=1)

if __name__ == '__main__':
    main()