// app.js — UI wiring: map, region drawing, settings, generation run, export.

import { Region, RegionSet, LineSampler, geojsonPolygons, formatArea } from './geo.js';
import { ROAD_CLASSES, HIGHWAY_CLASSES, OVERPASS_ENDPOINTS, highwayRegex, tileBBoxes } from './osm-core.js';
import { MODES, makeCandidateSource, runGenerator } from './generator.js';
import { createStreetViewLookup } from './streetview.js';
import { toMapJSON, parseMapJSON, downloadText } from './export.js';
import { loadGoogleMaps } from './maps-loader.js';

const AUTO_OSM_MAX_KM2 = 20000; // "Auto" road data: OSM below this area, coverage snap above
const TILE_DEG = { roads: 0.5, intersections: 0.5, highways: 3 };
const TILE_WARN = 40;
const COLOR = { region: '#0d9488', official: '#2563eb', unofficial: '#ea580c' };

const $ = (id) => document.getElementById(id);
const store = {
  get(k, d) {
    try { const v = localStorage.getItem(`lg.${k}`); return v == null ? d : JSON.parse(v); } catch { return d; }
  },
  set(k, v) {
    try { localStorage.setItem(`lg.${k}`, JSON.stringify(v)); } catch { /* quota / private mode */ }
  },
};

const S = {
  g: null, maps: null, map: null, lookup: null, coverage: null, info: null,
  regions: [], regionSeq: 0, version: 0, rsCache: null, osmCache: new Map(),
  pins: [], counts: { official: 0, unofficial: 0 },
  draw: null, run: null,
};

/* ================================================================ settings UI */

function buildControls() {
  const mode = store.get('mode', 'road');
  $('modeList').innerHTML = Object.entries(MODES)
    .map(([id, m]) => `<label class="mode"><input type="radio" name="mode" value="${id}"${id === mode ? ' checked' : ''}>
      <span><b>${m.label}</b><small>${m.hint}</small></span></label>`)
    .join('');

  const saved = store.get('roadClasses', null);
  $('roadClasses').innerHTML = ROAD_CLASSES
    .map((c) => `<label class="chip"><input type="checkbox" value="${c.id}"${(saved ? saved.includes(c.id) : c.on) ? ' checked' : ''}><span>${c.label}</span></label>`)
    .join('');

  for (const id of ['target', 'dupKm', 'radius', 'concurrency', 'roadSource', 'includeLinks',
    'outdoorOnly', 'headingMode', 'showCoverage', 'mapName', 'pinPanoId']) {
    const el = $(id);
    const v = store.get(`in.${id}`, null);
    if (v != null) { if (el.type === 'checkbox') el.checked = v; else el.value = v; }
    el.addEventListener('change', () => store.set(`in.${id}`, el.type === 'checkbox' ? el.checked : el.value));
  }

  $('modeList').addEventListener('change', () => { store.set('mode', currentMode()); updateModeUI(); });
  $('roadSource').addEventListener('change', updateModeUI);
  $('roadClasses').addEventListener('change', () =>
    store.set('roadClasses', [...document.querySelectorAll('#roadClasses input:checked')].map((i) => i.value)));
  $('showCoverage').addEventListener('change', (e) => S.coverage?.setMap(e.target.checked ? S.map : null));
  updateModeUI();
}

const currentMode = () => document.querySelector('input[name="mode"]:checked')?.value || 'road';

function readSettings() {
  const num = (id, d) => { const v = parseFloat($(id).value); return Number.isFinite(v) ? v : d; };
  return {
    mode: currentMode(),
    target: Math.max(1, Math.floor(num('target', 100))),
    dupMeters: Math.max(0, num('dupKm', 1)) * 1000,
    radius: $('radius').value.trim() === '' ? null : Math.max(1, num('radius', 50)),
    concurrency: Math.min(64, Math.max(1, Math.floor(num('concurrency', 20)))),
    roadSource: $('roadSource').value,
    roadClasses: [...document.querySelectorAll('#roadClasses input:checked')].map((i) => i.value),
    includeLinks: $('includeLinks').checked,
    outdoorOnly: $('outdoorOnly').checked,
    headingMode: $('headingMode').value,
  };
}

function effectiveRoadSource(mode, roadSource, rs) {
  if (mode !== 'road') return null;
  if (roadSource !== 'auto') return roadSource;
  return rs && rs.area / 1e6 > AUTO_OSM_MAX_KM2 ? 'snap' : 'osm';
}

