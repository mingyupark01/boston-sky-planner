import { parseOcc, OccIndex } from './occ.js';
import * as astro from './astro.js';
import { Sky, starColor } from './sky.js';

const C = Cesium;
const TZ = 'America/New_York';
const GEOID_N = -27.77;                 // GEOID18 undulation around Boston (m): ellipsoid h = NAVD88 H + N
const GROUND_FALLBACK = 3.5 + GEOID_N;  // ellipsoid height used when no terrain/building is found
const SKY_DIST = 20000;                 // distance (m) at which sun/moon billboards are drawn
const DEG = Math.PI / 180;

const PRESETS = [
  ['하버드 브리지 (Mass Ave) 중앙', 42.35390, -71.09170, 1.6, 120],
  ['MIT 킬리언 코트', 42.35900, -71.09190, 1.6, 0],
  ['롱펠로 브리지', 42.36160, -71.07560, 1.6, 120],
  ['에스플러네이드 (해치 셸)', 42.35770, -71.07340, 1.6, 300],
  ['켄달 스퀘어', 42.36250, -71.08620, 1.6, 180],
  ['보스턴 커먼', 42.35500, -71.06560, 1.6, 30],
  ['팬 피어 (시포트)', 42.35360, -71.04420, 1.6, 270],
  ['BU 브리지', 42.35260, -71.11020, 1.6, 70],
];

// ---------------- state ----------------
const S = {
  token: localStorage.getItem('ionToken') || '',
  obs: { lat: 42.35390, lon: -71.09170, agl: 1.6, base: null },
  fp: { heading: 120, pitch: 5, fov: 60 },
  mode: 'map',           // 'map' | 'fp'
  picking: false, aiming: false,
  skyline: null,         // Float32Array(720) elevation deg per 0.5 deg azimuth
  paths: null, events: null, dayKey: '',
  vis: null,
};
let viewer, scene, camera, google = null, cityModels = [], occ = new OccIndex(25), meta, sky = null, drawnObjs = [];
let centerM, centerMinv, sunBB, moonBB, moonPhaseKey = '', googleShader;
const ovl = document.getElementById('overlay');
const $ = (id) => document.getElementById(id);

// ---------------- time helpers ----------------
const fmtTime = new Intl.DateTimeFormat('ko-KR', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hour12: false });
const fmtDate = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' });
const fmtFull = new Intl.DateTimeFormat('ko-KR', { timeZone: TZ, month: 'long', day: 'numeric', weekday: 'short', hour: '2-digit', minute: '2-digit', hour12: false });
const t = (d) => d ? fmtTime.format(d) : '—';
function tzOffsetMin(date) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: TZ, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
    .formatToParts(date).map(x => [x.type, x.value]));
  const asUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
  return (asUtc - date.getTime()) / 60000;
}
function zonedToDate(y, mo, d, hh, mm) {
  let g = Date.UTC(y, mo - 1, d, hh, mm);
  for (let k = 0; k < 2; k++) g = Date.UTC(y, mo - 1, d, hh, mm) - tzOffsetMin(new Date(g)) * 60000;
  return new Date(g);
}
function localMidnight(date) {
  const [y, m, d] = fmtDate.format(date).split('-').map(Number);
  return zonedToDate(y, m, d, 0, 0);
}
const now = () => C.JulianDate.toDate(viewer.clock.currentTime);

// ---------------- geometry helpers ----------------
function obsECEF() { return C.Cartesian3.fromDegrees(S.obs.lon, S.obs.lat, obsH()); }
function obsH() { return (S.obs.base ?? GROUND_FALLBACK) + S.obs.agl; }
function toLocal(p) { return C.Matrix4.multiplyByPoint(centerMinv, p, new C.Cartesian3()); }
function dirToLocal(v) { return C.Matrix4.multiplyByPointAsVector(centerMinv, v, new C.Cartesian3()); }
function fromLocal(x, y, z) { return C.Matrix4.multiplyByPoint(centerM, new C.Cartesian3(x, y, z), new C.Cartesian3()); }
const arr = (c) => [c.x, c.y, c.z];
let enuCache = { key: '', M: null, Minv: null };
function obsFrame() {
  const key = S.obs.lat + ',' + S.obs.lon + ',' + obsH();
  if (enuCache.key !== key) {
    const M = C.Transforms.eastNorthUpToFixedFrame(obsECEF());
    enuCache = { key, M, Minv: C.Matrix4.inverse(M, new C.Matrix4()) };
  }
  return enuCache;
}
const scratchV = new C.Cartesian3();
function azAltToEcefDir(az, alt, at) {
  const M = at ? C.Transforms.eastNorthUpToFixedFrame(at) : obsFrame().M;
  const v = new C.Cartesian3(Math.sin(az * DEG) * Math.cos(alt * DEG), Math.cos(az * DEG) * Math.cos(alt * DEG), Math.sin(alt * DEG));
  return C.Cartesian3.normalize(C.Matrix4.multiplyByPointAsVector(M, v, new C.Cartesian3()), new C.Cartesian3());
}
function ecefDirToAzAlt(dir) {
  const M = obsFrame().Minv;
  const v = C.Matrix4.multiplyByPointAsVector(M, dir, new C.Cartesian3());
  C.Cartesian3.normalize(v, v);
  return { az: (Math.atan2(v.x, v.y) / DEG + 360) % 360, alt: Math.asin(Math.max(-1, Math.min(1, v.z))) / DEG };
}

function hfovDeg() {
  const asp = scene.canvas.clientWidth / Math.max(1, scene.canvas.clientHeight);
  return asp >= 1 ? S.fp.fov : 2 * Math.atan(Math.tan(S.fp.fov * DEG / 2) * asp) / DEG;
}

// Is direction (az, alt) from the observer blocked by a building?
function blocked(az, alt) {
  if (!occ.ready) return null;
  const o = arr(toLocal(obsECEF()));
  const d = arr(dirToLocal(azAltToEcefDir(az, alt)));
  return !!occ.raycast(o, d, 0.3, 8000, true);
}

