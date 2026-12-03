// app.js — UI wiring: map, regions, settings, generation runs, export.

import {
  Region, RegionSet, LineSampler, geojsonFeatures, regionsToGeoJSON, circleRing, haversine, formatArea,
} from './geo.js';
import { ROAD_CLASSES, HIGHWAY_CLASSES, OVERPASS_ENDPOINTS, highwayRegex, tileBBoxes } from './osm-core.js';
import { MODES, makeCandidateSource, runGenerator } from './generator.js';
import { createStreetView } from './streetview.js';
import { makeDateFilter } from './dates.js';
import { toMapJSON, parseMapJSON, downloadText } from './export.js';
import {
  parseMapsLink, lookupBoundaries, findNamedNearby, fetchBoundaryParts, viewRect, nameScore, levelHint, sortOptions,
} from './boundary.js';
import { createThaiData, LEVEL_NAME as THAI_LEVEL, regionName as thaiRegionName } from './thai.js';
import { createPinLayer } from './pin-layer.js';
import { openTileCache } from './tile-cache.js';
import { loadGoogleMaps } from './maps-loader.js';

const COUNTRY_URL =
  'https://cdn.jsdelivr.net/gh/nvkelso/natural-earth-vector@v5.1.2/geojson/ne_50m_admin_0_countries.geojson';
// Road-data tiles: fixed grid squares (~27 km for roads), saved on the device and reused.
const TILE_DEG = { roads: 0.25, intersections: 0.25, highways: 3 };
const TILE_WARN = 60; // ask before downloading more than this many tiles that aren't saved yet
const COLOR = {
  include: '#0d9488', exclude: '#dc2626', disabled: '#94a3b8', official: '#2563eb', unofficial: '#ea580c',
};
const PERSIST = [
  'distribution', 'target', 'dupKm', 'radius', 'concurrency', 'dateMode', 'dateFrom', 'dateTo', 'dateHistory',
  'roadSource', 'osmMaxKm2', 'groupRoundabouts', 'mergeMeters', 'includeLinks', 'outdoorOnly', 'headingMode',
  'showCoverage', 'mapName', 'pinPanoId',
];

const $ = (id) => document.getElementById(id);
const store = {
  get(k, d) {
    try { const v = localStorage.getItem(`lg.${k}`); return v == null ? d : JSON.parse(v); } catch { return d; }
  },
  set(k, v) {
    try { localStorage.setItem(`lg.${k}`, JSON.stringify(v)); return true; } catch { return false; }
  },
};

function el(tag, props = {}, children = []) {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...children);
  return e;
}
const button = (text, className, title, onclick) => el('button', { type: 'button', textContent: text, className, title, onclick });
const fmtDist = (m) => (m < 1000 ? `${Math.round(m)} m` : `${(m / 1000).toFixed(m < 10000 ? 1 : 0)} km`);

const S = {
  g: null, maps: null, map: null, sv: null, coverage: null, info: null,
  regions: [], regionSeq: 0, rsCache: null,
  osmCache: new Map(), worker: null, workerSeq: 0, downloaded: new Set(),
  pins: [], counts: { official: 0, unofficial: 0 },
  draw: null, run: null, countries: null, countryPick: new Set(), warnedStorage: false,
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

  for (const id of PERSIST) {
    const input = $(id);
    const v = store.get(`in.${id}`, null);
    if (v != null) { if (input.type === 'checkbox') input.checked = v; else input.value = v; }
    input.addEventListener('change', () => store.set(`in.${id}`, input.type === 'checkbox' ? input.checked : input.value));
  }

  $('modeList').addEventListener('change', () => { store.set('mode', currentMode()); updateUI(); });
  for (const id of ['roadSource', 'osmMaxKm2', 'dateMode', 'distribution']) $(id).addEventListener('change', updateUI);
  $('target').addEventListener('change', renderRegions);
  $('roadClasses').addEventListener('change', () =>
    store.set('roadClasses', [...document.querySelectorAll('#roadClasses input:checked')].map((i) => i.value)));
  $('showCoverage').addEventListener('change', (e) => S.coverage?.setMap(e.target.checked ? S.map : null));
  updateUI();
}

const currentMode = () => document.querySelector('input[name="mode"]:checked')?.value || 'road';
const numOf = (id, d) => { const v = parseFloat($(id).value); return Number.isFinite(v) ? v : d; };

function readSettings() {
  return {
    mode: currentMode(),
    distribution: $('distribution').value,
    target: Math.max(1, Math.floor(numOf('target', 100))),
    dupMeters: Math.max(0, numOf('dupKm', 1)) * 1000,
    radius: $('radius').value.trim() === '' ? null : Math.max(1, numOf('radius', 50)),
    concurrency: Math.min(64, Math.max(1, Math.floor(numOf('concurrency', 20)))),
    dateMode: $('dateMode').value,
    dateFrom: $('dateFrom').value,
    dateTo: $('dateTo').value,
    dateHistory: $('dateHistory').checked,
    roadSource: $('roadSource').value,
    osmMaxKm2: Math.max(0, numOf('osmMaxKm2', 20000)),
    roadClasses: [...document.querySelectorAll('#roadClasses input:checked')].map((i) => i.value),
    includeLinks: $('includeLinks').checked,
    groupRoundabouts: $('groupRoundabouts').checked,
    mergeMeters: Math.min(300, Math.max(0, numOf('mergeMeters', 50))),
    outdoorOnly: $('outdoorOnly').checked,
    headingMode: $('headingMode').value,
  };
}

function effectiveRoadSource(mode, roadSource, rs, maxKm2) {
  if (mode !== 'road') return null;
  if (roadSource !== 'auto') return roadSource;
  return rs && rs.area / 1e6 > maxKm2 ? 'snap' : 'osm';
}

const defaultRadius = (mode, roadSource) => (roadSource === 'snap' ? MODES.road.snapRadius : MODES[mode].radius);

