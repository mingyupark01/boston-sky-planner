// Sun / Moon positions and events, using astronomy-engine (global `Astronomy`).
// All directions are topocentric, refraction-corrected (azimuth from true north, clockwise).

const A = () => globalThis.Astronomy;

export function observer(lat, lon, hMsl) { return new (A().Observer)(lat, lon, hMsl); }

export function bodyHorizon(body, date, obs) {
  const Ast = A();
  const eq = Ast.Equator(body, date, obs, true, true);
  const hor = Ast.Horizon(date, obs, eq.ra, eq.dec, 'normal');
  const distKm = eq.dist * 149597870.7;
  const radius = body === 'Sun' ? 695700 : 1737.4;
  return { az: hor.azimuth, alt: hor.altitude, distKm, angDiam: 2 * Math.asin(radius / distKm) * 180 / Math.PI };
}

export function moonInfo(date, obs) {
  const Ast = A();
  const m = bodyHorizon('Moon', date, obs);
  const s = bodyHorizon('Sun', date, obs);
  const ill = Ast.Illumination('Moon', date);
  const phaseLon = Ast.MoonPhase(date); // 0 new, 90 first quarter, 180 full, 270 last quarter
  // bright limb direction (angle from local "up" toward right, clockwise, deg)
  const v = (az, alt) => { const a = az * Math.PI / 180, e = alt * Math.PI / 180; return [Math.sin(a) * Math.cos(e), Math.cos(a) * Math.cos(e), Math.sin(e)]; };
  const mv = v(m.az, m.alt), sv = v(s.az, s.alt);
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const sub = (a, b, k) => [a[0] - b[0] * k, a[1] - b[1] * k, a[2] - b[2] * k];
  const norm = (a) => { const l = Math.hypot(...a) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };
  const d = norm(sub(sv, mv, dot(sv, mv)));
  const u = norm(sub([0, 0, 1], mv, mv[2]));
  const r = [mv[1] * u[2] - mv[2] * u[1], mv[2] * u[0] - mv[0] * u[2], mv[0] * u[1] - mv[1] * u[0]];
  const limb = Math.atan2(dot(d, r), dot(d, u)) * 180 / Math.PI;
  return { ...m, fraction: ill.phase_fraction, phaseAngle: ill.phase_angle, phaseLon, limb, name: phaseName(phaseLon) };
}

export function phaseName(lon) {
  const L = ((lon % 360) + 360) % 360;
  if (L < 10 || L >= 350) return '삭 (달 안 보임)';
  if (L < 80) return '초승달';
  if (L < 100) return '상현달';
  if (L < 170) return '차오르는 달';
  if (L < 190) return '보름달';
  if (L < 260) return '기우는 달';
  if (L < 280) return '하현달';
  return '그믐달';
}

function search(fn) { try { const t = fn(); return t ? t.date : null; } catch (e) { return null; } }

// Events within [start, start+24h)
export function dayEvents(start, obs) {
  const Ast = A();
  const t0 = Ast.MakeTime(start);
  const ev = {};
  ev.sunrise = search(() => Ast.SearchRiseSet('Sun', obs, +1, t0, 1));
  ev.sunset = search(() => Ast.SearchRiseSet('Sun', obs, -1, t0, 1));
  ev.moonrise = search(() => Ast.SearchRiseSet('Moon', obs, +1, t0, 1));
  ev.moonset = search(() => Ast.SearchRiseSet('Moon', obs, -1, t0, 1));
  // golden hour: sun between -4 and +6 deg; blue hour: -6 to -4 deg
  const alt = (dir, a) => search(() => Ast.SearchAltitude('Sun', obs, dir, t0, 1, a));
  ev.blueAmStart = alt(+1, -6); ev.goldAmStart = alt(+1, -4); ev.goldAmEnd = alt(+1, 6);
  ev.goldPmStart = alt(-1, 6); ev.goldPmEnd = alt(-1, -4); ev.bluePmEnd = alt(-1, -6);
  ev.astroDusk = alt(-1, -18); ev.astroDawn = alt(+1, -18);
  try { ev.solarNoon = Ast.SearchHourAngle('Sun', obs, 0, t0, +1).time.date; } catch (e) { ev.solarNoon = null; }
  return ev;
}

