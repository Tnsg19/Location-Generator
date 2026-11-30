// boundary.js — turn a Google Maps / OpenStreetMap link into a region outline.
//
// Google does not publish boundary shapes through any API, so a Google link is used only
// for its place name and location; the outline itself comes from OpenStreetMap:
//   1. parseMapsLink()     → { name, lat, lng, zoom } (or an OSM relation/way id)
//   2. lookupBoundaries()  → every named OSM area containing that point, best name match first
//   3. fetchBoundaryParts()→ the chosen area's outline, stitched into closed rings

import { fetchOverpass, OVERPASS_ENDPOINTS } from './osm-core.js';
import { toFlatRing, pointInRings, ringArea, haversine } from './geo.js';

const D2R = Math.PI / 180;
const num = (s) => (s == null ? NaN : Number(s));
const isLat = (v) => Number.isFinite(v) && Math.abs(v) <= 90;
const isLng = (v) => Number.isFinite(v) && Math.abs(v) <= 180;

/* ------------------------------------------------------------------ links */

/**
 * Accepts:
 *  - Google Maps links: /maps/place/<name>/@lat,lng,zoomz/data=…!3d<lat>!4d<lng>…,
 *    /maps/search/<name>/@…, /maps/@lat,lng,zoomz, ?q=lat,lng or ?q=<name>
 *  - OpenStreetMap links: /relation/<id>, /way/<id>, #map=zoom/lat/lng
 *  - plain "lat, lng"
 * Returns { name, lat, lng, zoom } or { osm: { type, id } }.
 */
