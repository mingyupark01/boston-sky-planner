// Occlusion / ray-cast index over the official city building meshes.
// All coordinates are metres in a local East-North-Up frame around the data CENTER
// (see data/tiles.json). Uses a uniform 2D grid with per-cell max height for fast rejection.

export function parseOcc(buf) {
  const dv = new DataView(buf);
  const magic = String.fromCharCode(dv.getUint8(0), dv.getUint8(1), dv.getUint8(2), dv.getUint8(3));
  if (magic !== 'OCC1') throw new Error('bad occ file');
  const nv = dv.getUint32(4, true), nt = dv.getUint32(8, true);
  const mn = [dv.getFloat32(12, true), dv.getFloat32(16, true), dv.getFloat32(20, true)];
  const q = dv.getFloat32(24, true);
  const qv = new Uint16Array(buf, 28, nv * 3);
  const idxOff = 28 + nv * 6;
  // indices are 4-byte aligned only if idxOff % 4 == 0; copy to be safe
  const idx = new Uint32Array(buf.slice(idxOff, idxOff + nt * 12));
  const pos = new Float32Array(nv * 3);
  for (let i = 0; i < nv; i++) {
    pos[i * 3] = mn[0] + qv[i * 3] * q;
    pos[i * 3 + 1] = mn[1] + qv[i * 3 + 1] * q;
    pos[i * 3 + 2] = mn[2] + qv[i * 3 + 2] * q;
  }
  return { pos, idx };
}

export class OccIndex {
  constructor(cell = 25) {
    this.cell = cell;
    this.parts = [];
    this.ready = false;
  }
  add(part) { this.parts.push(part); }