// ---------------- setup ----------------
async function init() {
  if (S.token) C.Ion.defaultAccessToken = S.token;
  const opts = {
    baseLayerPicker: false, geocoder: false, homeButton: false, sceneModePicker: false,
    navigationHelpButton: false, fullscreenButton: false, infoBox: false, selectionIndicator: false,
    timeline: true, animation: true, shadows: false, msaaSamples: 4,
  };
  // ground imagery from OpenStreetMap (does not use Cesium ion quota); terrain only with a token
  opts.baseLayer = new C.ImageryLayer(new C.OpenStreetMapImageryProvider({ url: 'https://tile.openstreetmap.org/' }));
  if (S.token) opts.terrain = C.Terrain.fromWorldTerrain();
  viewer = new C.Viewer('cesiumContainer', opts);
  scene = viewer.scene; camera = viewer.camera;
  scene.sun.show = false; scene.moon.show = false;
  // Boston street level is ~25 m *below* the WGS84 ellipsoid (geoid -27.8 m); the sky shader treats a camera
  // below the ellipsoid as underground and paints a black sky. Use a slightly smaller ellipsoid for the sky only.
  {
    const e = C.Ellipsoid.WGS84.radii, dz = 60;
    if (scene.skyAtmosphere) scene.skyAtmosphere.destroy();
    scene.skyAtmosphere = new C.SkyAtmosphere(new C.Ellipsoid(e.x - dz, e.y - dz, e.z - dz));
  }
  scene.globe.enableLighting = true;
  scene.globe.depthTestAgainstTerrain = !!S.token;
  scene.highDynamicRange = false;
  if (!S.token) {
    // no terrain without a token: draw a flat ground at typical Boston ground level instead of the ellipsoid
    scene.globe.show = false;
    viewer.entities.add({ rectangle: { coordinates: C.Rectangle.fromDegrees(-71.25, 42.25, -70.90, 42.45), height: GROUND_FALLBACK,
      material: C.Color.fromCssColorString('#3a3f47') } });
  }

  // timeline in Boston local time
  viewer.animation.viewModel.dateFormatter = (jd) => fmtDate.format(C.JulianDate.toDate(jd));
  viewer.animation.viewModel.timeFormatter = (jd) => fmtTime.format(C.JulianDate.toDate(jd));
  viewer.timeline.makeLabel = (jd) => fmtFull.format(C.JulianDate.toDate(jd));
  viewer.clock.clockRange = C.ClockRange.UNBOUNDED;
  viewer.clock.multiplier = 1;
  viewer.clock.shouldAnimate = false;

  meta = await (await fetch('data/tiles.json')).json();
  fetch('data/sky.json').then(r => r.json()).then(d => { sky = new Sky(d); }).catch(e => console.warn('sky data', e));
  const cen = C.Cartesian3.fromDegrees(meta.center.lon, meta.center.lat, meta.center.h);
  centerM = C.Transforms.eastNorthUpToFixedFrame(cen);
  centerMinv = C.Matrix4.inverse(centerM, new C.Matrix4());

  // sun & moon billboards
  const bbs = scene.primitives.add(new C.BillboardCollection());
  sunBB = bbs.add({ image: astro.sunImage(), position: cen, width: 40, height: 40 });
  moonBB = bbs.add({ image: astro.moonImage(0), position: cen, width: 40, height: 40 });

  // observer marker + sun/moon azimuth lines (map mode)
  viewer.entities.add({
    position: new C.CallbackPositionProperty(() => obsECEF(), false),
    point: { pixelSize: 11, color: C.Color.fromCssColorString('#3a6df0'), outlineColor: C.Color.WHITE, outlineWidth: 2, disableDepthTestDistance: Number.POSITIVE_INFINITY },
    label: { text: '📷 여기', font: '13px sans-serif', pixelOffset: new C.Cartesian2(0, -22), showBackground: true, disableDepthTestDistance: Number.POSITIVE_INFINITY },
    show: new C.CallbackProperty(() => S.mode === 'map', false),
  });
  const rayLine = (body, color) => viewer.entities.add({
    polyline: {
      positions: new C.CallbackProperty(() => {
        const h = astro.bodyHorizon(body, now(), astroObs());
        if (h.alt < -2) return [];
        const o = obsECEF();
        const d = azAltToEcefDir(h.az, 0);
        return [o, C.Cartesian3.add(o, C.Cartesian3.multiplyByScalar(d, 2500, new C.Cartesian3()), new C.Cartesian3())];
      }, false),
      width: 3, material: new C.PolylineDashMaterialProperty({ color }), clampToGround: false,
    },
    show: new C.CallbackProperty(() => S.mode === 'map', false),
  });
  // camera view wedge on the map (where the 1st-person view will look)
  viewer.entities.add({
    polyline: {
      positions: new C.CallbackProperty(() => {
        const o = obsECEF(); const hf = hfovDeg(); const L = 1200;
        const pt = (az) => C.Cartesian3.add(o, C.Cartesian3.multiplyByScalar(azAltToEcefDir(az, 0), L, new C.Cartesian3()), new C.Cartesian3());
        return [pt(S.fp.heading - hf / 2), o, pt(S.fp.heading + hf / 2)];
      }, false),
      width: 2, material: C.Color.WHITE.withAlpha(0.85),
    },
    show: new C.CallbackProperty(() => S.mode === 'map', false),
  });
  viewer.entities.add({
    polyline: {
      positions: new C.CallbackProperty(() => {
        const o = obsECEF();
        return [o, C.Cartesian3.add(o, C.Cartesian3.multiplyByScalar(azAltToEcefDir(S.fp.heading, 0), 1500, new C.Cartesian3()), new C.Cartesian3())];
      }, false),
      width: 2, material: new C.PolylineDashMaterialProperty({ color: C.Color.WHITE.withAlpha(0.6) }),
    },
    show: new C.CallbackProperty(() => S.mode === 'map', false),
  });
  rayLine('Sun', C.Color.fromCssColorString('#ffb547'));
  rayLine('Moon', C.Color.fromCssColorString('#9fb6ff'));

  readHash();
  setupUI();
  setTimeDate(S.initialTime || new Date());

  if (S.token) loadGoogle(); else { $('chkGoogle').checked = false; $('chkGoogle').disabled = true; $('chkCity').checked = true; }
  if ($('chkCity').checked) loadCityModels();
  await loadOcc();
  await placeObserver(S.obs.lat, S.obs.lon, true);
  if (S.startFp) enterFp(); else mapView(false);

  // world terrain arrives asynchronously: re-measure the ground under the observer when it does
  scene.terrainProviderChanged.addEventListener(() => placeObserver(S.obs.lat, S.obs.lon, true));
  scene.preRender.addEventListener(frame);
  setInterval(uiTick, 250);
  uiTick();
}

function status(msg, ms) {
  const el = $('status');
  el.textContent = msg; el.style.display = msg ? 'block' : 'none';
  if (ms) setTimeout(() => { if (el.textContent === msg) el.style.display = 'none'; }, ms);
}

async function loadGoogle() {
  try {
    status('구글 실사 3D 불러오는 중…');
    google = await C.createGooglePhotorealistic3DTileset();
    googleShader = new C.CustomShader({
      uniforms: { u_bright: { type: C.UniformType.FLOAT, value: 1.0 } },
      fragmentShaderText: `void fragmentMain(FragmentInput fsInput, inout czm_modelMaterial material) { material.diffuse *= u_bright; }`,
    });
    google.customShader = googleShader;
    scene.primitives.add(google);
    scene.globe.show = false;
    applyLayers();
    status('', 0);
  } catch (e) {
    console.error(e);
    status('구글 3D를 불러오지 못했어요. 토큰과 Asset Depot 추가 여부를 확인해주세요. (시 건물 모델로 표시)', 9000);
    google = null; $('chkGoogle').checked = false; $('chkCity').checked = true;
    loadCityModels(); applyLayers();
  }
}

let cityLoading = false, _cityShader = null;
function cityShader() {
  if (!_cityShader) _cityShader = new C.CustomShader({
    uniforms: { u_bright: { type: C.UniformType.FLOAT, value: 1.0 } },
    fragmentShaderText: `void fragmentMain(FragmentInput fsInput, inout czm_modelMaterial material) { material.diffuse *= u_bright; }`,
  });
  return _cityShader;
}
async function loadCityModels() {
  if (cityModels.length || cityLoading) { applyLayers(); return; }
  cityLoading = true;
  const cen = C.Cartesian3.fromDegrees(meta.center.lon, meta.center.lat, meta.center.h);
  const mm = C.Transforms.eastNorthUpToFixedFrame(cen);
  let n = 0;
  await Promise.all(meta.tiles.map(async (tl) => {
    try {
      const m = await C.Model.fromGltfAsync({ url: 'data/' + tl.file, modelMatrix: mm, forwardAxis: C.Axis.X, shadows: C.ShadowMode.ENABLED, customShader: cityShader() });
      m.show = $('chkCity').checked;
      scene.primitives.add(m); cityModels.push(m);
    } catch (e) { console.warn(tl.file, e); }
    status(`시 3D 건물 모델 불러오는 중 ${++n}/${meta.tiles.length}`);
  }));
  status('', 0);
  applyLayers();
}