function updateUI() {
  const mode = currentMode();
  for (const e of document.querySelectorAll('[data-modes]')) e.hidden = !e.dataset.modes.split(' ').includes(mode);
  const dm = $('dateMode').value;
  for (const e of document.querySelectorAll('[data-date]')) e.hidden = !e.dataset.date.split(' ').includes(dm);
  $('osmMaxRow').hidden = $('roadSource').value !== 'auto';
  const rs = includeRegions().length ? fullSet().rs : null;
  const src = effectiveRoadSource(mode, $('roadSource').value, rs, numOf('osmMaxKm2', 20000));
  if (mode === 'road' && src === 'snap') $('roadTypesRow').hidden = true; // road types only matter for OSM
  $('radius').placeholder = `auto (${defaultRadius(mode, src)} m)`;
  $('btnPrefetch').hidden = !MODES[mode].osm || src === 'snap';
  const per = $('distribution').value === 'per-region';
  $('targetLabel').textContent = per ? 'Pins per region (default)' : 'Pins to generate';
  document.body.classList.toggle('per-region', per);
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
  $('mapIdInput').value = store.get('mapId', '');
  $('keyInput').focus();
}

$('keyForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const k = $('keyInput').value.trim();
  if (!k) return;
  store.set('apiKey', k);
  store.set('mapId', $('mapIdInput').value.trim());
  if (window.google?.maps) location.reload(); // the Maps API can only be loaded once per page
  else { $('keyOverlay').hidden = true; boot(); }
});
$('btnKey').addEventListener('click', () => showKeyOverlay());

const tileCache = openTileCache();
async function updateSavedRoads() {
  const s = await tileCache?.stats().catch(() => null);
  $('clearRoadsWrap').hidden = !s || !s.tiles;
  if (s?.tiles) $('btnClearRoads').textContent = `Clear saved roads (${s.tiles} tiles, ${(s.bytes / 1e6).toFixed(1)} MB)`;
}
$('btnClearRoads').addEventListener('click', async () => {
  if (!confirm('Delete the OpenStreetMap road tiles saved on this device? They will be downloaded again when needed.')) return;
  await tileCache?.clear().catch(() => {});
  S.worker?.terminate(); // its in-memory copy too
  S.worker = null;
  S.downloaded.clear();
  S.osmCache.clear();
  updateSavedRoads();
  toast('Saved road data cleared.');
});
updateSavedRoads();

async function initMap(g) {
  const [maps, sv] = await Promise.all([g.maps.importLibrary('maps'), g.maps.importLibrary('streetView')]);
  S.g = g;
  S.maps = maps;
  const view = store.get('view', { center: { lat: 20, lng: 0 }, zoom: 2 });
  // With a Map ID: vector rendering + fractional zoom. Tilt and rotation stay locked —
  // the pin layer draws a flat, north-up view.
  const mapId = new URLSearchParams(location.search).get('mapId') || store.get('mapId', '');
  const vector = mapId ? {
    mapId,
    renderingType: g.maps.RenderingType?.VECTOR ?? 'VECTOR',
    isFractionalZoomEnabled: true,
    tilt: 0,
    heading: 0,
    tiltInteractionEnabled: false,
    headingInteractionEnabled: false,
    rotateControl: false,
  } : {};
  S.map = new maps.Map($('map'), {
    ...view,
    gestureHandling: 'greedy',
    clickableIcons: false,
    fullscreenControl: false,
    streetViewControl: true,
    mapTypeControl: true,
    ...vector,
  });
  S.sv = createStreetView(sv);
  S.coverage = new sv.StreetViewCoverageLayer();
  if ($('showCoverage').checked) S.coverage.setMap(S.map);
  S.info = new maps.InfoWindow();

  // All pins live on one canvas overlay (one marker per pin froze the page at a few thousand pins).
  S.pinLayer = createPinLayer(g.maps, S.map, { colors: COLOR, mode: store.get('viewMode', 'pins') });
  setViewMode(store.get('viewMode', 'pins'));
  S.map.addListener('click', (e) => (S.draw ? onDrawClick(e.latLng) : openPinAt(e.latLng)));
  S.map.addListener('mousemove', (e) => S.draw && onDrawMove(e.latLng));
  S.map.addListener('dblclick', () => S.draw?.type === 'poly' && finishPolygon());
  S.map.addListener('idle', () => {
    const c = S.map.getCenter();
    store.set('view', { center: { lat: c.lat(), lng: c.lng() }, zoom: S.map.getZoom() });
  });

  for (const r of store.get('regions', [])) {
    addRegion(r.parts, { name: r.name, kind: r.kind, enabled: r.enabled !== false, count: r.count ?? null, fit: false, save: false });
  }
  regionsChanged();
  S.pinLayer.add(activePins()); // pins loaded before the map
}

/* ================================================================== regions */

const rectPath = (a, b) => [
  { lat: a.lat, lng: a.lng }, { lat: a.lat, lng: b.lng },
  { lat: b.lat, lng: b.lng }, { lat: b.lat, lng: a.lng },
];
const toLatLngs = (ring) => ring.map(([lat, lng]) => ({ lat, lng }));

function regionStyle(r) {
  const c = r.enabled ? COLOR[r.kind] : COLOR.disabled;
  return {
    strokeColor: c,
    fillColor: c,
    strokeOpacity: r.enabled ? 0.9 : 0.5,
    strokeWeight: r.editing ? 3 : 2,
    fillOpacity: !r.enabled ? 0.03 : r.kind === 'exclude' ? 0.2 : 0.08,
    zIndex: r.kind === 'exclude' ? 2 : 1,
  };
}

/** parts: [polygon], polygon: [outerRing, ...holes], ring: [[lat,lng], ...] */
function addRegion(parts, { name, kind = 'include', enabled = true, count = null, fit = true, save = true } = {}) {
  const r = {
    id: ++S.regionSeq, name: name || `Region ${S.regionSeq}`, kind, enabled, count,
    editing: false, version: 0, polys: [], geo: null, area: 0,
  };
  r.polys = parts.map((rings) => {
    const poly = new S.maps.Polygon({ map: S.map, paths: rings.map(toLatLngs), editable: false, ...regionStyle(r) });
    poly.addListener('click', (e) => (S.draw ? onDrawClick(e.latLng) : openPinAt(e.latLng)));
    poly.addListener('mousemove', (e) => S.draw && onDrawMove(e.latLng));
    poly.getPaths().forEach((path) =>
      ['set_at', 'insert_at', 'remove_at'].forEach((ev) => path.addListener(ev, () => r.editing && regionEdited(r))));
    return poly;
  });
  S.regions.push(r);
  if (save) regionsChanged();
  if (fit) fitRegions([r]);
  return r;
}