  build() {
    // merge parts into one triangle soup (float32, 9 per tri)
    let nt = 0;
    for (const p of this.parts) nt += p.idx.length / 3;
    const T = new Float32Array(nt * 9);
    let k = 0;
    let minx = Infinity, miny = Infinity, maxx = -Infinity, maxy = -Infinity;
    for (const p of this.parts) {
      const P = p.pos, I = p.idx;
      for (let i = 0; i < I.length; i++) {
        const v = I[i] * 3;
        const x = P[v], y = P[v + 1];
        T[k++] = x; T[k++] = y; T[k++] = P[v + 2];
        if (x < minx) minx = x; if (x > maxx) maxx = x;
        if (y < miny) miny = y; if (y > maxy) maxy = y;
      }
    }
    this.parts = [];
    this.T = T; this.nt = nt;
    const c = this.cell;
    this.x0 = minx - 1; this.y0 = miny - 1;
    this.nx = Math.ceil((maxx - this.x0 + 1) / c);
    this.ny = Math.ceil((maxy - this.y0 + 1) / c);
    const ncell = this.nx * this.ny;
    const cnt = new Uint32Array(ncell + 1);
    const cellMax = new Float32Array(ncell).fill(-1e9);
    const range = (t) => {
      const o = t * 9;
      const ax = Math.min(T[o], T[o + 3], T[o + 6]), bx = Math.max(T[o], T[o + 3], T[o + 6]);
      const ay = Math.min(T[o + 1], T[o + 4], T[o + 7]), by = Math.max(T[o + 1], T[o + 4], T[o + 7]);
      return [Math.floor((ax - this.x0) / c), Math.floor((bx - this.x0) / c),
              Math.floor((ay - this.y0) / c), Math.floor((by - this.y0) / c),
              Math.max(T[o + 2], T[o + 5], T[o + 8])];
    };
    for (let t = 0; t < nt; t++) {
      const [i0, i1, j0, j1, zmax] = range(t);
      for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) {
        const ci = j * this.nx + i; cnt[ci + 1]++;
        if (zmax > cellMax[ci]) cellMax[ci] = zmax;
      }
    }
    for (let i = 0; i < ncell; i++) cnt[i + 1] += cnt[i];
    const refs = new Uint32Array(cnt[ncell]);
    const fill = cnt.slice(0, ncell);
    for (let t = 0; t < nt; t++) {
      const [i0, i1, j0, j1] = range(t);
      for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) refs[fill[j * this.nx + i]++] = t;
    }
    this.start = cnt; this.refs = refs; this.cellMax = cellMax;
    this.stamp = new Uint32Array(nt); this.ray = 0;
    this.ready = true;
  }

  // Ray cast. o, d: [x,y,z] (d need not be normalised; t is in units of |d|).
  // Returns {t, p:[x,y,z], n:[x,y,z]} of nearest hit with tmin < t < tmax, or null.
  // anyHit=true returns the first hit found (for visibility tests).
  raycast(o, d, tmin = 0, tmax = 1e5, anyHit = false) {
    if (!this.ready) return null;
    const c = this.cell, T = this.T;
    this.ray = (this.ray + 1) >>> 0;
    if (this.ray === 0) { this.stamp.fill(0); this.ray = 1; }
    const stamp = this.stamp, rid = this.ray;
    // clip to grid xy box
    const bx0 = this.x0, by0 = this.y0, bx1 = this.x0 + this.nx * c, by1 = this.y0 + this.ny * c;
    let t0 = tmin, t1 = tmax;
    for (let a = 0; a < 2; a++) {
      const lo = a ? by0 : bx0, hi = a ? by1 : bx1;
      if (Math.abs(d[a]) < 1e-12) { if (o[a] < lo || o[a] > hi) return null; }
      else {
        let ta = (lo - o[a]) / d[a], tb = (hi - o[a]) / d[a];
        if (ta > tb) [ta, tb] = [tb, ta];
        if (ta > t0) t0 = ta; if (tb < t1) t1 = tb;
      }
    }
    if (t0 > t1) return null;
    // DDA setup
    const px = o[0] + d[0] * t0, py = o[1] + d[1] * t0;
    let i = Math.min(this.nx - 1, Math.max(0, Math.floor((px - bx0) / c)));
    let j = Math.min(this.ny - 1, Math.max(0, Math.floor((py - by0) / c)));
    const si = d[0] > 0 ? 1 : -1, sj = d[1] > 0 ? 1 : -1;
    const big = 1e30;
    const dtx = Math.abs(d[0]) > 1e-12 ? c / Math.abs(d[0]) : big;
    const dty = Math.abs(d[1]) > 1e-12 ? c / Math.abs(d[1]) : big;
    let tx = Math.abs(d[0]) > 1e-12 ? ((bx0 + (i + (si > 0 ? 1 : 0)) * c) - o[0]) / d[0] : big;
    let ty = Math.abs(d[1]) > 1e-12 ? ((by0 + (j + (sj > 0 ? 1 : 0)) * c) - o[1]) / d[1] : big;
    let best = null, bestT = t1;
    let tEnter = t0;
    while (true) {
      const tExit = Math.min(tx, ty, t1);
      const ci = j * this.nx + i;
      const zc = this.cellMax[ci];
      const zA = o[2] + d[2] * tEnter, zB = o[2] + d[2] * tExit;
      if (!(zA > zc && zB > zc)) {
        for (let r = this.start[ci], re = this.start[ci + 1]; r < re; r++) {
          const tri = this.refs[r];
          if (stamp[tri] === rid) continue;
          stamp[tri] = rid;
          const k = tri * 9;
          // Moller-Trumbore
          const e1x = T[k + 3] - T[k], e1y = T[k + 4] - T[k + 1], e1z = T[k + 5] - T[k + 2];
          const e2x = T[k + 6] - T[k], e2y = T[k + 7] - T[k + 1], e2z = T[k + 8] - T[k + 2];
          const px_ = d[1] * e2z - d[2] * e2y, py_ = d[2] * e2x - d[0] * e2z, pz_ = d[0] * e2y - d[1] * e2x;
          const det = e1x * px_ + e1y * py_ + e1z * pz_;
          if (Math.abs(det) < 1e-12) continue;
          const inv = 1 / det;
          const sx = o[0] - T[k], sy = o[1] - T[k + 1], sz = o[2] - T[k + 2];
          const u = (sx * px_ + sy * py_ + sz * pz_) * inv;
          if (u < 0 || u > 1) continue;
          const qx = sy * e1z - sz * e1y, qy = sz * e1x - sx * e1z, qz = sx * e1y - sy * e1x;
          const v = (d[0] * qx + d[1] * qy + d[2] * qz) * inv;
          if (v < 0 || u + v > 1) continue;
          const t = (e2x * qx + e2y * qy + e2z * qz) * inv;
          if (t > tmin && t < bestT) {
            bestT = t;
            let nx = e1y * e2z - e1z * e2y, ny = e1z * e2x - e1x * e2z, nz = e1x * e2y - e1y * e2x;
            const ln = Math.hypot(nx, ny, nz) || 1;
            best = { t, n: [nx / ln, ny / ln, nz / ln] };
            if (anyHit) break;
          }
        }
        if (best && (anyHit || bestT <= tExit)) break;
      }
      if (tExit >= t1) break;
      tEnter = tExit;
      if (tx < ty) { i += si; tx += dtx; if (i < 0 || i >= this.nx) break; }
      else { j += sj; ty += dty; if (j < 0 || j >= this.ny) break; }
    }
    if (best) best.p = [o[0] + d[0] * best.t, o[1] + d[1] * best.t, o[2] + d[2] * best.t];
    return best;
  }

  // Elevation angle (deg) of the highest obstruction seen from o toward azimuth az (deg, in this ENU frame).
  // Returns -90 when nothing is hit up to maxDist.
  horizonAt(o, azDeg, maxDist = 7000) {
    const az = azDeg * Math.PI / 180;
    return this.horizonWith(o, (elDeg) => {
      const e = elDeg * Math.PI / 180;
      return [Math.sin(az) * Math.cos(e), Math.cos(az) * Math.cos(e), Math.sin(e)];
    }, maxDist);
  }

  // Same, but dirAt(elevationDeg) -> direction vector in this frame (lets caller use the observer's own frame).
  horizonWith(o, dirAt, maxDist = 7000) {
    const blocked = (el) => !!this.raycast(o, dirAt(el), 0.3, maxDist, true);
    const steps = [75, 55, 40, 30, 22, 16, 11, 7, 4, 2, 0.5, -1, -3];
    let prevClear = 89;
    for (const el of steps) {
      if (blocked(el)) {
        let lo = el, hi = prevClear;               // lo blocked, hi clear
        for (let k = 0; k < 7; k++) { const m = (lo + hi) / 2; if (blocked(m)) lo = m; else hi = m; }
        return (lo + hi) / 2;
      }
      prevClear = el;
    }
    return -90;
  }
}