function defaultRadius(mode, roadSource) {
  return roadSource === 'snap' ? MODES.road.snapRadius : MODES[mode].radius;
}

function updateModeUI() {
  const mode = currentMode();
  for (const el of document.querySelectorAll('.setting[data-modes]')) {
    el.hidden = !el.dataset.modes.split(' ').includes(mode);
  }
  const rs = S.regions.length ? getRegionSet() : null;
  const src = effectiveRoadSource(mode, $('roadSource').value, rs);
  // Road types only matter when OSM is actually used.
  if (mode === 'road' && src === 'snap') document.querySelector('.setting[data-modes="road intersection"]').hidden = true;
  $('radius').placeholder = `auto (${defaultRadius(mode, src)} m)`;
}

/* ===================================================================== boot */

async function boot() {
  const urlKey = new URLSearchParams(location.search).get('key');
  const key = urlKey || store.get('apiKey', '');
  if (!key) return showKeyOverlay();
  window.gm_authFailure = () =>
    showKeyOverlay('Google rejected this key. Enable "Maps JavaScript API" for it and allow this site in its referrer list.');
  try {
    await initMap(await loadGoogleMaps(key));
  } catch (err) {
    showKeyOverlay(err.message);
  }
}

function showKeyOverlay(err) {
  $('keyOverlay').hidden = false;
  $('keyError').hidden = !err;
  $('keyError').textContent = err || '';
  $('keyInput').value = store.get('apiKey', '');
  $('keyInput').focus();
}

$('keyForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const k = $('keyInput').value.trim();
  if (!k) return;
  store.set('apiKey', k);
  if (window.google?.maps) location.reload(); // the Maps API can only be loaded once per page
  else { $('keyOverlay').hidden = true; boot(); }
});
$('btnKey').addEventListener('click', () => showKeyOverlay());

async function initMap(g) {
  const [maps, sv] = await Promise.all([g.maps.importLibrary('maps'), g.maps.importLibrary('streetView')]);
  S.g = g;
  S.maps = maps;
  const view = store.get('view', { center: { lat: 20, lng: 0 }, zoom: 2 });
  S.map = new maps.Map($('map'), {
    ...view,
    gestureHandling: 'greedy',
    clickableIcons: false,
    fullscreenControl: false,
    streetViewControl: true,
    mapTypeControl: true,
  });
  S.lookup = createStreetViewLookup(sv);
  S.coverage = new sv.StreetViewCoverageLayer();
  if ($('showCoverage').checked) S.coverage.setMap(S.map);
  S.info = new maps.InfoWindow();

  S.map.data.setStyle((f) => ({
    icon: {
      path: g.maps.SymbolPath.CIRCLE,
      scale: 4.5,
      fillColor: f.getProperty('official') ? COLOR.official : COLOR.unofficial,
      fillOpacity: 1,
      strokeColor: '#ffffff',
      strokeWeight: 1.5,
    },
    zIndex: 10,
  }));
  S.map.data.addListener('click', onPinClick);
  S.map.addListener('click', (e) => S.draw && onDrawClick(e.latLng));
  S.map.addListener('mousemove', (e) => S.draw && onDrawMove(e.latLng));
  S.map.addListener('dblclick', () => S.draw?.type === 'poly' && finishPolygon());
  S.map.addListener('idle', () => {
    const c = S.map.getCenter();
    store.set('view', { center: { lat: c.lat(), lng: c.lng() }, zoom: S.map.getZoom() });
  });

  for (const r of store.get('regions', [])) addRegion(r.parts, { name: r.name, fit: false });
  for (const p of S.pins) if (!p.feature && !p.removed) p.feature = addFeature(p); // pins loaded before the map
}

/* ================================================================== regions */

const rectPath = (a, b) => [
  { lat: a.lat, lng: a.lng }, { lat: a.lat, lng: b.lng },
  { lat: b.lat, lng: b.lng }, { lat: b.lat, lng: a.lng },
];