function regionParts(r) {
  return r.polys.map((poly) =>
    poly.getPaths().getArray().map((path) => path.getArray().map((ll) => [ll.lat(), ll.lng()])));
}

function regionGeo(r) {
  if (!r.geo) {
    r.geo = regionParts(r).map((rings) => new Region(rings));
    r.area = r.geo.reduce((a, p) => a + p.area, 0);
    r.vertices = r.geo.reduce((a, p) => a + p.vertexCount, 0);
  }
  return r.geo;
}

const includeRegions = () => S.regions.filter((r) => r.enabled && r.kind === 'include');

/** RegionSet for some include regions minus every enabled exclude region, plus a cache signature. */
function buildSet(incs) {
  const exc = S.regions.filter((r) => r.enabled && r.kind === 'exclude');
  const rs = new RegionSet(incs.flatMap(regionGeo), exc.flatMap(regionGeo));
  const sig = `${incs.map((r) => `${r.id}.${r.version}`).join(',')}|${exc.map((r) => `${r.id}.${r.version}`).join(',')}`;
  return { rs, sig };
}

function fullSet() {
  if (!S.rsCache) S.rsCache = buildSet(includeRegions());
  return S.rsCache;
}

function regionEdited(r) {
  r.version++;
  r.geo = null;
  regionsChanged();
}

function regionsChanged() {
  S.rsCache = null;
  renderRegions();
  updateUI();
  saveRegions();
}

function saveRegions() {
  const ok = store.set('regions', S.regions.map((r) => ({
    name: r.name, kind: r.kind, enabled: r.enabled, count: r.count,
    parts: regionParts(r).map((rings) => rings.map((ring) => ring.map(([a, b]) => [+a.toFixed(5), +b.toFixed(5)]))),
  })));
  if (!ok && !S.warnedStorage) {
    S.warnedStorage = true;
    toast('Regions are too large to remember in this browser — use "Save regions" to keep them.', 'error');
  }
}

function restyle(r) {
  for (const p of r.polys) p.setOptions(regionStyle(r));
}

function removeRegion(r) {
  r.polys.forEach((p) => p.setMap(null));
  S.regions = S.regions.filter((x) => x !== r);
  regionsChanged();
}

function toggleEdit(r) {
  if (!r.editing && r.vertices > 2000 &&
      !confirm(`"${r.name}" has ${r.vertices.toLocaleString()} points. Editing that many can be slow. Continue?`)) return;
  r.editing = !r.editing;
  r.polys.forEach((p) => p.setEditable(r.editing));
  restyle(r);
  renderRegions();
}

function fitRegions(list) {
  const b = new S.g.maps.LatLngBounds();
  for (const r of list) for (const g of regionGeo(r)) { b.extend({ lat: g.bbox.s, lng: g.bbox.w }); b.extend({ lat: g.bbox.n, lng: g.bbox.e }); }
  if (!b.isEmpty()) S.map.fitBounds(b, 40);
}

function regionRow(r) {
  regionGeo(r);
  const on = el('input', { type: 'checkbox', checked: r.enabled, title: 'Use this region' });
  on.onchange = () => { r.enabled = on.checked; restyle(r); regionsChanged(); };
  const name = el('input', { type: 'text', value: r.name, className: 'name' });
  name.setAttribute('aria-label', 'Region name');
  name.onchange = () => { r.name = name.value.trim() || r.name; saveRegions(); };
  const kind = el('select', { className: 'kind', title: 'Include or exclude this area' }, [
    el('option', { value: 'include', textContent: 'Include' }),
    el('option', { value: 'exclude', textContent: 'Exclude' }),
  ]);
  kind.value = r.kind;
  kind.onchange = () => { r.kind = kind.value; restyle(r); regionsChanged(); };
  const count = el('input', {
    type: 'number', min: 1, className: 'count', title: 'Pins for this region',
    placeholder: `${Math.max(1, Math.floor(numOf('target', 100)))} pins`, value: r.count ?? '',
  });
  count.setAttribute('aria-label', 'Pins for this region');
  count.onchange = () => { const v = parseInt(count.value, 10); r.count = v > 0 ? v : null; saveRegions(); };
  const row2 = [el('span', { className: 'area small muted', textContent: formatArea(r.area) }), kind];
  if (r.kind === 'include') row2.push(count);
  row2.push(
    button('Zoom', 'small-btn', 'Zoom to region', () => fitRegions([r])),
    button(r.editing ? 'Done' : 'Edit', r.editing ? 'small-btn primary' : 'small-btn', 'Edit the shape', () => toggleEdit(r)),
  );
  return el('li', { className: `region ${r.kind}${r.enabled ? '' : ' off'}` }, [
    el('div', { className: 'row1' }, [on, el('i', { className: 'swatch' }), name, button('✕', 'icon', 'Remove region', () => removeRegion(r))]),
    el('div', { className: 'row2' }, row2),
  ]);
}

function renderRegions() {
  $('regionList').replaceChildren(...S.regions.map(regionRow));
  $('regionTools').hidden = !S.regions.length;
  const inc = includeRegions().length;
  const exc = S.regions.filter((r) => r.enabled && r.kind === 'exclude').length;
  const off = S.regions.filter((r) => !r.enabled).length;
  $('regionSummary').textContent = S.regions.length
    ? [`${inc} include`, exc && `${exc} exclude`, off && `${off} off`, inc && formatArea(fullSet().rs.area)].filter(Boolean).join(' · ')
    : 'No region yet — draw one on the map, pick a country, or import GeoJSON.';
}

$('btnClearRegions').onclick = () => {
  if (!confirm(`Remove all ${S.regions.length} regions?`)) return;
  S.regions.forEach((r) => r.polys.forEach((p) => p.setMap(null)));
  S.regions = [];
  regionsChanged();
};

$('btnSaveRegions').onclick = () => {
  const gj = regionsToGeoJSON(S.regions.map((r) => ({ ...r, parts: regionParts(r) })));
  downloadText('regions.geojson', JSON.stringify(gj));
};

$('fileGeo').addEventListener('change', async (e) => {
  const f = e.target.files[0];
  e.target.value = '';
  if (!f) return;
  if (!S.map) return showKeyOverlay();
  try {
    const feats = geojsonFeatures(JSON.parse(await f.text()), f.name.replace(/\.(geo)?json$/i, ''));
    if (!feats.length) throw new Error('No Polygon or MultiPolygon found in this file.');
    const added = feats.map((ft) => addRegion(ft.polys, { ...ft, fit: false, save: false }));
    regionsChanged();
    fitRegions(added);
  } catch (err) {
    toast(err.message, 'error');
  }
});