async function loadOcc() {
  let n = 0;
  await Promise.all(meta.tiles.map(async (tl) => {
    const res = await fetch('data/' + tl.occ);
    let buf;
    const raw = await res.arrayBuffer();
    const u8 = new Uint8Array(raw);
    if (u8[0] === 0x1f && u8[1] === 0x8b) {
      const ds = new Blob([raw]).stream().pipeThrough(new DecompressionStream('gzip'));
      buf = await new Response(ds).arrayBuffer();
    } else buf = raw;   // already decompressed by the server
    occ.add(parseOcc(buf));
    status(`가림 계산용 건물 데이터 ${++n}/${meta.tiles.length}`);
  }));
  occ.build();
  status('', 0);
}

function applyLayers() {
  const g = $('chkGoogle').checked && google;
  if (google) google.show = !!g;
  const city = $('chkCity').checked;
  for (const m of cityModels) m.show = city;
  scene.globe.show = S.token ? !g : false;
  viewer.shadows = $('chkShadows').checked;
  if (scene.skyBox) scene.skyBox.show = $('chkSkybox').checked;
}

// ---------------- observer placement ----------------
function astroObs() { return astro.observer(S.obs.lat, S.obs.lon, obsH() - GEOID_N); }

// Find the surface (roof or ground) under lat/lon. Returns ellipsoid height.
async function surfaceHeight(lat, lon) {
  const top = toLocal(C.Cartesian3.fromDegrees(lon, lat, 800));
  const bot = toLocal(C.Cartesian3.fromDegrees(lon, lat, -100));
  const d = [bot.x - top.x, bot.y - top.y, bot.z - top.z];
  const hit = occ.raycast(arr(top), d, 0, 1, false);
  let ground = GROUND_FALLBACK;
  if (S.token && viewer.terrainProvider && !(viewer.terrainProvider instanceof C.EllipsoidTerrainProvider)) {
    try {
      const [c] = await C.sampleTerrainMostDetailed(viewer.terrainProvider, [C.Cartographic.fromDegrees(lon, lat)]);
      if (isFinite(c.height)) ground = c.height;
    } catch (e) { }
  }
  if (hit) {
    const p = fromLocal(...hit.p);
    const h = C.Cartographic.fromCartesian(p).height;
    if (h > ground - 0.5) return { h, roof: h - ground > 2.5 };
  }
  return { h: ground, roof: false };
}

async function placeObserver(lat, lon, keepAgl = true) {
  S.obs.lat = lat; S.obs.lon = lon;
  const s = await surfaceHeight(lat, lon);
  S.obs.base = s.h; S.obs.onRoof = s.roof;
  if (!keepAgl) S.obs.agl = 1.6;
  onObserverChanged();
}

function onObserverChanged() {
  S.skyline = null; S.paths = null; S.dayKey = '';
  $('inLat').value = S.obs.lat.toFixed(5); $('inLon').value = S.obs.lon.toFixed(5); $('inAgl').value = S.obs.agl;
  if (S.mode === 'fp') applyFpCamera();
  computeSkyline();
  writeHash();
}

let skyJob = 0;
function computeSkyline() {
  if (!occ.ready) return;
  const job = ++skyJob;
  const prof = new Float32Array(720);
  const at = obsECEF();
  const o = arr(toLocal(at));
  const M = C.Transforms.eastNorthUpToFixedFrame(at);
  let a = 0;
  const step = () => {
    if (job !== skyJob) return;
    const t0 = performance.now();
    while (a < 720 && performance.now() - t0 < 12) {
      const az = a * 0.5 * DEG;
      prof[a] = occ.horizonWith(o, (el) => {
        const e = el * DEG;
        const v = C.Matrix4.multiplyByPointAsVector(M, new C.Cartesian3(Math.sin(az) * Math.cos(e), Math.cos(az) * Math.cos(e), Math.sin(e)), new C.Cartesian3());
        return arr(dirToLocal(v));
      });
      a++;
    }
    if (a < 720) requestAnimationFrame(step);
    else { S.skyline = prof; S.vis = null; drawChart(); }
  };
  step();
}
function skylineAt(az) {
  if (!S.skyline) return -90;
  const x = ((az % 360) + 360) % 360 * 2;
  const i = Math.floor(x) % 720, j = (i + 1) % 720, f = x - Math.floor(x);
  return S.skyline[i] * (1 - f) + S.skyline[j] * f;
}

// ---------------- camera modes ----------------
function applyFpCamera() {
  camera.setView({ destination: obsECEF(), orientation: { heading: S.fp.heading * DEG, pitch: S.fp.pitch * DEG, roll: 0 } });
  camera.frustum.fov = S.fp.fov * DEG;
  camera.frustum.near = 0.3;
  $('inHeading').value = Math.round(S.fp.heading);
}
function enterFp() {
  S.mode = 'fp'; document.body.classList.add('fp');
  scene.screenSpaceCameraController.enableInputs = false;
  $('btnMode').textContent = '지도 시점으로';
  applyFpCamera(); writeHash();
}
function mapView(fly = true) {
  S.mode = 'map'; document.body.classList.remove('fp');
  scene.screenSpaceCameraController.enableInputs = true;
  camera.frustum.fov = 60 * DEG; camera.frustum.near = 1;
  $('btnMode').textContent = '1인칭 시점으로';
  const h = S.fp.heading * DEG;
  const back = 900, up = 650;
  const o = obsECEF();
  const M = C.Transforms.eastNorthUpToFixedFrame(o);
  const off = C.Matrix4.multiplyByPointAsVector(M, new C.Cartesian3(-Math.sin(h) * back, -Math.cos(h) * back, up), new C.Cartesian3());
  const dest = C.Cartesian3.add(o, off, new C.Cartesian3());
  const opt = { destination: dest, orientation: { heading: h, pitch: -33 * DEG, roll: 0 } };
  if (fly) camera.flyTo({ ...opt, duration: 1.2 }); else camera.setView(opt);
  writeHash();
}

function lookAt(body) {
  const h = astro.bodyHorizon(body, now(), astroObs());
  S.fp.heading = h.az; S.fp.pitch = Math.max(-30, Math.min(80, h.alt));
  if (S.mode !== 'fp') enterFp(); else applyFpCamera();
  writeHash();
}