export function parseMapsLink(text) {
  const s = String(text || '').trim();
  if (!s) throw new Error('Paste a Google Maps link first.');

  let m = /^(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)$/.exec(s);
  if (m && isLat(num(m[1])) && isLng(num(m[2]))) return { name: null, lat: num(m[1]), lng: num(m[2]), zoom: null, view: null };

  let url;
  try {
    url = new URL(/^https?:\/\//i.test(s) ? s : `https://${s}`);
  } catch {
    throw new Error('That is not a link or a "lat, lng" pair.');
  }
  const host = url.hostname.toLowerCase();

  if (host === 'maps.app.goo.gl' || host === 'goo.gl' || host.endsWith('.goo.gl')) {
    throw new Error('Short links can\'t be read here. Open the link, then copy the full address from the browser\'s address bar.');
  }

  if (host.endsWith('openstreetmap.org')) {
    m = /\/(relation|way)\/(\d+)/.exec(url.pathname);
    if (m) return { osm: { type: m[1], id: Number(m[2]) } };
    m = /map=(\d+(?:\.\d+)?)\/(-?\d+(?:\.\d+)?)\/(-?\d+(?:\.\d+)?)/.exec(url.hash);
    if (m) return { name: null, lat: num(m[2]), lng: num(m[3]), zoom: num(m[1]), view: { lat: num(m[2]), lng: num(m[3]), zoom: num(m[1]) } };
    throw new Error('Use an OpenStreetMap relation or way link, or a map link with a location.');
  }

  if (!/(^|\.)google\.[a-z.]+$/.test(host) && !host.startsWith('maps.google.')) {
    throw new Error('Use a Google Maps or OpenStreetMap link.');
  }

  const href = decodeURIComponent(url.href);
  const path = decodeURIComponent(url.pathname).replace(/\+/g, ' ');
  let name = null;
  m = /\/maps\/(?:place|search)\/([^/@]+)/.exec(path);
  if (m) name = m[1].trim();

  let lat = NaN, lng = NaN, zoom = null, view = null;
  // Pinned place: the last !3d<lat>!4d<lng> pair in the data blob.
  const pins = [...href.matchAll(/!3d(-?\d+(?:\.\d+)?)!4d(-?\d+(?:\.\d+)?)/g)];
  if (pins.length) { lat = num(pins[pins.length - 1][1]); lng = num(pins[pins.length - 1][2]); }
  m = /@(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)(?:,(\d+(?:\.\d+)?)z)?/.exec(path);
  if (m) {
    if (!isLat(lat)) { lat = num(m[1]); lng = num(m[2]); }
    // Google centres the view on the place's whole outline, so keep it apart from the pin.
    if (m[3]) { zoom = num(m[3]); view = { lat: num(m[1]), lng: num(m[2]), zoom }; }
  }
  const q = url.searchParams.get('q') || url.searchParams.get('query') || url.searchParams.get('ll');
  if (q) {
    const c = /^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$/.exec(q);
    if (c && !isLat(lat)) { lat = num(c[1]); lng = num(c[2]); }
    else if (!c && !name) name = q.replace(/\+/g, ' ').trim();
  }
  if (!isLat(lat) || !isLng(lng)) {
    throw new Error('No location found in this link. Open the place on Google Maps and copy the full link.');
  }
  return { name, lat, lng, zoom, view };
}

/** Rectangle roughly covering what a link's "@lat,lng,zoomz" showed on a 1366×768 screen. */
export function viewRect(lat, lng, zoom, w = 1366, h = 768) {
  const dpp = 360 / (256 * 2 ** zoom); // degrees of longitude per pixel
  const dLng = (w / 2) * dpp;
  const y = Math.log(Math.tan(Math.PI / 4 + (lat * D2R) / 2));
  const dy = (h / 2) * dpp * D2R;
  const toLat = (v) => (2 * Math.atan(Math.exp(v)) - Math.PI / 2) / D2R;
  const s = toLat(y - dy), n = toLat(y + dy);
  return [[s, lng - dLng], [s, lng + dLng], [n, lng + dLng], [n, lng - dLng]];
}

/* ----------------------------------------------------------- ranking areas */

const GENERIC = /\b(district|amphoe|amphur|khet|province|changwat|subdistrict|sub district|tambon|khwaeng|county|municipality|city|town|village|state|region|prefecture|oblast|regency|kabupaten|kecamatan|department|of|the)\b/g;

// Thai admin prefixes (tambon, amphoe, changwat, khet, khwaeng, municipalities) — no spaces in Thai.
const THAI_PREFIX = /(^|\s)(ตำบล|อำเภอ|จังหวัด|เขต|แขวง|เทศบาลนคร|เทศบาลเมือง|เทศบาลตำบล)(?=\S)/gu;

export function normalizeName(s) {
  return String(s || '')
    .replace(THAI_PREFIX, '$1')
    .normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\s]/gu, ' ') // \p{M}: keep Thai vowel and tone marks
    .replace(GENERIC, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Overpass regex for the link's place name (first part, admin words removed), tolerant of
 * spaces/hyphens between words. Not accent-folded, so it can match OSM's own spelling.
 */
export function nameRegex(linkName) {
  const raw = String(linkName || '').split(',')[0]
    .replace(THAI_PREFIX, '$1')
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\s]/gu, ' ')
    .replace(GENERIC, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (raw.length < 3) return null;
  return raw.split(' ').map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.?');
}

/** 3 = same name, 2 = one contains the other, 1 = most words shared, 0 = no match. */
export function nameScore(tags, linkName) {
  const want = normalizeName(String(linkName || '').split(',')[0]);
  if (!want) return 0;
  const wantWords = want.split(' ');
  let best = 0;
  for (const [k, v] of Object.entries(tags || {})) {
    if (!/(^|_|:)name($|:)/.test(k) || typeof v !== 'string') continue; // name, name:en, int_name, alt_name…
    for (const part of v.split(';')) {
      const n = normalizeName(part);
      if (!n) continue;
      if (n === want) return 3;
      // Whole words only: "Tai" (Thailand in some language) must not match "Phran Kratai".
      if (` ${n} `.includes(` ${want} `) || ` ${want} `.includes(` ${n} `)) best = Math.max(best, 2);
      else {
        const words = new Set(n.split(' '));
        const shared = wantWords.filter((w) => words.has(w)).length;
        if (shared / wantWords.length > 0.5) best = Math.max(best, 1);
      }
    }
  }
  return best;
}