/* ----------------------------------------------------------- country picker */

async function loadCountries() {
  if (S.countries) return S.countries;
  const res = await fetch(COUNTRY_URL);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const gj = await res.json();
  S.countries = gj.features
    .map((f) => ({
      name: f.properties.NAME || f.properties.ADMIN,
      iso: String(f.properties.ISO_A2_EH || f.properties.ISO_A2 || '').replace('-99', ''),
      f,
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
  return S.countries;
}

function renderCountryList() {
  if (!S.countries) return;
  const q = $('countrySearch').value.trim().toLowerCase();
  const items = S.countries.filter((c) => !q || c.name.toLowerCase().includes(q) || c.iso.toLowerCase() === q);
  $('countryList').replaceChildren(...items.map((c) => {
    const box = el('input', { type: 'checkbox', checked: S.countryPick.has(c.name) });
    box.onchange = () => {
      if (box.checked) S.countryPick.add(c.name); else S.countryPick.delete(c.name);
      $('countryPicked').textContent = S.countryPick.size;
    };
    return el('label', { className: 'country' }, [box, el('span', { textContent: c.name }), el('small', { textContent: c.iso })]);
  }));
  if (!items.length) $('countryList').replaceChildren(el('p', { className: 'small muted', textContent: 'No match.' }));
}

$('btnCountry').onclick = async () => {
  if (!S.map) return showKeyOverlay();
  S.countryPick.clear();
  $('countryPicked').textContent = '0';
  $('countrySearch').value = '';
  $('countryDialog').returnValue = ''; // Esc keeps the old value otherwise
  $('countryDialog').showModal();
  try {
    await loadCountries();
    renderCountryList();
  } catch (err) {
    $('countryList').replaceChildren(el('p', { className: 'error small', textContent: `Could not load country borders (${err.message}).` }));
  }
};
$('countrySearch').addEventListener('input', renderCountryList);
$('countrySearch').addEventListener('keydown', (e) => { if (e.key === 'Enter') e.preventDefault(); });
$('countryDialog').addEventListener('close', () => {
  if ($('countryDialog').returnValue !== 'add' || !S.countries) return;
  const added = S.countries
    .filter((c) => S.countryPick.has(c.name))
    .map((c) => addRegion(geojsonFeatures(c.f)[0].polys, { name: c.name, fit: false, save: false }));
  if (!added.length) return;
  regionsChanged();
  fitRegions(added);
});

/* ------------------------------------------------- link → area outline */

S.thai = createThaiData();
const THAI_TO_OSM_LEVEL = { 1: 4, 2: 6, 3: 8 };

async function thaiOption(u, linkName) {
  const idx = await S.thai.index();
  return {
    kind: 'thai', code: u.code,
    name: thaiRegionName(u, u.parent && idx.byCode.get(u.parent)), local: u.th,
    label: `${THAI_LEVEL[u.level]} · official Thai data`,
    level: THAI_TO_OSM_LEVEL[u.level],
    score: nameScore({ name: u.th, 'name:en': u.en }, linkName),
    contains: true,
  };
}

function linkStatus(text) {
  $('linkStatus').hidden = !text;
  $('linkStatus').textContent = text || '';
}

async function addOutline(type, id, name) {
  linkStatus(`Downloading the outline of ${name || 'this area'}… (large areas can take a minute)`);
  const b = await fetchBoundaryParts(type, id);
  addRegion(b.parts, { name: name || b.name });
  linkStatus(b.unclosed ? `Added. ${b.unclosed} piece(s) of the OpenStreetMap outline did not connect and were left out.` : '');
}

function renderBoundaryList() {
  const info = S.linkInfo;
  const place = info.name ? info.name.split(',')[0].trim() : null;
  // Only pre-select when an area really is the place the link names. Otherwise the user must
  // choose: silently picking the smallest *containing* area gave a whole district for a subdistrict.
  const matched = !place || S.boundaryOptions.some((o) => o.score >= 2);
  $('boundaryFor').textContent =
    `${info.name ? `“${info.name}” · ` : ''}areas at ${info.lat.toFixed(5)}, ${info.lng.toFixed(5)}`;
  $('boundaryNote').hidden = matched;
  $('boundaryNote').textContent = matched ? '' :
    `No outline named “${place}” was found here (OpenStreetMap may not have mapped it yet). ` +
    'The areas below contain the place but are larger. For just this place, use the map view from the link, or draw it with Polygon.';
  $('boundaryAdd').disabled = !matched;
  $('boundaryList').replaceChildren(...S.boundaryOptions.map((o, i) => {
    const radio = el('input', { type: 'radio', name: 'boundaryPick', value: String(i), checked: matched && i === 0 });
    radio.onchange = () => { $('boundaryAdd').disabled = false; };
    const names = el('span', { className: 'pick-name' }, [
      el('span', { textContent: o.name }),
      ...(o.local && o.local !== o.name ? [el('small', { className: 'sub', textContent: o.local })] : []),
    ]);
    const where = o.kind === 'osm' && !o.contains && o.distKm != null ? ` · ${o.distKm.toFixed(1)} km from the pin` : '';
    const right = el('small', {}, [o.label + where, ...(o.score >= 2 ? [el('br'), el('span', { className: 'match', textContent: 'matches link' })] : [])]);
    return el('label', { className: 'country' }, [radio, names, right]);
  }));
}

$('linkForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!S.map) return showKeyOverlay();
  let info;
  try { info = parseMapsLink($('placeLink').value); } catch (err) { return toast(err.message, 'error'); }
  $('btnLink').disabled = true;
  try {
    if (info.osm) {
      await addOutline(info.osm.type, info.osm.id);
      $('placeLink').value = '';
      return;
    }
    linkStatus('Finding the areas at this place…');
    // Official Thai outlines (served with this site) and OpenStreetMap, side by side.
    const [osmRes, thaiRes] = await Promise.allSettled([
      lookupBoundaries(info.lat, info.lng, info.name),
      S.thai.areasAt(info.lat, info.lng),
    ]);
    const thaiOpts = thaiRes.status === 'fulfilled' ? await Promise.all(thaiRes.value.map((u) => thaiOption(u, info.name))) : [];
    if (osmRes.status === 'rejected' && !thaiOpts.length) throw osmRes.reason;
    let osmOpts = osmRes.status === 'fulfilled'
      ? osmRes.value.map((c) => ({ ...c, kind: 'osm', label: `${c.label} · OpenStreetMap` }))
      : [];
    // In Thailand the official data has every province, district and subdistrict:
    // OSM's copies of those levels would only be duplicates (often incomplete ones).
    if (thaiOpts.length) osmOpts = osmOpts.filter((o) => !(o.tags?.boundary === 'administrative' && [4, 6, 8].includes(o.level)));
    let opts = sortOptions([...thaiOpts, ...osmOpts], levelHint(info.name));
    if (info.name && !opts.some((o) => o.score >= 2)) {
      // OSM's outline of the place may not contain Google's pin: look for the name nearby.
      linkStatus(`No area named “${info.name.split(',')[0].trim()}” contains the pin — searching nearby…`);
      const have = new Set(opts.map((o) => `${o.type}/${o.id}`));
      const near = await findNamedNearby(info.lat, info.lng, info.name).catch(() => []);
      opts = [...near.filter((o) => o.score >= 2 && !have.has(`${o.type}/${o.id}`)).map((c) => ({ ...c, kind: 'osm' })), ...opts];
    }
    if (info.view) {
      // Google fits its view to the place's outline, so this rectangle approximates the place.
      // Sized to this window, on the guess that the link was copied on this screen.
      const v = info.view;
      opts.push({
        kind: 'view', name: 'Map view from the link', label: `≈ what the link showed (zoom ${v.zoom})`, score: 0,
        rect: viewRect(v.lat, v.lng, v.zoom, Math.max(600, window.innerWidth), Math.max(400, window.innerHeight)),
      });
    }
    if (!opts.length) throw new Error('no areas found at this location');
    S.linkInfo = info;
    S.boundaryOptions = opts;
    renderBoundaryList();
    linkStatus('');
    $('boundaryDialog').returnValue = '';
    $('boundaryDialog').showModal();
  } catch (err) {
    linkStatus('');
    toast(`Couldn't use this link: ${err.message}`, 'error');
  } finally {
    $('btnLink').disabled = false;
  }
});

$('boundaryDialog').addEventListener('close', async () => {
  if ($('boundaryDialog').returnValue !== 'add') return;
  const o = S.boundaryOptions?.[Number(document.querySelector('input[name="boundaryPick"]:checked')?.value ?? -1)];
  if (!o) return;
  $('btnLink').disabled = true;
  try {
    if (o.kind === 'view') {
      addRegion([[o.rect]], { name: S.linkInfo.name ? `${S.linkInfo.name.split(',')[0]} (view)` : 'Linked view' });
      linkStatus('');
    } else if (o.kind === 'thai') {
      addRegion(await S.thai.parts(o.code), { name: o.name });
      linkStatus('');
    } else {
      await addOutline(o.type, o.id, o.name);
    }
    $('placeLink').value = '';
  } catch (err) {
    linkStatus('');
    toast(`Couldn't add the outline: ${err.message}`, 'error');
  } finally {
    $('btnLink').disabled = false;
  }
});

/* ------------------------------------------------------- Thai area picker */

let thaiSeq = 0;
async function renderThaiList() {
  const my = ++thaiSeq;
  try {
    const items = await S.thai.search($('thaiSearch').value, { level: Number($('thaiLevel').value) });
    const rows = await Promise.all(items.map(async (u) => ({ u, where: await S.thai.where(u) })));
    if (my !== thaiSeq) return; // a newer search already rendered
    $('thaiList').replaceChildren(...rows.map(({ u, where }) => {
      const box = el('input', { type: 'checkbox', checked: S.thaiPick.has(u.code) });
      box.onchange = () => {
        if (box.checked) S.thaiPick.set(u.code, u); else S.thaiPick.delete(u.code);
        $('thaiPicked').textContent = S.thaiPick.size;
      };
      const names = el('span', { className: 'pick-name' }, [
        el('span', { textContent: u.en }),
        el('small', { className: 'sub', textContent: [u.th, where].filter(Boolean).join(' · ') }),
      ]);
      return el('label', { className: 'country' }, [box, names, el('small', { textContent: THAI_LEVEL[u.level] })]);
    }));
    if (!rows.length) $('thaiList').replaceChildren(el('p', { className: 'small muted', textContent: 'No match.' }));
  } catch (err) {
    if (my === thaiSeq) $('thaiList').replaceChildren(el('p', { className: 'error small', textContent: `Could not load the Thai areas (${err.message}).` }));
  }
}

$('btnThai').onclick = () => {
  if (!S.map) return showKeyOverlay();
  S.thaiPick = new Map();
  $('thaiPicked').textContent = '0';
  $('thaiSearch').value = '';
  $('thaiDialog').returnValue = '';
  $('thaiDialog').showModal();
  renderThaiList();
};
$('thaiSearch').addEventListener('input', renderThaiList);
$('thaiSearch').addEventListener('keydown', (e) => { if (e.key === 'Enter') e.preventDefault(); });
$('thaiLevel').addEventListener('change', renderThaiList);
$('thaiDialog').addEventListener('close', async () => {
  if ($('thaiDialog').returnValue !== 'add' || !S.thaiPick?.size) return;
  try {
    const idx = await S.thai.index();
    const added = [];
    for (const u of S.thaiPick.values()) {
      added.push(addRegion(await S.thai.parts(u.code), { name: thaiRegionName(u, u.parent && idx.byCode.get(u.parent)), fit: false, save: false }));
    }
    regionsChanged();
    fitRegions(added);
  } catch (err) {
    toast(`Couldn't add the Thai areas: ${err.message}`, 'error');
  }
});

/* ================================================================== drawing */

function startDraw(type) {
  if (!S.map) return showKeyOverlay();
  cancelDraw();
  S.draw = { type, pts: [], shape: null, radius: 0 };
  S.map.setOptions({ draggableCursor: 'crosshair', disableDoubleClickZoom: true });
  $('drawBar').hidden = false;
  $('drawUndo').hidden = $('drawFinish').hidden = type !== 'poly';
  updateDrawText();
}

function updateDrawText() {
  const d = S.draw;
  const text = {
    rect: d.pts.length ? 'Click the opposite corner' : 'Click the first corner',
    circle: d.pts.length ? `Radius ${fmtDist(d.radius)} — click to set` : 'Click the centre',
    poly: `Click to add points (${d.pts.length}) · double-click or Finish to close`,
  };
  $('drawText').textContent = text[d.type];
}

const previewStyle = () => ({
  map: S.map, clickable: false, strokeColor: COLOR.include, strokeWeight: 2, fillColor: COLOR.include, fillOpacity: 0.12,
});

function onDrawClick(ll) {
  const d = S.draw;
  const p = { lat: ll.lat(), lng: ll.lng() };
  if (d.type === 'rect' || d.type === 'circle') {
    if (!d.pts.length) {
      d.pts.push(p);
      d.shape = new S.maps.Polygon({ ...previewStyle(), paths: d.type === 'rect' ? rectPath(p, p) : [] });
    } else if (d.type === 'rect') {
      const path = rectPath(d.pts[0], p);
      cancelDraw();
      addRegion([[path.map((q) => [q.lat, q.lng])]], { name: `Rectangle ${S.regionSeq + 1}` });
      return;
    } else {
      const c = d.pts[0];
      const radius = haversine(c.lat, c.lng, p.lat, p.lng);
      if (radius < 10) return;
      cancelDraw();
      addRegion([[circleRing(c.lat, c.lng, radius)]], { name: `Circle ${fmtDist(radius)}` });
      return;
    }
  } else {
    const last = d.pts[d.pts.length - 1];
    if (!last || last.lat !== p.lat || last.lng !== p.lng) d.pts.push(p); // dblclick = 2 identical clicks
    d.shape ||= new S.maps.Polyline({ map: S.map, clickable: false, strokeColor: COLOR.include, strokeWeight: 2 });
    d.shape.setPath([...d.pts]);
  }
  updateDrawText();
}

function onDrawMove(ll) {
  const d = S.draw;
  if (!d.pts.length || !d.shape) return;
  const p = { lat: ll.lat(), lng: ll.lng() };
  if (d.type === 'rect') d.shape.setPaths(rectPath(d.pts[0], p));
  else if (d.type === 'circle') {
    const c = d.pts[0];
    d.radius = haversine(c.lat, c.lng, p.lat, p.lng);
    d.shape.setPaths(toLatLngs(circleRing(c.lat, c.lng, d.radius, 48)));
    updateDrawText();
  } else d.shape.setPath([...d.pts, p]);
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
$('btnCircle').onclick = () => startDraw('circle');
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
for (const id of ['fileGeo', 'fileMap']) {
  // keyboard access for the <label class="btn"> file pickers
  document.querySelector(`label[for="${id}"]`).addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); $(id).click(); }
  });
}