/** parts: [polygon], polygon: [outerRing, ...holes], ring: [[lat,lng], ...] */
function addRegion(parts, { name, fit = true } = {}) {
  const verts = parts.reduce((a, p) => a + p.reduce((b, r) => b + r.length, 0), 0);
  const editable = parts.length === 1 && verts <= 300;
  const polys = parts.map((rings) => {
    const poly = new S.maps.Polygon({
      map: S.map,
      paths: rings.map((ring) => ring.map(([lat, lng]) => ({ lat, lng }))),
      editable,
      strokeColor: COLOR.region,
      strokeWeight: 2,
      fillColor: COLOR.region,
      fillOpacity: 0.08,
      zIndex: 1,
    });
    poly.addListener('click', (e) => S.draw && onDrawClick(e.latLng));
    poly.addListener('mousemove', (e) => S.draw && onDrawMove(e.latLng));
    if (editable) {
      poly.getPaths().forEach((path) =>
        ['set_at', 'insert_at', 'remove_at'].forEach((ev) => path.addListener(ev, regionsChanged)));
    }
    return poly;
  });
  const region = { id: ++S.regionSeq, name: name || `Region ${S.regionSeq}`, polys };
  S.regions.push(region);
  regionsChanged();
  if (fit) {
    const b = new S.g.maps.LatLngBounds();
    for (const p of parts) for (const [lat, lng] of p[0]) b.extend({ lat, lng });
    S.map.fitBounds(b, 40);
  }
}

function regionParts(r) {
  return r.polys.map((poly) =>
    poly.getPaths().getArray().map((path) => path.getArray().map((ll) => [ll.lat(), ll.lng()])));
}

function regionsChanged() {
  S.version++;
  S.rsCache = null;
  S.osmCache.clear();
  renderRegions();
  updateModeUI();
  store.set('regions', S.regions.map((r) => ({
    name: r.name,
    parts: regionParts(r).map((rings) => rings.map((ring) => ring.map(([a, b]) => [+a.toFixed(6), +b.toFixed(6)]))),
  })));
}

function getRegionSet() {
  if (!S.rsCache) {
    const all = [];
    for (const r of S.regions) {
      const parts = regionParts(r).map((rings) => new Region(rings));
      r.area = parts.reduce((a, p) => a + p.area, 0);
      all.push(...parts);
    }
    S.rsCache = new RegionSet(all);
  }
  return S.rsCache;
}

function renderRegions() {
  const rs = getRegionSet();
  const list = $('regionList');
  list.replaceChildren(...S.regions.map((r) => {
    const li = document.createElement('li');
    const name = document.createElement('span');
    name.className = 'name';
    name.textContent = r.name;
    const area = document.createElement('span');
    area.className = 'muted small';
    area.textContent = formatArea(r.area || 0);
    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'icon';
    del.title = 'Remove region';
    del.textContent = '✕';
    del.onclick = () => {
      r.polys.forEach((p) => p.setMap(null));
      S.regions = S.regions.filter((x) => x !== r);
      regionsChanged();
    };
    li.append(Object.assign(document.createElement('i'), { className: 'swatch' }), name, area, del);
    return li;
  }));
  $('regionSummary').textContent = S.regions.length
    ? `${S.regions.length} region${S.regions.length > 1 ? 's' : ''} · ${formatArea(rs.area)} total`
    : 'No region yet — draw one on the map or import a GeoJSON polygon.';
}

/* ================================================================== drawing */

function startDraw(type) {
  if (!S.map) return showKeyOverlay();
  cancelDraw();
  S.draw = { type, pts: [], shape: null };
  S.map.setOptions({ draggableCursor: 'crosshair', disableDoubleClickZoom: true });
  $('drawBar').hidden = false;
  $('drawUndo').hidden = $('drawFinish').hidden = type !== 'poly';
  updateDrawText();
}

function updateDrawText() {
  const d = S.draw;
  $('drawText').textContent = d.type === 'rect'
    ? (d.pts.length ? 'Click the opposite corner' : 'Click the first corner')
    : `Click to add points (${d.pts.length}) · double-click or Finish to close`;
}

function onDrawClick(ll) {
  const d = S.draw;
  const p = { lat: ll.lat(), lng: ll.lng() };
  if (d.type === 'rect') {
    if (!d.pts.length) {
      d.pts.push(p);
      d.shape = new S.maps.Polygon({
        map: S.map, paths: rectPath(p, p), clickable: false,
        strokeColor: COLOR.region, strokeWeight: 2, fillColor: COLOR.region, fillOpacity: 0.12,
      });
    } else {
      const path = rectPath(d.pts[0], p);
      cancelDraw();
      addRegion([[path.map((q) => [q.lat, q.lng])]], { name: `Rectangle ${S.regionSeq + 1}` });
      return;
    }
  } else {
    const last = d.pts[d.pts.length - 1];
    if (!last || last.lat !== p.lat || last.lng !== p.lng) d.pts.push(p); // dblclick = 2 identical clicks
    d.shape ||= new S.maps.Polyline({ map: S.map, clickable: false, strokeColor: COLOR.region, strokeWeight: 2 });
    d.shape.setPath([...d.pts]);
  }
  updateDrawText();
}

