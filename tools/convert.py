"""Convert BPDA (Boston) + Cambridge GIS OBJ building models into
web-ready files for the sky planner.

Output per tile (in site/data/):
  <tile>.glb   - mesh in local ENU metres around CENTER (glTF Y-up: x=E, y=U, z=-N)
Plus:
  tiles.json   - list of tiles, CENTER, and per-tile triangle counts

Coordinates: MA State Plane Mainland ftUS (EPSG:2249) shifted by
(731100, 2902900); heights NAVD88 ftUS. Converted to WGS84 ellipsoidal
heights with GEOID18 (h = H + N).
"""
import csv, glob, json, os, re, sys, zipfile, io
import numpy as np
import tifffile
from pyproj import Transformer
import pygltflib

ROOT = os.environ.get('SKY_RAW', 'raw')          # folder with obj/<tile>/ (Boston) and camb/<tile>/ (Cambridge) unzipped
OUT = sys.argv[1] if len(sys.argv) > 1 else 'data_raw'
os.makedirs(OUT, exist_ok=True)

OX, OY = 731100.0, 2902900.0
FT = 0.3048006096012192  # US survey foot
CENTER = (42.3570, -71.0800, 0.0)  # lat, lon, h (ellipsoid)

KEEP_STATUS = {'Current', 'Complete', 'Under Construction', 'Approved Demo', '', None}
KEEP_TYPE = {'Building', 'Bridge'}

to_ll = Transformer.from_crs('EPSG:2249', 'EPSG:4269', always_xy=True)

# ---- GEOID18 ----
with tifffile.TiffFile(os.environ.get('GEOID_TIF', 'us_noaa_g2018u0.tif')) as tf:  # https://cdn.proj.org/us_noaa_g2018u0.tif
    pg = tf.pages[0]
    tags = {t.name: t.value for t in pg.tags.values()}
    GA = pg.asarray().astype(np.float64)
gsx, gsy, _ = tags['ModelPixelScaleTag']
gtp = tags['ModelTiepointTag']
gx0, gy0 = gtp[3], gtp[4]

def geoid(lat, lon):
    lon = np.where(np.asarray(lon) < 0, np.asarray(lon) + 360, lon)
    c = (lon - gx0) / gsx
    r = (gy0 - np.asarray(lat)) / gsy
    i = np.floor(r).astype(int); j = np.floor(c).astype(int)
    fr = r - i; fc = c - j
    return (GA[i, j] * (1 - fr) * (1 - fc) + GA[i, j + 1] * (1 - fr) * fc
            + GA[i + 1, j] * fr * (1 - fc) + GA[i + 1, j + 1] * fr * fc)

# ---- WGS84 geodetic -> ECEF -> ENU ----
A = 6378137.0; F = 1 / 298.257223563; E2 = F * (2 - F)
def ecef(lat, lon, h):
    la = np.radians(lat); lo = np.radians(lon)
    n = A / np.sqrt(1 - E2 * np.sin(la) ** 2)
    return np.stack([(n + h) * np.cos(la) * np.cos(lo),
                     (n + h) * np.cos(la) * np.sin(lo),
                     (n * (1 - E2) + h) * np.sin(la)], -1)
c0 = ecef(np.array(CENTER[0]), np.array(CENTER[1]), np.array(CENTER[2]))
la0, lo0 = np.radians(CENTER[0]), np.radians(CENTER[1])
R = np.array([[-np.sin(lo0), np.cos(lo0), 0],
              [-np.sin(la0) * np.cos(lo0), -np.sin(la0) * np.sin(lo0), np.cos(la0)],
              [np.cos(la0) * np.cos(lo0), np.cos(la0) * np.sin(lo0), np.sin(la0)]])

def to_enu(x, y, zft):
    lon, lat = to_ll.transform(x + OX, y + OY)
    lon = np.asarray(lon); lat = np.asarray(lat)
    h = np.asarray(zft) * FT + geoid(lat, lon)
    return (ecef(lat, lon, h) - c0) @ R.T

def parse_obj(text):
    vs = []; faces = []
    for line in text.splitlines():
        if line.startswith('v '):
            p = line.split(); vs.append((float(p[1]), float(p[2]), float(p[3])))
        elif line.startswith('f '):
            idx = [int(t.split('/')[0]) for t in line.split()[1:]]
            for k in range(1, len(idx) - 1):
                faces.append((idx[0], idx[k], idx[k + 1]))
    return np.array(vs, float), np.array(faces, int)

def read_bpda(tile):
    d = f'{ROOT}/obj/{tile}'
    rows = {r['Model_ID']: r for r in csv.DictReader(open(f'{d}/catalog.csv', encoding='utf-8-sig'))}
    for z in glob.glob(f'{d}/objz/*.zip'):
        mid = os.path.basename(z)[:-8]
        r = rows.get(mid)
        if r is None or r['Status'] not in KEEP_STATUS or r['StructType'] not in KEEP_TYPE:
            continue
        with zipfile.ZipFile(z) as zf:
            name = [n for n in zf.namelist() if n.endswith('.obj')][0]
            yield mid, r.get('Name', ''), zf.read(name).decode('utf-8', 'ignore')

def read_camb(tile):
    d = f'{ROOT}/camb/{tile}'
    for f in glob.glob(f'{d}/models/*/*.obj'):
        mid = os.path.basename(f)[:-4].replace('_OBJ', '')
        st = 'Current'; name = ''
        aj = os.path.join(os.path.dirname(f), 'attributes.json')
        if os.path.exists(aj):
            try:
                a = json.load(open(aj))[0]
                st = a.get('Status') or 'Current'; name = (a.get('Name') or '').strip()
            except Exception:
                pass
        if st not in KEEP_STATUS:
            continue
        yield mid, name, open(f, encoding='utf-8', errors='ignore').read()