/**
 * Which admin level the link's place name says it is (OSM admin_level scale), if any:
 * "Phran Kratai District" → 6, "Makham Sung Subdistrict" / "ตำบล…" → 8, "… Province" → 4.
 * Needed because a district and one of its subdistricts often share a name.
 */
export function levelHint(linkName) {
  const first = String(linkName || '').split(',')[0];
  if (/\b(sub-?district|tambon|khwaeng)\b|^(ตำบล|แขวง)/i.test(first)) return 8;
  if (/\b(district|amphoe|amphur|khet)\b|^(อำเภอ|เขต)/i.test(first)) return 6;
  if (/\b(province|changwat)\b|^จังหวัด/i.test(first)) return 4;
  return 0;
}

/** Final order of chooser options: name match, the level the link names, official data, containment, most specific. */
export function sortOptions(opts, hint = 0) {
  const hinted = (o) => (hint && o.level === hint ? 1 : 0);
  return opts.sort((a, b) =>
    b.score - a.score ||
    hinted(b) - hinted(a) ||
    Number(b.kind === 'thai') - Number(a.kind === 'thai') ||
    Number(b.contains !== false) - Number(a.contains !== false) ||
    b.level - a.level ||
    a.name.localeCompare(b.name));
}

const LEVELS = {
  2: 'Country', 3: 'Region', 4: 'Province / state', 5: 'Region', 6: 'District / county', 7: 'District',
  8: 'Subdistrict / municipality', 9: 'Ward', 10: 'Neighbourhood', 11: 'Neighbourhood',
};

export function areaLabel(tags) {
  if (tags.boundary === 'administrative') {
    const l = Number(tags.admin_level);
    return LEVELS[l] ? `${LEVELS[l]} · level ${l}` : `Admin level ${tags.admin_level ?? '?'}`;
  }
  if (tags.boundary === 'national_park') return 'National park';
  if (tags.boundary === 'protected_area') return 'Protected area';
  if (tags.place) return tags.place[0].toUpperCase() + tags.place.slice(1);
  if (tags.leisure) return tags.leisure.replace(/_/g, ' ');
  return tags.boundary || 'Area';
}

const KEEP = new Set(['administrative', 'national_park', 'protected_area']);

/** Overpass `is_in` elements → choosable areas, best match first, then most specific first. */
export function rankBoundaries(elements, linkName, pin = null) {
  const km = (c) => (pin && c ? haversine(pin.lat, pin.lng, c.lat, c.lon) / 1000 : null);
  return elements
    .filter((e) => (e.type === 'relation' || e.type === 'way') && e.tags?.name)
    .map((e) => ({
      type: e.type,
      id: e.id,
      name: e.tags['name:en'] || e.tags.int_name || e.tags.name,
      local: e.tags.name,
      level: Number(e.tags.admin_level) || 0,
      label: areaLabel(e.tags),
      score: nameScore(e.tags, linkName),
      contains: !e.center, // `is_in` results contain the pin; nearby-search results carry a centre
      distKm: km(e.center),
      tags: e.tags,
    }))
    .filter((c) => KEEP.has(c.tags.boundary) || c.tags.place || c.score > 0)
    .sort((a, b) => b.score - a.score || Number(b.contains) - Number(a.contains) || b.level - a.level || a.name.localeCompare(b.name));
}

/* -------------------------------------------------------- outline assembly */

const key = (p) => `${p[0].toFixed(7)},${p[1].toFixed(7)}`;

/** Join way pieces end-to-end (either direction) into closed rings. */
function joinWays(lines) {
  const ends = new Map();
  const addEnd = (k, i) => { let s = ends.get(k); if (!s) ends.set(k, (s = new Set())); s.add(i); };
  lines.forEach((l, i) => { addEnd(key(l[0]), i); addEnd(key(l[l.length - 1]), i); });
  const used = new Uint8Array(lines.length);
  const take = (i) => {
    used[i] = 1;
    ends.get(key(lines[i][0]))?.delete(i);
    ends.get(key(lines[i][lines[i].length - 1]))?.delete(i);
  };
  const rings = [];
  let unclosed = 0;
  for (let i = 0; i < lines.length; i++) {
    if (used[i]) continue;
    take(i);
    const ring = lines[i].slice();
    const startK = key(ring[0]);
    let endK = key(ring[ring.length - 1]);
    while (endK !== startK) {
      const set = ends.get(endK);
      const j = set && set.size ? set.values().next().value : -1;
      if (j < 0) break;
      take(j);
      const l = lines[j];
      const seg = key(l[0]) === endK ? l : l.slice().reverse();
      for (let t = 1; t < seg.length; t++) ring.push(seg[t]);
      endK = key(ring[ring.length - 1]);
    }
    if (endK === startK && ring.length >= 4) rings.push(ring);
    else unclosed++;
  }
  return { rings, unclosed };
}