function onDrawMove(ll) {
  const d = S.draw;
  if (!d.pts.length || !d.shape) return;
  const p = { lat: ll.lat(), lng: ll.lng() };
  if (d.type === 'rect') d.shape.setPaths(rectPath(d.pts[0], p));
  else d.shape.setPath([...d.pts, p]);
}

function finishPolygon() {
  const d = S.draw;
  if (!d || d.type !== 'poly') return;
  if (d.pts.length < 3) return toast('A polygon needs at least 3 points.', 'error');
  const pts = d.pts.map((p) => [p.lat, p.lng]);
  cancelDraw();
  addRegion([[pts]], { name: `Polygon ${S.regionSeq + 1}` });
}

function cancelDraw() {
  if (!S.draw) return;
  S.draw.shape?.setMap(null);
  S.draw = null;
  S.map.setOptions({ draggableCursor: null, disableDoubleClickZoom: false });
  $('drawBar').hidden = true;
}

$('btnRect').onclick = () => startDraw('rect');
$('btnPoly').onclick = () => startDraw('poly');
$('drawFinish').onclick = finishPolygon;
$('drawCancel').onclick = cancelDraw;
$('drawUndo').onclick = () => {
  const d = S.draw;
  if (!d?.pts.length) return;
  d.pts.pop();
  d.shape?.setPath([...d.pts]);
  updateDrawText();
};
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') cancelDraw();
  if (e.key === 'Enter' && S.draw?.type === 'poly') finishPolygon();
});

$('btnView').onclick = () => {
  if (!S.map) return showKeyOverlay();
  const b = S.map.getBounds();
  const ne = b.getNorthEast(), sw = b.getSouthWest();
  if (sw.lng() > ne.lng()) return toast('This view crosses the antimeridian — draw a region instead.', 'error');
  const path = rectPath({ lat: sw.lat(), lng: sw.lng() }, { lat: ne.lat(), lng: ne.lng() });
  addRegion([[path.map((q) => [q.lat, q.lng])]], { name: 'Map view', fit: false });
};

$('fileGeo').addEventListener('change', async (e) => {
  const f = e.target.files[0];
  e.target.value = '';
  if (!f) return;
  if (!S.map) return showKeyOverlay();
  try {
    const polys = geojsonPolygons(JSON.parse(await f.text()));
    if (!polys.length) throw new Error('No Polygon or MultiPolygon found in this file.');
    addRegion(polys, { name: f.name.replace(/\.(geo)?json$/i, '') });
  } catch (err) {
    toast(err.message, 'error');
  }
});

/* ===================================================================== pins */

function addFeature(p) {
  if (!S.map) return null;
  return S.map.data.add({
    geometry: new S.g.maps.Data.Point({ lat: p.lat, lng: p.lng }),
    properties: { i: p.i, official: p.official },
  });
}

function addPins(pins) {
  for (const p of pins) {
    p.i = S.pins.length;
    S.pins.push(p);
    p.feature = addFeature(p);
    S.counts[p.official ? 'official' : 'unofficial']++;
  }
  scheduleBadge();
}

function removePin(p) {
  if (p.removed) return;
  p.removed = true;
  if (p.feature) S.map.data.remove(p.feature);
  S.counts[p.official ? 'official' : 'unofficial']--;
  scheduleBadge();
}

const activePins = () => S.pins.filter((p) => !p.removed);

let badgeQueued = false;
function scheduleBadge() {
  if (badgeQueued) return;
  badgeQueued = true;
  requestAnimationFrame(() => {
    badgeQueued = false;
    $('pinTotal').textContent = (S.counts.official + S.counts.unofficial).toLocaleString();
    $('pinOfficial').textContent = S.counts.official.toLocaleString();
    $('pinUnofficial').textContent = S.counts.unofficial.toLocaleString();
  });
}