$('btnView').onclick = () => {
  if (!S.map) return showKeyOverlay();
  const b = S.map.getBounds();
  const ne = b.getNorthEast(), sw = b.getSouthWest();
  if (sw.lng() > ne.lng()) return toast('This view crosses the antimeridian — draw a region instead.', 'error');
  const path = rectPath({ lat: sw.lat(), lng: sw.lng() }, { lat: ne.lat(), lng: ne.lng() });
  addRegion([[path.map((q) => [q.lat, q.lng])]], { name: 'Map view', fit: false });
};

/* ===================================================================== pins */

function addPins(pins) {
  for (const p of pins) {
    S.pins.push(p);
    S.counts[p.official ? 'official' : 'unofficial']++;
  }
  S.pinLayer?.add(pins); // drawn incrementally, no full map re-render
  scheduleBadge();
}

function removePin(p) {
  if (p.removed) return;
  p.removed = true;
  S.pinLayer?.refresh();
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

function setViewMode(mode) {
  S.pinLayer?.setMode(mode);
  store.set('viewMode', mode);
  for (const b of document.querySelectorAll('#viewMode button')) b.setAttribute('aria-pressed', String(b.dataset.mode === mode));
}
for (const b of document.querySelectorAll('#viewMode button')) b.addEventListener('click', () => setViewMode(b.dataset.mode));

function openPinAt(latLng) {
  const hit = S.pinLayer?.hitTest(latLng);
  if (!hit) return;
  if (hit.cluster) {
    // Zoom into the cluster (no further than street level).
    const { s, w, n, e } = hit.cluster.bounds;
    S.map.fitBounds(new S.g.maps.LatLngBounds({ lat: s, lng: w }, { lat: n, lng: e }), 60);
    S.g.maps.event.addListenerOnce(S.map, 'idle', () => { if (S.map.getZoom() > 17) S.map.setZoom(17); });
    return;
  }
  const p = hit.pin;
  const view = button('Street View', '', 'Open this panorama', () => {
    const sv = S.map.getStreetView();
    if (p.panoId) sv.setPano(p.panoId); else sv.setPosition({ lat: p.lat, lng: p.lng });
    sv.setPov({ heading: p.heading || 0, pitch: 0 });
    sv.setVisible(true);
  });
  const del = button('Delete', 'ghost', 'Delete this pin', () => { removePin(p); S.info.close(); });
  const content = el('div', { className: 'pin-info' }, [
    el('b', { textContent: `${p.official ? 'Official' : 'Unofficial'} · ${p.panoDate || 'date unknown'}${p.locked ? ' · pano locked' : ''}` }),
    el('code', { textContent: p.panoId || 'no pano id' }),
    el('div', { textContent: `${p.lat.toFixed(6)}, ${p.lng.toFixed(6)} · heading ${Math.round(p.heading || 0)}°` }),
    el('div', { className: 'btn-row' }, [view, del]),
  ]);
  S.info.setContent(content);
  S.info.setPosition({ lat: p.lat, lng: p.lng });
  S.info.open({ map: S.map });
}

/* =============================================================== generation */

/** One long-lived worker: it keeps downloaded roads, so changing only the grouping is instant. */
function runOsmWorker(msg, signal, onProgress) {
  S.worker ||= new Worker(new URL('./osm-worker.js', import.meta.url), { type: 'module' });
  const w = S.worker;
  const id = ++S.workerSeq;
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      w.removeEventListener('message', onMsg);
      w.removeEventListener('error', onErr);
      signal.removeEventListener('abort', abort);
    };
    const kill = () => { w.terminate(); S.worker = null; S.downloaded.clear(); };
    const onMsg = ({ data }) => {
      if (data.id !== id) return;
      if (data.type === 'progress') return onProgress(data);
      cleanup();
      if (data.type === 'done') resolve(data);
      else reject(new Error(`OpenStreetMap download failed: ${data.message}. Tiles already downloaded are saved — press Generate to continue from there.`));
    };
    const onErr = (e) => { cleanup(); kill(); reject(new Error(e.message || 'OSM worker failed')); };
    const abort = () => { cleanup(); kill(); reject(new DOMException('Aborted', 'AbortError')); };
    w.addEventListener('message', onMsg);
    w.addEventListener('error', onErr);
    signal.addEventListener('abort', abort, { once: true });
    w.postMessage({ ...msg, id });
  });
}