def write_glb(path, pos, idx):
    # flat-shaded: unindex so each triangle has its own normal
    tri = pos[idx]                      # (T,3,3) in ENU
    n = np.cross(tri[:, 1] - tri[:, 0], tri[:, 2] - tri[:, 0])
    ln = np.linalg.norm(n, axis=1, keepdims=True); ok = ln[:, 0] > 1e-9
    tri = tri[ok]; n = n[ok] / ln[ok]
    P = tri.reshape(-1, 3)
    N = np.repeat(n, 3, axis=0)
    # ENU -> glTF Y-up : (E, U, -N)
    P = np.stack([P[:, 0], P[:, 2], -P[:, 1]], 1).astype(np.float32)
    N = np.stack([N[:, 0], N[:, 2], -N[:, 1]], 1).astype(np.float32)
    pb = P.tobytes(); nb = N.tobytes()
    g = pygltflib.GLTF2(
        scene=0, scenes=[pygltflib.Scene(nodes=[0])], nodes=[pygltflib.Node(mesh=0)],
        meshes=[pygltflib.Mesh(primitives=[pygltflib.Primitive(
            attributes=pygltflib.Attributes(POSITION=0, NORMAL=1), material=0)])],
        materials=[pygltflib.Material(pbrMetallicRoughness=pygltflib.PbrMetallicRoughness(
            baseColorFactor=[0.86, 0.87, 0.9, 1.0], metallicFactor=0.0, roughnessFactor=0.9),
            doubleSided=True)],
        accessors=[
            pygltflib.Accessor(bufferView=0, componentType=pygltflib.FLOAT, count=len(P), type='VEC3',
                               min=P.min(0).tolist(), max=P.max(0).tolist()),
            pygltflib.Accessor(bufferView=1, componentType=pygltflib.FLOAT, count=len(N), type='VEC3')],
        bufferViews=[pygltflib.BufferView(buffer=0, byteOffset=0, byteLength=len(pb), target=pygltflib.ARRAY_BUFFER),
                     pygltflib.BufferView(buffer=0, byteOffset=len(pb), byteLength=len(nb), target=pygltflib.ARRAY_BUFFER)],
        buffers=[pygltflib.Buffer(byteLength=len(pb) + len(nb))])
    g.set_binary_blob(pb + nb)
    g.save_binary(path)
    return len(tri)

def write_occ(path, pos, idx):
    """Compact occlusion mesh: header + uint16 positions (5 cm units from tile min) + uint32 indices, gzipped.
    Header (little endian): 'OCC1', nverts u32, ntris u32, minx,miny,minz f32, unit f32."""
    import gzip, struct
    mn = pos.min(0)
    q = max(0.05, float((pos.max(0) - mn).max()) / 65000)
    qp = np.round((pos - mn) / q)
    assert qp.max() < 65535, qp.max()
    qp = qp.astype(np.uint16)
    # weld identical quantized vertices
    uq, inv = np.unique(qp, axis=0, return_inverse=True)
    I = inv.reshape(-1)[idx].astype(np.uint32)
    I = I[(I[:, 0] != I[:, 1]) & (I[:, 1] != I[:, 2]) & (I[:, 0] != I[:, 2])]
    hdr = b'OCC1' + struct.pack('<II4f', len(uq), len(I), mn[0], mn[1], mn[2], q)
    with gzip.open(path, 'wb', compresslevel=9) as f:
        f.write(hdr + uq.tobytes() + I.tobytes())
    return len(I)

def main():
    jobs = [('BOS_' + t, read_bpda, t) for t in ['F_4', 'F_5', 'G_4', 'G_5', 'H_3', 'H_4', 'H_5', 'I_4', 'I_5']]
    jobs += [('CAM_' + t.replace('-', '_'), read_camb, t) for t in ['E-3', 'E-4', 'F-3', 'F-4', 'G-3', 'G-4', 'H-3']]
    meta = {'center': {'lat': CENTER[0], 'lon': CENTER[1], 'h': CENTER[2]},
            'source': 'Boston Planning Dept 3D model (2026-06) + City of Cambridge GIS 3D (2023)',
            'tiles': []}
    for name, reader, t in jobs:
        allp = []; alli = []; off = 0; nb = 0
        for mid, nm, txt in reader(t):
            v, f = parse_obj(txt)
            if len(v) == 0 or len(f) == 0:
                continue
            p = to_enu(v[:, 0], v[:, 1], v[:, 2])
            ext = p.max(0) - p.min(0)
            if ext[:2].max() > 400 and ext[2] < 12:   # large flat slabs (walls/rail beds) - skip
                continue
            allp.append(p); alli.append(f - 1 + off); off += len(v); nb += 1
        if not allp:
            print(name, 'empty'); continue
        P = np.concatenate(allp); I = np.concatenate(alli)
        ntri = write_glb(f'{OUT}/{name}.glb', P, I)
        write_occ(f'{OUT}/{name}.occ.gz', P, I)
        mn = P.min(0); mx = P.max(0)
        print('  span', (mx - mn).round(0))
        meta['tiles'].append({'name': name, 'file': f'{name}.glb', 'occ': f'{name}.occ.gz', 'buildings': nb, 'triangles': int(ntri),
                              'min': [round(x, 1) for x in mn], 'max': [round(x, 1) for x in mx]})
        print(name, nb, 'bldgs', ntri, 'tris', round(os.path.getsize(f"{OUT}/{name}.glb") / 1e6, 1), 'MB', 'zmax', round(mx[2], 1))
    json.dump(meta, open(f'{OUT}/tiles.json', 'w'), indent=1)

if __name__ == '__main__':
    main()