function onPinClick(e) {
  if (S.draw) return onDrawClick(e.latLng);
  const p = S.pins[e.feature.getProperty('i')];
  if (!p) return;
  const el = document.createElement('div');
  el.className = 'pin-info';
  const title = document.createElement('b');
  title.textContent = `${p.official ? 'Official' : 'Unofficial'} · ${p.panoDate || 'date unknown'}`;
  const id = document.createElement('code');
  id.textContent = p.panoId || 'no pano id';
  const pos = document.createElement('div');
  pos.textContent = `${p.lat.toFixed(6)}, ${p.lng.toFixed(6)} · heading ${Math.round(p.heading || 0)}°`;
  const row = document.createElement('div');
  row.className = 'btn-row';
  const view = Object.assign(document.createElement('button'), { type: 'button', textContent: 'Street View' });
  view.onclick = () => {
    const sv = S.map.getStreetView();
    if (p.panoId) sv.setPano(p.panoId); else sv.setPosition({ lat: p.lat, lng: p.lng });
    sv.setPov({ heading: p.heading || 0, pitch: 0 });
    sv.setVisible(true);
  };
  const del = Object.assign(document.createElement('button'), { type: 'button', textContent: 'Delete', className: 'ghost' });
  del.onclick = () => { removePin(p); S.info.close(); };
  row.append(view, del);
  el.append(title, id, pos, row);
  S.info.setContent(el);
  S.info.setPosition(e.latLng);
  S.info.open({ map: S.map });
}

/* =============================================================== generation */

function runOsmWorker(msg, signal, onProgress) {
  return new Promise((resolve, reject) => {
    const w = new Worker(new URL('./osm-worker.js', import.meta.url), { type: 'module' });
    const abort = () => { w.terminate(); reject(new DOMException('Aborted', 'AbortError')); };
    signal.addEventListener('abort', abort, { once: true });
    const end = () => { signal.removeEventListener('abort', abort); w.terminate(); };
    w.onmessage = ({ data }) => {
      if (data.type === 'progress') return onProgress(data);
      end();
      if (data.type === 'done') resolve(data); else reject(new Error(`OpenStreetMap download failed: ${data.message}`));
    };
    w.onerror = (e) => { end(); reject(new Error(e.message || 'OSM worker failed')); };
    w.postMessage(msg);
  });
}

async function getOsmData(rs, mode, cfg, signal) {
  const kind = MODES[mode].osm; // roads | intersections | highways
  const classes = mode === 'highway' ? HIGHWAY_CLASSES : cfg.roadClasses;
  const regex = highwayRegex(classes, mode === 'highway' ? cfg.includeLinks : true);
  const key = `${S.version}|${kind}|${regex}`;
  if (S.osmCache.has(key)) return S.osmCache.get(key);

  const tileDeg = TILE_DEG[kind];
  const nTiles = tileBBoxes(rs, tileDeg).length;
  if (nTiles > TILE_WARN) {
    const tip = mode === 'road' ? '\n\nTip: "Coverage snap" road data needs no download.' : '';
    if (!confirm(`This region needs ${nTiles} OpenStreetMap requests and may take several minutes. Continue?${tip}`)) {
      throw new DOMException('Aborted', 'AbortError');
    }
  }
  setStatus(`Downloading OpenStreetMap roads… 0/${nTiles} tiles`);
  const res = await runOsmWorker(
    {
      regions: rs.toTransfer(), regex, tileDeg, endpoints: OVERPASS_ENDPOINTS,
      wantSegments: kind !== 'intersections', wantIntersections: kind === 'intersections',
    },
    signal,
    (p) => setStatus(`Downloading OpenStreetMap roads… ${p.done}/${p.total} tiles · ${p.ways.toLocaleString()} roads`),
  );
  const out = {
    sampler: res.segments.length ? new LineSampler(res.segments, res.cum) : null,
    intersections: res.intersections,
  };
  S.osmCache.set(key, out);
  return out;
}