// first-person mouse / touch controls
function setupFpControls() {
  const cv = scene.canvas;
  const ptrs = new Map(); let pinch0 = null;
  cv.addEventListener('pointerdown', (e) => {
    if (S.mode !== 'fp') return;
    ptrs.set(e.pointerId, { x: e.clientX, y: e.clientY, x0: e.clientX, y0: e.clientY }); cv.setPointerCapture(e.pointerId);
    document.body.classList.add('dragging');
    if (ptrs.size === 2) { const [a, b] = [...ptrs.values()]; pinch0 = { d: Math.hypot(a.x - b.x, a.y - b.y), fov: S.fp.fov }; }
  });
  cv.addEventListener('pointermove', (e) => {
    if (S.mode !== 'fp' || !ptrs.has(e.pointerId)) return;
    const p = ptrs.get(e.pointerId);
    if (ptrs.size === 1) {
      const vfov = 2 * Math.atan(Math.tan(S.fp.fov * DEG / 2) * Math.min(1, cv.clientHeight / cv.clientWidth)) / DEG;
      const degPx = vfov / cv.clientHeight;
      S.fp.heading = (S.fp.heading - (e.clientX - p.x) * degPx + 360) % 360;
      S.fp.pitch = Math.max(-89, Math.min(89, S.fp.pitch + (e.clientY - p.y) * degPx));
      applyFpCamera();
    }
    p.x = e.clientX; p.y = e.clientY;
    if (ptrs.size === 2 && pinch0) {
      const [a, b] = [...ptrs.values()];
      const d = Math.hypot(a.x - b.x, a.y - b.y);
      S.fp.fov = Math.max(3, Math.min(110, pinch0.fov * pinch0.d / d)); applyFpCamera();
    }
  });
  const up = (e) => {
    const p = ptrs.get(e.pointerId);
    if (p && e.type === 'pointerup' && ptrs.size === 1 && Math.hypot(e.clientX - p.x0, e.clientY - p.y0) < 4) {
      const r = cv.getBoundingClientRect(); showObjInfo(e.clientX - r.left, e.clientY - r.top);
    }
    ptrs.delete(e.pointerId); if (ptrs.size < 2) pinch0 = null; if (!ptrs.size) { document.body.classList.remove('dragging'); writeHash(); } };
  cv.addEventListener('pointerup', up); cv.addEventListener('pointercancel', up);
  cv.addEventListener('wheel', (e) => {
    if (S.mode !== 'fp') return;
    e.preventDefault();
    S.fp.fov = Math.max(3, Math.min(110, S.fp.fov * Math.exp(e.deltaY * 0.0012)));
    applyFpCamera(); writeHashSoon();
  }, { passive: false });
  window.addEventListener('keydown', (e) => {
    if (S.mode !== 'fp' || e.target.tagName === 'INPUT') return;
    const k = { ArrowLeft: [-2, 0], ArrowRight: [2, 0], ArrowUp: [0, 2], ArrowDown: [0, -2] }[e.key];
    if (k) { S.fp.heading = (S.fp.heading + k[0] + 360) % 360; S.fp.pitch = Math.max(-89, Math.min(89, S.fp.pitch + k[1])); applyFpCamera(); e.preventDefault(); }
    if (e.key === '+' || e.key === '=') { S.fp.fov = Math.max(3, S.fp.fov / 1.15); applyFpCamera(); }
    if (e.key === '-') { S.fp.fov = Math.min(110, S.fp.fov * 1.15); applyFpCamera(); }
  });
  // pick location on map
  const h = new C.ScreenSpaceEventHandler(cv);
  h.setInputAction(async (ev) => {
    if ((!S.picking && !S.aiming) || S.mode !== 'map') return;
    const ray = camera.getPickRay(ev.position);
    const o = toLocal(ray.origin), d = dirToLocal(ray.direction);
    let hit = occ.raycast(arr(o), arr(d), 0, 50000, false);
    let x, y;
    if (hit) {
      if (hit.n[2] > 0.5 || hit.n[2] < -0.5) { [x, y] = hit.p; }
      else { const l = Math.hypot(d.x, d.y) || 1; x = hit.p[0] - d.x / l * 1.5; y = hit.p[1] - d.y / l * 1.5; }
    } else {
      const gz = toLocal(C.Cartesian3.fromDegrees(meta.center.lon, meta.center.lat, GROUND_FALLBACK)).z;
      if (Math.abs(d.z) < 1e-6) return;
      const tt = (gz - o.z) / d.z; if (tt < 0) return;
      x = o.x + d.x * tt; y = o.y + d.y * tt;
    }
    if (S.aiming) {
      // aim the 1st-person camera at the clicked point (building surface or ground)
      const tgt = hit ? fromLocal(...hit.p) : fromLocal(x, y, toLocal(C.Cartesian3.fromDegrees(meta.center.lon, meta.center.lat, GROUND_FALLBACK)).z);
      const dir = C.Cartesian3.normalize(C.Cartesian3.subtract(tgt, obsECEF(), new C.Cartesian3()), new C.Cartesian3());
      const aa = ecefDirToAzAlt(dir);
      S.fp.heading = aa.az; S.fp.pitch = Math.max(-60, Math.min(85, aa.alt));
      setAiming(false);
      const dist = C.Cartesian3.distance(tgt, obsECEF());
      status(`방향 ${aa.az.toFixed(1)}°, 올려본 각 ${aa.alt.toFixed(1)}°, 거리 ${dist < 1000 ? dist.toFixed(0) + ' m' : (dist / 1000).toFixed(2) + ' km'}`, 4000);
      enterFp();
      return;
    }
    const c = C.Cartographic.fromCartesian(fromLocal(x, y, 0));
    S.picking = false; document.body.classList.remove('picking'); $('btnPick').classList.remove('active');
    await placeObserver(c.latitude / DEG, c.longitude / DEG, true);
    status(S.obs.onRoof ? '건물 옥상 위에 위치를 지정했어요' : '위치를 지정했어요', 2500);
  }, C.ScreenSpaceEventType.LEFT_CLICK);
}

// ---------------- per-frame ----------------
function frame() {
  const date = now();
  const ao = astroObs();
  const o = obsECEF();
  // true angular size in the current view (pixels per degree), min size so it stays findable when zoomed out
  const pxPerDeg = scene.canvas.clientHeight / (camera.frustum.fovy / DEG);
  const place = (bb, body, img) => {
    const h = astro.bodyHorizon(body, date, ao);
    if (h.alt < -1.5) { bb.show = false; return h; }
    const d = azAltToEcefDir(h.az, h.alt);
    bb.position = C.Cartesian3.add(o, C.Cartesian3.multiplyByScalar(d, SKY_DIST, new C.Cartesian3()), new C.Cartesian3());
    const size = Math.max(8, h.angDiam * pxPerDeg) * img;
    bb.width = size; bb.height = size; bb.show = true;
    return h;
  };
  const sun = place(sunBB, 'Sun', 3.0);  // image disc = 1/3 of billboard
  place(moonBB, 'Moon', 2.0);
  // moon phase image & limb orientation
  const mi = astro.moonInfo(date, ao);
  const key = Math.round(mi.phaseAngle);
  if (key !== moonPhaseKey) { moonBB.image = astro.moonImage(mi.phaseAngle); moonPhaseKey = key; }
  // align the image "up" with the local vertical on the sky at the moon, then rotate to the bright limb
  const md = azAltToEcefDir(mi.az, mi.alt);
  const upE = C.Cartesian3.normalize(o, new C.Cartesian3()); // approx local up
  const along = C.Cartesian3.multiplyByScalar(md, C.Cartesian3.dot(upE, md), new C.Cartesian3());
  const skyUp = C.Cartesian3.subtract(upE, along, new C.Cartesian3());
  if (C.Cartesian3.magnitude(skyUp) > 1e-6) { moonBB.alignedAxis = C.Cartesian3.normalize(skyUp, skyUp); moonBB.rotation = -mi.limb * DEG; }
  // darken Google tiles at night
  const bright = Math.max(0.16, Math.min(1, (sun.alt + 7) / 10));
  if (googleShader) googleShader.setUniform('u_bright', bright);
  if (_cityShader) _cityShader.setUniform('u_bright', bright);
  if (S.mode === 'fp') { camera.setView({ destination: o, orientation: { heading: S.fp.heading * DEG, pitch: S.fp.pitch * DEG, roll: 0 } }); }
  drawOverlay(date, ao);
}