// Path of a body over [start, start+hours] sampled every stepMin minutes
export function path(body, start, obs, hours = 24, stepMin = 5) {
  const out = [];
  for (let m = 0; m <= hours * 60; m += stepMin) {
    const d = new Date(start.getTime() + m * 60000);
    const h = bodyHorizon(body, d, obs);
    out.push({ t: d, az: h.az, alt: h.alt });
  }
  return out;
}

// --- images ---
export function sunImage(size = 256) {
  // disc fills the middle third; saturated so it stays visible against the bright sky near the sun
  const c = document.createElement('canvas'); c.width = c.height = size;
  const g = c.getContext('2d'); const r = size / 2, R = size / 6;
  const glow = g.createRadialGradient(r, r, R, r, r, r);
  glow.addColorStop(0, 'rgba(255,170,40,0.55)');
  glow.addColorStop(0.35, 'rgba(255,150,30,0.18)');
  glow.addColorStop(1, 'rgba(255,140,20,0)');
  g.fillStyle = glow; g.fillRect(0, 0, size, size);
  const disc = g.createRadialGradient(r, r, 0, r, r, R);
  disc.addColorStop(0, '#fffbe6'); disc.addColorStop(0.6, '#ffe48a'); disc.addColorStop(1, '#ffb52e');
  g.fillStyle = disc; g.beginPath(); g.arc(r, r, R, 0, 7); g.fill();
  g.lineWidth = size / 90; g.strokeStyle = '#e8730c'; g.stroke();
  return c;
}

// Moon disc with phase; bright limb pointing up. phaseAngle in degrees (0 = full, 180 = new).
// The disc fills the middle 1/2 of the canvas (glow around).
export function moonImage(phaseAngle, size = 256) {
  const c = document.createElement('canvas'); c.width = c.height = size;
  const g = c.getContext('2d');
  const R = size / 4, cx = size / 2, cy = size / 2;
  const img = g.createImageData(size, size);
  const pa = phaseAngle * Math.PI / 180;
  const s = [0, Math.sin(pa), Math.cos(pa)];
  for (let py = 0; py < size; py++) for (let px = 0; px < size; px++) {
    const x = (px + 0.5 - cx) / R, y = (cy - py - 0.5) / R;
    const rr = x * x + y * y;
    const o = (py * size + px) * 4;
    if (rr <= 1) {
      const z = Math.sqrt(1 - rr);
      const lam = x * s[0] + y * s[1] + z * s[2];
      // faint mottling for a moon-like look
      const mott = 0.88 + 0.12 * Math.sin(x * 7.1 + 1.3) * Math.cos(y * 5.3 - 0.7) - 0.10 * Math.max(0, Math.sin(x * 3 + y * 2.2 + 2));
      let v = lam > 0 ? (0.55 + 0.45 * Math.pow(lam, 0.35)) * mott : 0.035;
      const edge = Math.min(1, (1 - Math.sqrt(rr)) * R * 1.5);
      img.data[o] = 255 * v; img.data[o + 1] = 250 * v; img.data[o + 2] = 238 * v;
      img.data[o + 3] = 255 * Math.max(0, edge) * (lam > 0 ? 1 : 0.55);
    } else {
      const d = Math.sqrt(rr) - 1;
      const k = Math.max(0, 1 - d / 0.9);
      const lit = Math.max(0.05, (1 + Math.cos(pa)) / 2);
      img.data[o] = 230; img.data[o + 1] = 235; img.data[o + 2] = 255;
      img.data[o + 3] = 70 * k * k * lit;
    }
  }
  g.putImageData(img, 0, 0);
  return c;
}