async function generate() {
  if (S.run) return;
  if (!S.map) return showKeyOverlay();
  cancelDraw();
  const rs = getRegionSet();
  if (!rs.regions.length) return toast('Draw or import a region first.', 'error');
  const cfg = readSettings();
  const mode = cfg.mode;
  const m = MODES[mode];
  const roadSource = effectiveRoadSource(mode, cfg.roadSource, rs);
  const useOsm = Boolean(m.osm) && roadSource !== 'snap';

  const ctrl = new AbortController();
  S.run = ctrl;
  setRunning(true);
  try {
    let osm = {};
    if (useOsm) {
      if (mode !== 'highway' && !cfg.roadClasses.length) throw new Error('Select at least one road type.');
      osm = await getOsmData(rs, mode, cfg, ctrl.signal);
    }
    const next = makeCandidateSource(useOsm ? mode : 'area', {
      regionSet: rs, sampler: osm.sampler, intersections: osm.intersections,
    });
    setStatus('Searching Street View…');
    const stats = await runGenerator({
      next,
      lookup: S.lookup,
      regionSet: rs,
      target: cfg.target,
      dupMeters: cfg.dupMeters,
      radius: cfg.radius ?? defaultRadius(mode, roadSource),
      concurrency: cfg.concurrency,
      accept: m.accept,
      officialOnly: m.officialOnly,
      outdoorOnly: !m.officialOnly && cfg.outdoorOnly,
      existing: activePins(),
      headingMode: cfg.headingMode,
      signal: ctrl.signal,
      onPin: (p) => addPins([p]),
      onProgress: scheduleStats,
    });
    renderStats(stats);
    setStatus(`Done — ${stats.found.toLocaleString()} new pins in ${(stats.elapsed / 1000).toFixed(1)} s (${stats.reason}).`);
  } catch (err) {
    if (err.name === 'AbortError') setStatus('Stopped.');
    else { setStatus(err.message); toast(err.message, 'error'); console.error(err); }
  } finally {
    S.run = null;
    setRunning(false);
  }
}

let statsQueued = null;
function scheduleStats(s) {
  if (statsQueued) { statsQueued = s; return; }
  statsQueued = s;
  requestAnimationFrame(() => { renderStats(statsQueued); statsQueued = null; });
}

function renderStats(s) {
  const secs = Math.max(0.001, (Date.now() - s.started) / 1000);
  const rows = [
    ['Found', `${s.found.toLocaleString()} / ${s.target.toLocaleString()}`],
    ['Street View calls', s.calls],
    ['Coverage hits', s.hits],
    ['No coverage', s.noCoverage],
    ['Duplicates skipped', s.dupSkipped],
  ];
  if (s.wrongType) rows.push(['Wrong type', s.wrongType]);
  if (s.outside) rows.push(['Outside region', s.outside]);
  if (s.errors) rows.push(['Errors', s.errors]);
  rows.push(['Speed', `${(s.found / secs).toFixed(1)} pins/s`]);
  $('stats').innerHTML = rows
    .map(([k, v]) => `<dt>${k}</dt><dd>${typeof v === 'number' ? v.toLocaleString() : v}</dd>`)
    .join('');
  $('progressBar').style.width = `${Math.min(100, (100 * s.found) / s.target)}%`;
}

function setRunning(on) {
  $('btnGenerate').disabled = on;
  $('btnStop').disabled = !on;
  document.body.classList.toggle('running', on);
}

const setStatus = (t) => { $('status').textContent = t; };

$('btnGenerate').onclick = generate;
$('btnStop').onclick = () => S.run?.abort();

/* =================================================================== export */

const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'locations';

$('btnExport').onclick = () => {
  const pins = activePins();
  if (!pins.length) return toast('No pins to export yet.', 'error');
  const name = $('mapName').value.trim() || 'Generated Locations';
  downloadText(`${slug(name)}.json`, toMapJSON(name, pins, { pinPanoId: $('pinPanoId').checked }));
};

$('fileMap').addEventListener('change', async (e) => {
  const f = e.target.files[0];
  e.target.value = '';
  if (!f) return;
  try {
    const { pins } = parseMapJSON(await f.text());
    addPins(pins);
    toast(`Loaded ${pins.length.toLocaleString()} pins from ${f.name}.`);
  } catch (err) {
    toast(`Could not read ${f.name}: ${err.message}`, 'error');
  }
});

$('btnClearPins').onclick = () => {
  const n = activePins().length;
  if (!n || !confirm(`Remove all ${n.toLocaleString()} pins?`)) return;
  if (S.map) {
    const features = [];
    S.map.data.forEach((f) => features.push(f));
    features.forEach((f) => S.map.data.remove(f));
  }
  S.pins = [];
  S.counts = { official: 0, unofficial: 0 };
  scheduleBadge();
};

/* ==================================================================== toast */

let toastTimer;
function toast(msg, kind = 'info') {
  const t = $('toast');
  t.textContent = msg;
  t.className = `toast ${kind}`;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 4500);
}

buildControls();
boot();