// overlay: compass ticks and sun/moon day paths projected into the current view
function drawOverlay(date, ao) {
  const dpr = window.devicePixelRatio || 1;
  const w = ovl.clientWidth, h = ovl.clientHeight;
  if (ovl.width !== w * dpr || ovl.height !== h * dpr) { ovl.width = w * dpr; ovl.height = h * dpr; }
  const g = ovl.getContext('2d'); g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, w, h);
  if (S.mode !== 'fp' || !$('chkPaths').checked) return;
  const o = obsECEF();
  const toWin = C.SceneTransforms.worldToWindowCoordinates || C.SceneTransforms.wgs84ToWindowCoordinates;
  const camDir = camera.directionWC;
  const proj = (az, alt) => {
    const d = azAltToEcefDir(az, alt);
    if (C.Cartesian3.dot(d, camDir) < 0.05) return null;
    const p = C.Cartesian3.add(o, C.Cartesian3.multiplyByScalar(d, SKY_DIST, new C.Cartesian3()), new C.Cartesian3());
    return toWin(scene, p);
  };
  // horizon + compass
  g.lineWidth = 1; g.strokeStyle = 'rgba(255,255,255,0.35)'; g.fillStyle = 'rgba(255,255,255,0.85)';
  g.font = '12px sans-serif'; g.textAlign = 'center';
  g.beginPath(); let started = false;
  for (let az = 0; az <= 360; az += 2) {
    const p = proj(az, 0);
    if (!p) { started = false; continue; }
    if (!started) { g.moveTo(p.x, p.y); started = true; } else g.lineTo(p.x, p.y);
  }
  g.stroke();
  const names = { 0: 'N 북', 45: 'NE', 90: 'E 동', 135: 'SE', 180: 'S 남', 225: 'SW', 270: 'W 서', 315: 'NW' };
  for (let az = 0; az < 360; az += 10) {
    const p = proj(az, 0); if (!p) continue;
    const big = az % 45 === 0;
    g.beginPath(); g.moveTo(p.x, p.y - (big ? 10 : 5)); g.lineTo(p.x, p.y + (big ? 10 : 5)); g.stroke();
    g.fillText(names[az] || String(az), p.x, p.y + (big ? 24 : 18));
  }
  drawnObjs = [];
  if (sky && ($('chkStars').checked || $('chkCons').checked)) drawSky(g, proj, date, ao, w, h);
  // current sun / moon rings (dashed = hidden behind a building)
  for (const [body, color] of [['Sun', '#ffb547'], ['Moon', '#b9c8ff']]) {
    const q = astro.bodyHorizon(body, date, ao);
    if (q.alt < -1) continue;
    const p = proj(q.az, q.alt); if (!p) continue;
    const pxPerDeg = h / (2 * Math.atan(Math.tan(camera.frustum.fovy / 2)) / DEG);
    const rad = Math.max(14, q.angDiam * pxPerDeg * 0.5 + 9);
    const b = blocked(q.az, q.alt);
    g.strokeStyle = color; g.lineWidth = 1.5; g.setLineDash(b ? [4, 4] : []);
    g.beginPath(); g.arc(p.x, p.y, rad, 0, 7); g.stroke(); g.setLineDash([]);
    g.fillStyle = color; g.font = '11px sans-serif';
    g.fillText(`${body === 'Sun' ? '해' : '달'} ${q.alt.toFixed(1)}°${b ? ' (가려짐)' : ''}`, p.x, p.y - rad - 5);
  }
  // day paths
  if (!S.paths) return;
  const drawPath = (pts, color, label) => {
    g.strokeStyle = color; g.fillStyle = color; g.lineWidth = 2;
    g.beginPath(); let st = false;
    for (let k = 0; k < pts.length; k += 3) {
      const q = pts[k];
      if (q.alt < -2) { st = false; continue; }
      const p = proj(q.az, q.alt); if (!p) { st = false; continue; }
      if (!st) { g.moveTo(p.x, p.y); st = true; } else g.lineTo(p.x, p.y);
    }
    g.stroke();
    g.font = '11px sans-serif';
    for (const q of pts) {
      const tm = q.t;
      if (q.alt < -1 || tm.getMinutes() !== 0 || (tm.getTime() / 60000) % 60 !== 0) continue;
      const p = proj(q.az, q.alt); if (!p) continue;
      g.beginPath(); g.arc(p.x, p.y, 3, 0, 7); g.fill();
      g.fillText(fmtTime.format(tm).slice(0, 2) + '시', p.x, p.y - 7);
    }
  };
  drawPath(S.paths.sun, 'rgba(255,181,71,0.9)');
  drawPath(S.paths.moon, 'rgba(159,182,255,0.9)');
}

// stars, planets and constellations in the 1st-person overlay
function drawSky(g, proj, date, ao, w, h) {
  sky.update(date, ao);
  const sunAlt = astro.bodyHorizon('Sun', date, ao).alt;
  const dark = Math.max(0, Math.min(1, (-sunAlt - 1) / 11));     // 0 by day, 1 when fully dark
  const vis = (az, alt) => alt > -0.3 && alt > skylineAt(az) + 0.05;
  // quick view-cone test in the observer frame
  const hd = S.fp.heading * DEG, pt = S.fp.pitch * DEG;
  const f = [Math.sin(hd) * Math.cos(pt), Math.cos(hd) * Math.cos(pt), Math.sin(pt)];
  const asp = w / h, half = Math.atan(Math.tan(camera.frustum.fovy / 2) * Math.hypot(1, asp));
  const cosLim = Math.cos(Math.min(Math.PI / 2, half + 0.05));
  const inView = (az, alt) => { const a = az * DEG, e = alt * DEG; return Math.sin(a) * Math.cos(e) * f[0] + Math.cos(a) * Math.cos(e) * f[1] + Math.sin(e) * f[2] > cosLim; };
  const lineA = 0.18 + 0.32 * dark, starA = 0.35 + 0.65 * dark;
  if ($('chkCons').checked) {
    g.strokeStyle = `rgba(140,170,255,${lineA})`; g.lineWidth = 1;
    for (const seg of sky.lines) {
      let prev = null;
      for (const p of seg) {
        const q = vis(p.az, p.alt) && inView(p.az, p.alt) ? proj(p.az, p.alt) : null;
        if (q && prev) { g.beginPath(); g.moveTo(prev.x, prev.y); g.lineTo(q.x, q.y); g.stroke(); }
        prev = q;
      }
    }
    g.fillStyle = `rgba(160,185,255,${0.35 + 0.4 * dark})`; g.font = '12px sans-serif'; g.textAlign = 'center';
    for (const c of sky.cons) {
      if (!vis(c.az, c.alt) || !inView(c.az, c.alt)) continue;
      const q = proj(c.az, c.alt); if (q) g.fillText(c.ko, q.x, q.y);
    }
  }
  if (!$('chkStars').checked) return;
  const fov = S.fp.fov;
  const lim = Math.max(3.8, Math.min(5.6, 3.8 + 2.5 * Math.log10(60 / fov)));
  g.font = '11px sans-serif'; g.textAlign = 'left';
  for (const s of sky.stars) {
    if (s.mag > lim) break;
    if (!vis(s.az, s.alt) || !inView(s.az, s.alt)) continue;
    const q = proj(s.az, s.alt); if (!q) continue;
    const r = Math.max(0.7, (lim + 1.6 - s.mag) * 0.62);
    const [cr, cg, cb] = starColor(s.bv);
    const a = starA * Math.min(1, lim - s.mag + 0.7);
    g.fillStyle = `rgba(${cr | 0},${cg | 0},${cb | 0},${a})`;
    g.beginPath(); g.arc(q.x, q.y, r, 0, 7); g.fill();
    drawnObjs.push({ x: q.x, y: q.y, kind: 'star', o: s });
    if ((s.mag < 1.6 || (fov < 35 && s.mag < 2.6)) && (s.ko || s.en)) {
      g.fillStyle = `rgba(235,240,255,${0.45 + 0.5 * dark})`; g.fillText(s.ko || s.en, q.x + r + 3, q.y + 4);
    }
  }
  for (const p of sky.planets) {
    if (p.mag > 6 || !vis(p.az, p.alt) || !inView(p.az, p.alt)) continue;
    const q = proj(p.az, p.alt); if (!q) continue;
    const r = Math.max(2.2, (lim + 2 - p.mag) * 0.62);
    g.fillStyle = p.color; g.globalAlpha = Math.max(0.55, starA);
    g.beginPath(); g.arc(q.x, q.y, r, 0, 7); g.fill();
    g.strokeStyle = p.color; g.lineWidth = 1; g.beginPath(); g.arc(q.x, q.y, r + 4, 0, 7); g.stroke();
    g.globalAlpha = 1; g.fillStyle = '#ffe9b0'; g.font = 'bold 12px sans-serif';
    g.fillText(p.ko, q.x + r + 6, q.y + 4); g.font = '11px sans-serif';
    drawnObjs.push({ x: q.x, y: q.y, kind: 'planet', o: p });
  }
}

