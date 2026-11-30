"""Build data/sky.json (bright stars, Korean names, constellation lines/names) from d3-celestial data.

Source: https://github.com/ofrohn/d3-celestial (BSD-3-Clause), based on the HYG / Hipparcos catalogues.
Usage: python3 tools/build_stars.py <d3-celestial data dir> data/sky.json
"""
import json, sys

src, out = sys.argv[1], sys.argv[2]
MAG_LIMIT = 5.6

def ra(lon):  # d3-celestial stores RA as longitude in [-180, 180]
    return round(lon + 360 if lon < 0 else lon, 4)

stars = json.load(open(f'{src}/stars.6.json'))['features']
names = json.load(open(f'{src}/starnames.json'))
cons = json.load(open(f'{src}/constellations.json'))['features']
lines = json.load(open(f'{src}/constellations.lines.json'))['features']

S = []
for f in stars:
    m = f['properties']['mag']
    if m is None or m > MAG_LIMIT:
        continue
    lon, lat = f['geometry']['coordinates']
    try:
        bv = float(f['properties'].get('bv') or 0.6)
    except ValueError:
        bv = 0.6
    n = names.get(str(f['id'])) or {}
    row = [ra(lon), round(lat, 4), round(m, 2), round(bv, 2)]
    ko, en = n.get('ko') or '', n.get('name') or ''
    desig = ((n.get('bayer') or n.get('flam') or '') + ' ' + (n.get('c') or '')).strip()
    if ko or en or desig:
        row += [ko, en, desig]
    S.append(row)
S.sort(key=lambda r: r[2])

C = []
for f in cons:
    p = f['properties']
    d = p.get('display') or f['geometry']['coordinates']
    C.append({'id': f['id'], 'ko': p.get('ko') or p.get('name'), 'la': p.get('name'), 'ra': ra(d[0]), 'dec': round(d[1], 3)})

L = []
for f in lines:
    for seg in f['geometry']['coordinates']:
        L.append([[ra(x), round(y, 3)] for x, y in seg])

json.dump({'stars': S, 'constellations': C, 'lines': L,
           'source': 'd3-celestial (BSD-3-Clause), HYG/Hipparcos'}, open(out, 'w'), ensure_ascii=False, separators=(',', ':'))
print(len(S), 'stars,', len(C), 'constellations,', len(L), 'line strips')