async function getOsmData(rs, sig, mode, cfg, signal, prefix) {
  const kind = MODES[mode].osm; // roads | intersections | highways
  const classes = mode === 'highway' ? HIGHWAY_CLASSES : cfg.roadClasses;
  const regex = highwayRegex(classes, mode === 'highway' ? cfg.includeLinks : true);
  const wantIntersections = kind === 'intersections';
  const dataKey = `${sig}|${kind}|${regex}`;
  const key = wantIntersections ? `${dataKey}|${cfg.groupRoundabouts}|${cfg.mergeMeters}` : dataKey;
  if (S.osmCache.has(key)) return S.osmCache.get(key);

  const tileDeg = TILE_DEG[kind];
  const tiles = tileBBoxes(rs, tileDeg);
  const nTiles = tiles.length;
  const toFetch = S.downloaded.has(dataKey) ? 0 : await tileCache?.missing(regex, tiles).catch(() => nTiles) ?? nTiles;
  if (toFetch > TILE_WARN) {
    const tip = mode === 'road' ? '\n\nTip: "Coverage snap" road data needs no download.' : '';
    const saved = nTiles - toFetch ? ` (${nTiles - toFetch} more are already saved on this device)` : '';
    if (!confirm(`${prefix}${toFetch} road tiles need downloading from OpenStreetMap${saved}. This can take several minutes, but only once: they're saved for 90 days. Continue?${tip}`)) {
      throw new DOMException('Aborted', 'AbortError');
    }
  }
  // Each tile is a few MB and can take 20–60 s on the public servers: show a ticking clock.
  const t0 = Date.now();
  let last = { done: 0, total: nTiles, ways: 0 };
  const show = () => setStatus(
    `${prefix}Downloading OpenStreetMap roads… ${last.done}/${last.total} tiles` +
    `${last.cached ? ` (${last.cached} saved on this device)` : ''} · ` +
    `${last.ways.toLocaleString()} roads · ${((last.bytes || 0) / 1e6).toFixed(1)} MB · ${Math.round((Date.now() - t0) / 1000)} s`,
  );
  show();
  const tick = setInterval(show, 1000);
  let res;
  try {
    res = await runOsmWorker(
      {
        key: dataKey, regions: rs.toTransfer(), regex, tileDeg, endpoints: OVERPASS_ENDPOINTS,
        wantSegments: !wantIntersections, wantIntersections,
        mergeMeters: cfg.mergeMeters, groupRoundabouts: cfg.groupRoundabouts,
      },
      signal,
      (p) => { last = p; show(); },
    );
  } finally {
    clearInterval(tick);
  }
  S.downloaded.add(dataKey);
  updateSavedRoads();
  // Ask the browser to keep saved roads even when disk space runs low (it may decide itself).
  if (!S.askedPersist) { S.askedPersist = true; navigator.storage?.persist?.().catch(() => {}); }
  const st = res.stats;
  const out = {
    sampler: res.segments.length ? new LineSampler(res.segments, res.cum) : null,
    intersections: res.intersections,
    note: wantIntersections
      ? `${st.intersections.toLocaleString()} intersections (${st.junctionNodes.toLocaleString()} junction points, ${st.roundabouts.toLocaleString()} roundabouts)`
      : `${Math.round(st.roadKm).toLocaleString()} km of road`,
  };
  S.osmCache.set(key, out);
  while (S.osmCache.size > 6) S.osmCache.delete(S.osmCache.keys().next().value);
  return out;
}