function showObjInfo(x, y) {
  const box = $('objInfo');
  let best = null, bd = 16;
  for (const d of drawnObjs) { const dd = Math.hypot(d.x - x, d.y - y); if (dd < bd) { bd = dd; best = d; } }
  if (!best) { box.classList.add('hidden'); return false; }
  const o = best.o;
  const b = blocked(o.az, o.alt);
  const conName = (abbr) => { const c = sky.cons.find(c => c.id === abbr); return c ? c.ko : abbr; };
  let html;
  if (best.kind === 'planet') html = `<b>${o.ko}</b> (${o.body})<br>행성 · 밝기 ${o.mag.toFixed(1)}등급`;
  else {
    const parts = o.desig.split(' '); const con = parts.length > 1 ? conName(parts[parts.length - 1]) : '';
    html = `<b>${o.ko || o.en || o.desig || '이름 없는 별'}</b>${o.en && o.ko ? ` (${o.en})` : ''}<br>${con ? con + ' ' + parts.slice(0, -1).join(' ') + ' · ' : ''}밝기 ${o.mag.toFixed(1)}등급`;
  }
  html += `<br>방위 ${o.az.toFixed(1)}° · 고도 ${o.alt.toFixed(1)}°${b ? ' · <span class="bad">가려짐</span>' : ''}`;
  box.innerHTML = html; box.classList.remove('hidden');
  box.style.left = Math.min(window.innerWidth - 200, x + 14) + 'px'; box.style.top = Math.max(10, y - 10) + 'px';
  clearTimeout(showObjInfo.t); showObjInfo.t = setTimeout(() => box.classList.add('hidden'), 6000);
  return true;
}

// ---------------- periodic UI ----------------
function uiTick() {
  if (!viewer) return;
  const date = now();
  const ao = astroObs();
  // day data
  const key = fmtDate.format(date) + '|' + S.obs.lat.toFixed(5) + S.obs.lon.toFixed(5) + obsH().toFixed(1);
  if (key !== S.dayKey) {
    S.dayKey = key;
    const mid = localMidnight(date);
    S.events = astro.dayEvents(mid, ao);
    S.paths = { start: mid, sun: astro.path('Sun', mid, ao, 24, 5), moon: astro.path('Moon', mid, ao, 24, 5) };
    S.vis = null;
    renderEvents();
  }
  if (!S.vis && S.skyline && S.paths) { S.vis = visibilityWindows(); renderVis(); }
  const sun = astro.bodyHorizon('Sun', date, ao);
  const moon = astro.moonInfo(date, ao);
  const sb = sun.alt > -1 ? blocked(sun.az, sun.alt) : null;
  const mb = moon.alt > -1 ? blocked(moon.az, moon.alt) : null;
  const visTxt = (alt, b) => alt <= -0.8 ? '<span class="small">지평선 아래</span>' : b === null ? '…' : b ? '<span class="bad">건물에 가려짐</span>' : '<span class="ok">보임</span>';
  $('skyNow').innerHTML = `
    <span class="k">시각</span><span>${fmtFull.format(date)}</span>
    <span class="k sun">☀️ 해</span><span>방위 ${sun.az.toFixed(1)}° · 고도 ${sun.alt.toFixed(1)}° · ${visTxt(sun.alt, sb)}</span>
    <span class="k moon">🌙 달</span><span>방위 ${moon.az.toFixed(1)}° · 고도 ${moon.alt.toFixed(1)}° · ${visTxt(moon.alt, mb)}</span>
    <span class="k">달 모양</span><span>${moon.name} · ${(moon.fraction * 100).toFixed(0)}% · 시직경 ${(moon.angDiam * 60).toFixed(1)}′</span>
    <span class="k">빛</span><span>${lightPhase(sun.alt)}</span>`;
  // inputs
  if (document.activeElement !== $('inDate')) $('inDate').value = fmtDate.format(date);
  if (document.activeElement !== $('inTime')) $('inTime').value = fmtTime.format(date).replace(/\s/g, '');
  const msl = obsH() - GEOID_N;
  $('heightInfo').textContent = `발밑: ${S.obs.onRoof ? '건물 옥상' : '지면'} · 눈높이 해발 ${msl.toFixed(1)} m (NAVD88)`;
  const asp = scene.canvas.clientWidth / scene.canvas.clientHeight;
  const hfov = asp >= 1 ? S.fp.fov : 2 * Math.atan(Math.tan(S.fp.fov * DEG / 2) * asp) / DEG;
  $('lensInfo').textContent = S.mode === 'fp' ? `화각 ${hfov.toFixed(1)}° ≈ 35mm 환산 ${(18 / Math.tan(hfov * DEG / 2)).toFixed(0)} mm (휠/핀치로 줌)` : '1인칭 시점에서 드래그로 둘러보고, 휠로 화각을 바꿔요';
  if (sky) {
    sky.update(date, ao);
    const list = sky.brightest(skylineAt, 6);
    const dir = (az) => ['북', '북동', '동', '남동', '남', '남서', '서', '북서'][Math.round(az / 45) % 8];
    $('brightNow').innerHTML = (sun.alt > -4 ? '아직 밝아서 별은 잘 안 보여요. 지금 떠 있는 밝은 천체:<br>' : '지금 보이는 밝은 천체 (건물 위):<br>') +
      (list.length ? list.map(o => `${o.planet ? '🪐' : '⭐'} <b>${o.name}</b> ${o.mag.toFixed(1)}등급 · ${dir(o.az)} ${o.alt.toFixed(0)}°`).join('<br>') : '없음');
  }
  $('ctrlHint').textContent = S.mode === 'fp'
    ? '드래그: 둘러보기 · 휠/핀치: 화각 · 방향키 · 별/행성을 클릭하면 정보'
    : '지도: 드래그 이동 · 휠 확대 · Ctrl+드래그(또는 휠 버튼 드래그) 회전·기울이기. 흰 부채꼴이 1인칭 시야예요.';
  for (const b of document.querySelectorAll('.speeds button')) b.classList.toggle('active', viewer.clock.shouldAnimate ? +b.dataset.speed === viewer.clock.multiplier : +b.dataset.speed === 0);
  drawChart();
}

function lightPhase(alt) {
  if (alt >= 6) return '낮';
  if (alt >= -4) return '<span class="sun">골든아워</span>';
  if (alt >= -6) return '<span class="moon">블루아워</span>';
  if (alt >= -12) return '항해 박명';
  if (alt >= -18) return '천문 박명';
  return '밤 (완전히 어두움)';
}

