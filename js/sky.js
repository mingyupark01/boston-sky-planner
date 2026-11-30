// Stars, planets and constellations: positions (topocentric az/alt with refraction) and drawing helpers.
const A = () => globalThis.Astronomy;
const DEG = Math.PI / 180;

export const PLANETS = [
  ['Mercury', '수성', '#d9c9a8'], ['Venus', '금성', '#fff6d8'], ['Mars', '화성', '#ff9a6a'],
  ['Jupiter', '목성', '#ffe9c4'], ['Saturn', '토성', '#f2deaa'],
];

export class Sky {
  constructor(data) {
    this.stars = data.stars.map((s) => {
      const ra = s[0] * DEG, de = s[1] * DEG;
      return { v: [Math.cos(de) * Math.cos(ra), Math.cos(de) * Math.sin(ra), Math.sin(de)], mag: s[2], bv: s[3], ko: s[4] || '', en: s[5] || '', desig: s[6] || '', az: 0, alt: -90 };
    });
    const unit = (r, d) => [Math.cos(d * DEG) * Math.cos(r * DEG), Math.cos(d * DEG) * Math.sin(r * DEG), Math.sin(d * DEG)];
    this.cons = data.constellations.map((c) => ({ ...c, v: unit(c.ra, c.dec), az: 0, alt: -90 }));
    this.lines = data.lines.map((seg) => seg.map(([r, d]) => ({ v: unit(r, d), az: 0, alt: -90 })));
    this.planets = PLANETS.map(([body, ko, color]) => ({ body, ko, color, az: 0, alt: -90, mag: 9 }));
    this.key = '';
  }

  // Recompute horizontal coordinates (cheap: one rotation matrix for all fixed stars)
  update(date, obs) {
    const key = Math.round(date.getTime() / 5000) + '|' + obs.latitude + obs.longitude;
    if (key === this.key) return;
    this.key = key;
    const Ast = A();
    const time = Ast.MakeTime(date);
    const R = Ast.Rotation_EQJ_HOR(time, obs).rot;
    const toHor = (p) => {
      const v = p.v;
      // astronomy-engine rotation matrices are applied column-wise
      const x = R[0][0] * v[0] + R[1][0] * v[1] + R[2][0] * v[2];  // north
      const y = R[0][1] * v[0] + R[1][1] * v[1] + R[2][1] * v[2];  // west
      const z = R[0][2] * v[0] + R[1][2] * v[1] + R[2][2] * v[2];  // zenith
      let alt = Math.asin(Math.max(-1, Math.min(1, z))) / DEG;
      if (alt > -1.5) alt += Ast.Refraction('normal', alt);
      p.az = (Math.atan2(-y, x) / DEG + 360) % 360; p.alt = alt;
    };
    for (const s of this.stars) toHor(s);
    for (const c of this.cons) toHor(c);
    for (const seg of this.lines) for (const p of seg) toHor(p);
    for (const p of this.planets) {
      const eq = Ast.Equator(p.body, date, obs, true, true);
      const h = Ast.Horizon(date, obs, eq.ra, eq.dec, 'normal');
      p.az = h.azimuth; p.alt = h.altitude;
      try { p.mag = Ast.Illumination(p.body, date).mag; } catch (e) { p.mag = 9; }
    }
  }

  // Brightest objects currently above the skyline (for the info panel)
  brightest(skylineAt, n = 6) {
    const objs = [];
    for (const p of this.planets) if (p.alt > Math.max(0, skylineAt(p.az))) objs.push({ name: p.ko, mag: p.mag, az: p.az, alt: p.alt, planet: true });
    for (const s of this.stars) {
      if (s.mag > 1.6) break;
      if (s.alt > Math.max(0, skylineAt(s.az))) objs.push({ name: s.ko || s.en || s.desig, mag: s.mag, az: s.az, alt: s.alt });
    }
    return objs.sort((a, b) => a.mag - b.mag).slice(0, n);
  }
}

export function starColor(bv) {
  // rough B-V -> RGB
  const t = Math.max(-0.4, Math.min(2.0, bv));
  if (t < 0) return [170, 191, 255];
  if (t < 0.4) return [202 + t * 100, 215 + t * 60, 255];
  if (t < 0.8) return [255, 244 - (t - 0.4) * 40, 234 - (t - 0.4) * 150];
  if (t < 1.4) return [255, 228 - (t - 0.8) * 90, 170 - (t - 0.8) * 120];
  return [255, 190, 110];
}