async function runJob(job, cfg, dateFilter, signal, prefix, progress) {
  const { rs, sig } = job.set;
  const mode = cfg.mode;
  const m = MODES[mode];
  const roadSource = effectiveRoadSource(mode, cfg.roadSource, rs, cfg.osmMaxKm2);
  const useOsm = Boolean(m.osm) && roadSource !== 'snap';
  let osm = {};
  if (useOsm) {
    if (mode !== 'highway' && !cfg.roadClasses.length) throw new Error('Select at least one road type.');
    osm = await getOsmData(rs, sig, mode, cfg, signal, prefix);
  }
  const next = makeCandidateSource(useOsm ? mode : 'area', {
    regionSet: rs, sampler: osm.sampler, intersections: osm.intersections,
  });
  setStatus(`${prefix}Searching Street View…${osm.note ? ` (${osm.note})` : ''}`);
  const stats = await runGenerator({
    next,
    lookup: S.sv.lookup,
    lookupById: S.sv.lookupById,
    regionSet: rs,
    target: job.target,
    dupMeters: cfg.dupMeters,
    radius: cfg.radius ?? defaultRadius(mode, roadSource),
    concurrency: cfg.concurrency,
    accept: m.accept,
    officialOnly: m.officialOnly,
    outdoorOnly: !m.officialOnly && cfg.outdoorOnly,
    dateFilter,
    existing: activePins(),
    headingMode: cfg.headingMode,
    signal,
    onPin: (p) => addPins([p]),
    onProgress: (s) => scheduleStats(s, progress),
  });
  stats.note = osm.note;
  return stats;
}