function renderEvents() {
  const e = S.events;
  $('dayEvents').innerHTML = `
    <span class="k">블루아워 (아침)</span><span>${t(e.blueAmStart)} – ${t(e.goldAmStart)}</span>
    <span class="k sun">일출</span><span>${t(e.sunrise)}</span>
    <span class="k">골든아워 (아침)</span><span>${t(e.goldAmStart)} – ${t(e.goldAmEnd)}</span>
    <span class="k">남중</span><span>${t(e.solarNoon)}</span>
    <span class="k">골든아워 (저녁)</span><span>${t(e.goldPmStart)} – ${t(e.goldPmEnd)}</span>
    <span class="k sun">일몰</span><span>${t(e.sunset)}</span>
    <span class="k">블루아워 (저녁)</span><span>${t(e.goldPmEnd)} – ${t(e.bluePmEnd)}</span>
    <span class="k">완전한 밤</span><span>${t(e.astroDusk)} 부터</span>
    <span class="k moon">월출 / 월몰</span><span>${t(e.moonrise)} / ${t(e.moonset)}</span>`;
}

// when is the sun/moon actually visible from here (above skyline) today?
function visibilityWindows() {
  const res = {};
  for (const body of ['sun', 'moon']) {
    const pts = S.paths[body];
    const wins = []; let cur = null;
    for (const q of pts) {
      const vis = q.alt > Math.max(-0.5, skylineAt(q.az));
      if (vis && !cur) cur = { a: q.t, b: q.t };
      if (vis) cur.b = q.t;
      if (!vis && cur) { wins.push(cur); cur = null; }
    }
    if (cur) wins.push(cur);
    res[body] = wins;
  }
  return res;
}
function renderVis() {
  const f = (w) => w.length ? w.map(x => `${t(x.a)}–${t(x.b)}`).join(', ') : '없음';
  $('visWindows').innerHTML = `이 자리에서 실제로 보이는 시간 (건물 고려, 5분 단위)<br>☀️ ${f(S.vis.sun)}<br>🌙 ${f(S.vis.moon)}`;
}

// ---------------- sky chart ----------------
const chart = $('chart');
const CH = { altMin: -5, altMax: 75 };
function chartXY(az, alt) {
  const w = chart.width, h = chart.height, padL = 26, padB = 18;
  const center = S.mode === 'fp' ? S.fp.heading : 180;
  let dx = ((az - center + 540) % 360) - 180;          // -180..180
  return [padL + (dx + 180) / 360 * (w - padL - 4), (h - padB) - (alt - CH.altMin) / (CH.altMax - CH.altMin) * (h - padB - 6)];
}
function drawChart() {
  if (!viewer || $('chartBox').classList.contains('collapsed')) return;
  const g = chart.getContext('2d'); const w = chart.width, h = chart.height;
  g.clearRect(0, 0, w, h);
  const sunNow = astro.bodyHorizon('Sun', now(), astroObs());
  const sky = sunNow.alt > 0 ? '#1d3d66' : sunNow.alt > -8 ? '#1b2440' : '#0b0f1c';
  g.fillStyle = sky; g.fillRect(0, 0, w, h);
  const center = S.mode === 'fp' ? S.fp.heading : 180;
  // grid
  g.strokeStyle = 'rgba(255,255,255,0.10)'; g.fillStyle = 'rgba(255,255,255,0.55)'; g.font = '10px sans-serif'; g.textAlign = 'center';
  for (let alt = 0; alt <= 70; alt += 10) { const [, y] = chartXY(0, alt); g.beginPath(); g.moveTo(26, y); g.lineTo(w, y); g.stroke(); g.textAlign = 'right'; g.fillText(alt + '°', 22, y + 3); }
  g.textAlign = 'center';
  const nm = { 0: 'N', 45: 'NE', 90: 'E', 135: 'SE', 180: 'S', 225: 'SW', 270: 'W', 315: 'NW' };
  for (let az = 0; az < 360; az += 15) {
    const [x] = chartXY(az, 0);
    g.beginPath(); g.moveTo(x, 6); g.lineTo(x, h - 18); g.stroke();
    if (az % 45 === 0) g.fillText(nm[az], x, h - 5);
  }
  // skyline
  if (S.skyline) {
    g.fillStyle = 'rgba(20,20,24,0.92)'; g.strokeStyle = 'rgba(200,205,220,0.6)';
    g.beginPath();
    const pts = [];
    for (let k = 0; k <= 720; k++) {
      const az = (center - 180 + k * 0.5);
      pts.push(chartXY(az, Math.max(CH.altMin, skylineAt(az))));
    }
    g.moveTo(pts[0][0], h - 18);
    for (const p of pts) g.lineTo(p[0], p[1]);
    g.lineTo(pts[pts.length - 1][0], h - 18); g.closePath(); g.fill(); g.stroke();
  } else { g.fillStyle = 'rgba(255,255,255,0.5)'; g.fillText(occ.ready ? '스카이라인 계산 중…' : '건물 데이터 불러오는 중…', w / 2, h / 2); }
  const [, y0] = chartXY(0, 0); g.strokeStyle = 'rgba(255,255,255,0.35)'; g.beginPath(); g.moveTo(26, y0); g.lineTo(w, y0); g.stroke();
  // paths
  const path = (pts, color) => {
    if (!pts) return;
    g.strokeStyle = color; g.fillStyle = color; g.lineWidth = 1.6;
    g.beginPath(); let prev = null;
    for (const q of pts) {
      if (q.alt < CH.altMin) { prev = null; continue; }
      const [x, y] = chartXY(q.az, q.alt);
      if (prev && Math.abs(x - prev[0]) < w / 3) g.lineTo(x, y); else g.moveTo(x, y);
      prev = [x, y];
    }
    g.stroke(); g.lineWidth = 1;
    for (const q of pts) {
      if (q.alt < 0 || q.t.getUTCMinutes() !== 0) continue;
      const [x, y] = chartXY(q.az, q.alt);
      g.beginPath(); g.arc(x, y, 2, 0, 7); g.fill();
      g.fillText(fmtTime.format(q.t).slice(0, 2), x, y - 5);
    }
  };
  if (S.paths) { path(S.paths.sun, 'rgba(255,181,71,0.95)'); path(S.paths.moon, 'rgba(159,182,255,0.95)'); }
  // current
  const ao = astroObs();
  for (const [body, color, r] of [['Sun', '#ffcf6b', 6], ['Moon', '#dfe6ff', 5]]) {
    const q = astro.bodyHorizon(body, now(), ao);
    if (q.alt < CH.altMin) continue;
    const [x, y] = chartXY(q.az, q.alt);
    g.fillStyle = color; g.strokeStyle = '#000'; g.beginPath(); g.arc(x, y, r, 0, 7); g.fill(); g.stroke();
  }
  // camera view box
  if (S.mode === 'fp') {
    const asp = scene.canvas.clientWidth / scene.canvas.clientHeight;
    const hf = asp >= 1 ? S.fp.fov : 2 * Math.atan(Math.tan(S.fp.fov * DEG / 2) * asp) / DEG;
    const vf = asp >= 1 ? 2 * Math.atan(Math.tan(S.fp.fov * DEG / 2) / asp) / DEG : S.fp.fov;
    const [x1, y1] = chartXY(S.fp.heading - hf / 2, S.fp.pitch + vf / 2);
    const [x2, y2] = chartXY(S.fp.heading + hf / 2, S.fp.pitch - vf / 2);
    g.strokeStyle = 'rgba(255,255,255,0.9)'; g.setLineDash([4, 3]); g.strokeRect(x1, y1, x2 - x1, y2 - y1); g.setLineDash([]);
  }
}
chart.addEventListener('click', (e) => {
  const r = chart.getBoundingClientRect();
  const x = (e.clientX - r.left) * chart.width / r.width, y = (e.clientY - r.top) * chart.height / r.height;
  const w = chart.width, h = chart.height, padL = 26, padB = 18;
  const center = S.mode === 'fp' ? S.fp.heading : 180;
  const az = (center - 180 + (x - padL) / (w - padL - 4) * 360 + 360) % 360;
  const alt = CH.altMin + ((h - padB) - y) / (h - padB - 6) * (CH.altMax - CH.altMin);
  S.fp.heading = az; S.fp.pitch = Math.max(-20, Math.min(80, alt));
  if (S.mode !== 'fp') enterFp(); else applyFpCamera();
  writeHashSoon();
});