/**
 * Relation members (from `out geom`) → parts: [[outerRing, ...holes], ...], rings as [[lat,lng], ...].
 * Each hole is attached to the smallest outer ring that contains it.
 */
export function assembleRings(members) {
  const outerLines = [], innerLines = [];
  for (const m of members || []) {
    if (m.type !== 'way' || !Array.isArray(m.geometry) || m.geometry.length < 2) continue;
    const line = m.geometry.filter(Boolean).map((p) => [p.lat, p.lon]);
    (m.role === 'inner' ? innerLines : outerLines).push(line);
  }
  const outer = joinWays(outerLines);
  const inner = joinWays(innerLines);
  const parts = outer.rings.map((r) => [r]);
  const flats = outer.rings.map(toFlatRing);
  const areas = flats.map(ringArea);
  for (const hole of inner.rings) {
    let best = -1;
    for (let i = 0; i < flats.length; i++) {
      if (pointInRings(hole[0][0], hole[0][1], [flats[i]]) && (best < 0 || areas[i] < areas[best])) best = i;
    }
    if (best >= 0) parts[best].push(hole);
  }
  return { parts, unclosed: outer.unclosed + inner.unclosed };
}

/* ------------------------------------------------------------------- fetch */

export async function lookupBoundaries(lat, lng, linkName) {
  const q = `[out:json][timeout:30];is_in(${lat},${lng})->.a;(rel(pivot.a)[name];way(pivot.a)[name];);out tags;`;
  const json = await fetchOverpass(q, OVERPASS_ENDPOINTS);
  return rankBoundaries(json.elements || [], linkName);
}

/**
 * Boundaries within `radiusM` whose name matches the link — for when OSM's outline of the
 * place doesn't contain Google's pin (borders differ slightly). Results carry a centre.
 */
export async function findNamedNearby(lat, lng, linkName, radiusM = 15000) {
  const rx = nameRegex(linkName);
  if (!rx) return [];
  const q = `[out:json][timeout:25];rel(around:${radiusM},${lat},${lng})` +
    '["boundary"~"^(administrative|national_park|protected_area)$"]' +
    `[~"^(name|name:en|int_name|alt_name|official_name)$"~"${rx}",i];out tags center;`;
  const json = await fetchOverpass(q, OVERPASS_ENDPOINTS, 0, 45000);
  return rankBoundaries(json.elements || [], linkName, { lat, lng });
}

export async function fetchBoundaryParts(type, id) {
  const json = await fetchOverpass(`[out:json][timeout:120];${type}(${id});out geom;`, OVERPASS_ENDPOINTS, 0, 150000);
  const el = (json.elements || []).find((e) => e.type === type && e.id === id);
  if (!el) throw new Error('OpenStreetMap returned no outline for this area.');
  let res;
  if (type === 'way') {
    const ring = (el.geometry || []).map((p) => [p.lat, p.lon]);
    res = ring.length >= 4 && key(ring[0]) === key(ring[ring.length - 1]) ? { parts: [[ring]], unclosed: 0 } : { parts: [], unclosed: 1 };
  } else {
    res = assembleRings(el.members);
  }
  if (!res.parts.length) throw new Error('Could not build a closed outline from the OpenStreetMap data for this area.');
  const tags = el.tags || {};
  return { ...res, name: tags['name:en'] || tags.int_name || tags.name || `${type} ${id}` };
}