async function generate() {
  if (S.run) return;
  if (!S.map) return showKeyOverlay();
  cancelDraw();
  let cfg, dateFilter;
  try {
    cfg = readSettings();
    dateFilter = makeDateFilter({ mode: cfg.dateMode, from: cfg.dateFrom, to: cfg.dateTo, history: cfg.dateHistory });
  } catch (err) {
    return toast(err.message, 'error');
  }
  const incs = includeRegions();
  if (!incs.length) {
    return toast(S.regions.length ? 'Turn on at least one include region.' : 'Draw, pick or import a region first.', 'error');
  }
  const jobs = cfg.distribution === 'per-region'
    ? incs.map((r) => ({ label: r.name, set: buildSet([r]), target: r.count ?? cfg.target }))
    : [{ label: null, set: fullSet(), target: cfg.target }];
  const progress = { before: 0, total: jobs.reduce((a, j) => a + j.target, 0) };

  const ctrl = new AbortController();
  S.run = ctrl;
  setRunning(true);
  const t0 = Date.now();
  const notes = [];
  let historyMissing = false;
  try {
    for (const [k, job] of jobs.entries()) {
      if (ctrl.signal.aborted) break;
      const prefix = jobs.length > 1 ? `${job.label} (${k + 1}/${jobs.length}): ` : '';
      try {
        const stats = await runJob(job, cfg, dateFilter, ctrl.signal, prefix, progress);
        renderStats(stats, progress);
        progress.before += stats.found;
        if (jobs.length > 1) notes.push(`${job.label}: ${stats.found}/${job.target}`);
        else notes.push(stats.reason);
        if (dateFilter.mode === 'range' && dateFilter.history && stats.wrongDate && !stats.historySeen) historyMissing = true;
      } catch (err) {
        if (err.name === 'AbortError') throw err;
        if (jobs.length === 1) throw err;
        notes.push(`${job.label}: ${err.message}`);
      }
    }
    const secs = ((Date.now() - t0) / 1000).toFixed(1);
    let msg = `Done — ${progress.before.toLocaleString()} new pins in ${secs} s. ${notes.join(' · ')}`;
    if (ctrl.signal.aborted) msg = `Stopped — ${progress.before.toLocaleString()} new pins.`;
    if (historyMissing) msg += ' Older-imagery data was not available from Google, so only current imagery was checked.';
    setStatus(msg);
  } catch (err) {
    if (err.name === 'AbortError') setStatus(`Stopped — ${progress.before.toLocaleString()} new pins.`);
    else { setStatus(err.message); toast(err.message, 'error'); console.error(err); }
  } finally {
    S.run = null;
    setRunning(false);
  }
}

let statsQueued = null;
function scheduleStats(s, progress) {
  const pending = statsQueued;
  statsQueued = [s, progress];
  if (pending) return;
  requestAnimationFrame(() => { const [a, b] = statsQueued; statsQueued = null; renderStats(a, b); });
}

// Live rate over the last ~10 s (the running average hides slow-downs as a region fills up).
let speedHist = [], speedRun = 0;
function recentSpeed(s) {
  const now = Date.now();
  if (speedRun !== s.started) { speedHist = []; speedRun = s.started; }
  const last = speedHist[speedHist.length - 1];
  if (!last || now - last[0] >= 500) speedHist.push([now, s.found]);
  while (speedHist.length > 2 && now - speedHist[0][0] > 10000) speedHist.shift();
  const [t0, f0] = speedHist[0];
  return now - t0 > 900 ? ((s.found - f0) * 1000) / (now - t0) : null;
}

function renderStats(s, progress) {
  const secs = Math.max(0.001, (Date.now() - s.started) / 1000);
  const now = recentSpeed(s);
  const rows = [
    ['Found', `${s.found.toLocaleString()} / ${s.target.toLocaleString()}`],
    ['Street View calls', s.calls],
    ['Coverage hits', s.hits],
    ['No coverage', s.noCoverage],
    ['Duplicates skipped', s.dupSkipped],
  ];
  if (s.wrongType) rows.push(['Wrong type', s.wrongType]);
  if (s.wrongDate) rows.push(['Wrong date', s.wrongDate]);
  if (s.olderImagery) rows.push(['Older imagery used', s.olderImagery]);
  if (s.outside) rows.push(['Outside region', s.outside]);
  if (s.errors) rows.push(['Errors', s.errors]);
  if (now != null && !s.elapsed) rows.push(['Speed now (10 s)', `${now.toFixed(1)} pins/s`]);
  rows.push(['Average speed', `${(s.found / secs).toFixed(1)} pins/s`]);
  $('stats').innerHTML = rows
    .map(([k, v]) => `<dt>${k}</dt><dd>${typeof v === 'number' ? v.toLocaleString() : v}</dd>`)
    .join('');
  const pct = progress ? (100 * (progress.before + s.found)) / progress.total : (100 * s.found) / s.target;
  $('progressBar').style.width = `${Math.min(100, pct)}%`;
}

function setRunning(on) {
  $('btnGenerate').disabled = on;
  $('btnPrefetch').disabled = on;
  $('btnStop').disabled = !on;
  document.body.classList.toggle('running', on);
}

const setStatus = (t) => { $('status').textContent = t; };

/** Download and save the road data for the current regions now, without generating. */
async function downloadRoadsOnly() {
  if (S.run) return;
  if (!S.map) return showKeyOverlay();
  const cfg = readSettings();
  const m = MODES[cfg.mode];
  const incs = includeRegions();
  if (!incs.length) return toast(S.regions.length ? 'Turn on at least one include region.' : 'Draw, pick or import a region first.', 'error');
  const set = fullSet();
  if (!m.osm || effectiveRoadSource(cfg.mode, cfg.roadSource, set.rs, cfg.osmMaxKm2) === 'snap') {
    return toast('This mode uses no road data — nothing to download.', 'error');
  }
  if (cfg.mode !== 'highway' && !cfg.roadClasses.length) return toast('Select at least one road type.', 'error');
  const ctrl = new AbortController();
  S.run = ctrl;
  setRunning(true);
  try {
    const osm = await getOsmData(set.rs, set.sig, cfg.mode, cfg, ctrl.signal, '');
    setStatus(`Road data saved on this device (${osm.note}). Generating in these regions needs no download for 90 days.`);
  } catch (err) {
    if (err.name === 'AbortError') setStatus('Stopped. Tiles downloaded so far are saved.');
    else { setStatus(err.message); toast(err.message, 'error'); }
  } finally {
    S.run = null;
    setRunning(false);
  }
}

$('btnGenerate').onclick = generate;
$('btnPrefetch').onclick = downloadRoadsOnly;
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
  S.pinLayer?.clear();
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
  toastTimer = setTimeout(() => { t.hidden = true; }, 5000);
}

buildControls();
boot();