// ---------------- time controls ----------------
function setTimeDate(d) { viewer.clock.currentTime = C.JulianDate.fromDate(d); zoomTimelineDay(d); }
function zoomTimelineDay(d) {
  const mid = localMidnight(d);
  viewer.timeline.zoomTo(C.JulianDate.fromDate(mid), C.JulianDate.fromDate(new Date(mid.getTime() + 864e5)));
}
function setFromInputs() {
  const dv = $('inDate').value, tv = $('inTime').value;
  if (!dv || !tv) return;
  const [y, m, d] = dv.split('-').map(Number); const [hh, mm] = tv.split(':').map(Number);
  setTimeDate(zonedToDate(y, m, d, hh, mm)); writeHashSoon();
}

// ---------------- UI wiring ----------------
function setupUI() {
  const sel = $('presets');
  PRESETS.forEach((p, i) => { const o = document.createElement('option'); o.value = i; o.textContent = p[0]; sel.appendChild(o); });
  sel.onchange = async () => {
    const p = PRESETS[+sel.value]; if (!p) return;
    S.obs.agl = p[3]; S.fp.heading = p[4]; S.fp.pitch = 5;
    await placeObserver(p[1], p[2], true);
    if (S.mode === 'map') mapView(true);
    sel.value = '';
  };
  $('btnMode').onclick = () => S.mode === 'fp' ? mapView(true) : enterFp();
  $('btnAim').onclick = () => {
    if (S.mode === 'fp') mapView(true);
    setPicking(false); setAiming(!S.aiming);
    if (S.aiming) status('지도에서 바라볼 대상(건물, 다리 등)을 클릭하세요', 4000);
  };
  $('btnPick').onclick = () => {
    if (S.mode === 'fp') mapView(true);
    setAiming(false);
    S.picking = !S.picking;
    document.body.classList.toggle('picking', S.picking); $('btnPick').classList.toggle('active', S.picking);
    if (S.picking) status('지도에서 서 있을 곳을 클릭하세요 (건물을 누르면 옥상 위)', 4000);
  };
  const latlon = async () => { const la = +$('inLat').value, lo = +$('inLon').value; if (isFinite(la) && isFinite(lo)) await placeObserver(la, lo, true); };
  $('inLat').onchange = latlon; $('inLon').onchange = latlon;
  $('inAgl').onchange = () => { S.obs.agl = +$('inAgl').value || 0; onObserverChanged(); };
  $('inHeading').onchange = () => { S.fp.heading = ((+$('inHeading').value % 360) + 360) % 360; if (S.mode === 'fp') applyFpCamera(); writeHashSoon(); };
  $('btnLookSun').onclick = () => lookAt('Sun');
  $('btnLookMoon').onclick = () => lookAt('Moon');
  $('inDate').onchange = setFromInputs; $('inTime').onchange = setFromInputs;
  for (const b of document.querySelectorAll('.speeds button')) b.onclick = () => {
    const s = +b.dataset.speed;
    if (s === 0) viewer.clock.shouldAnimate = false;
    else { viewer.clock.multiplier = s; viewer.clock.shouldAnimate = true; }
  };
  $('btnNow').onclick = () => { setTimeDate(new Date()); writeHashSoon(); };
  for (const b of document.querySelectorAll('.jumps button[data-jump]')) b.onclick = () => {
    const e = S.events && S.events[b.dataset.jump];
    if (e) { viewer.clock.shouldAnimate = false; setTimeDate(e); writeHashSoon(); }
    else status('오늘은 해당 이벤트가 없어요', 2500);
  };
  for (const id of ['chkGoogle', 'chkCity', 'chkShadows', 'chkSkybox']) $(id).onchange = () => { if (id === 'chkCity' && $(id).checked) loadCityModels(); applyLayers(); };
  $('btnSettings').onclick = () => $('tokenDlg').classList.remove('hidden');
  $('btnCopy').onclick = async () => { writeHash(); try { await navigator.clipboard.writeText(location.href); status('링크를 복사했어요', 2000); } catch (e) { status(location.href, 6000); } };
  $('btnCollapse').onclick = () => { $('panel').classList.toggle('collapsed'); $('btnCollapse').textContent = $('panel').classList.contains('collapsed') ? '+' : '–'; };
  $('btnChart').onclick = () => { $('chartBox').classList.toggle('collapsed'); $('btnChart').textContent = $('chartBox').classList.contains('collapsed') ? '+' : '–'; };
  setupFpControls();
}

function setAiming(v) { S.aiming = v; document.body.classList.toggle('picking', v || S.picking); $('btnAim').classList.toggle('active', v); }
function setPicking(v) { S.picking = v; document.body.classList.toggle('picking', v || S.aiming); $('btnPick').classList.toggle('active', v); }

// ---------------- URL hash (shareable scene) ----------------
function writeHash() {
  if (!viewer) return;
  const p = new URLSearchParams();
  p.set('ll', `${S.obs.lat.toFixed(5)},${S.obs.lon.toFixed(5)}`);
  p.set('agl', S.obs.agl);
  p.set('hd', S.fp.heading.toFixed(1)); p.set('pt', S.fp.pitch.toFixed(1)); p.set('fov', S.fp.fov.toFixed(1));
  p.set('t', now().toISOString().slice(0, 16) + 'Z');
  if (S.mode === 'fp') p.set('fp', '1');
  history.replaceState(null, '', '#' + p.toString());
}
let hashTimer = 0;
function writeHashSoon() { clearTimeout(hashTimer); hashTimer = setTimeout(writeHash, 400); }
function readHash() {
  const p = new URLSearchParams(location.hash.slice(1));
  if (p.get('ll')) { const [la, lo] = p.get('ll').split(',').map(Number); if (isFinite(la) && isFinite(lo)) { S.obs.lat = la; S.obs.lon = lo; } }
  if (p.get('agl')) S.obs.agl = +p.get('agl');
  if (p.get('hd')) S.fp.heading = +p.get('hd');
  if (p.get('pt')) S.fp.pitch = +p.get('pt');
  if (p.get('fov')) S.fp.fov = +p.get('fov');
  if (p.get('t')) { const d = new Date(p.get('t')); if (!isNaN(d)) S.initialTime = d; }
  S.startFp = p.get('fp') === '1';
}

// ---------------- token dialog & start ----------------
function tokenDialog() {
  const dlg = $('tokenDlg');
  $('tokenInput').value = S.token;
  $('tokenSave').onclick = () => { const v = $('tokenInput').value.trim(); if (!v) return; localStorage.setItem('ionToken', v); location.reload(); };
  $('tokenSkip').onclick = () => { localStorage.setItem('ionSkip', '1'); dlg.classList.add('hidden'); if (!viewer) init(); };
  $('tokenClear').onclick = () => { localStorage.removeItem('ionToken'); localStorage.removeItem('ionSkip'); location.reload(); };
  if (!S.token && !localStorage.getItem('ionSkip')) dlg.classList.remove('hidden');
  else init();
}
window.addEventListener('error', (e) => status('오류: ' + e.message, 8000));
tokenDialog();
window.SP = { S, get viewer() { return viewer; }, frame, drawOverlay, occ, get sunBB() { return sunBB; }, get moonBB() { return moonBB; } };
