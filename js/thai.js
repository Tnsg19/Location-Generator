// thai.js — Thailand's official province / district / subdistrict outlines.
//
// Data: data/th/ (built by tools/build-thai-boundaries.py from the Royal Thai Survey
// Department / UN OCHA dataset on HDX, CC BY-IGO 3.0). Served with the site itself, so it
// works even when the public OpenStreetMap servers are down.
//   index.json   every unit: [code, level, English, Thai, parent, s, w, n, e]
//   TH##.json    one province: { units: { code: [polygon: [encoded ring, ...], ...] } }

import { Region } from './geo.js';
import { normalizeName } from './boundary.js';

export const TH_BBOX = { s: 5.5, w: 97.2, n: 20.6, e: 105.8 };
export const LEVEL_NAME = { 1: 'Province', 2: 'District', 3: 'Subdistrict' };
export const ATTRIBUTION = 'Thai boundaries: Royal Thai Survey Department / UN OCHA (CC BY-IGO)';

/** Google encoded polyline (precision 1e-5) → [[lat, lng], ...] */
export function decodePolyline(str) {
  const out = [];
  let i = 0, lat = 0, lng = 0;
  while (i < str.length) {
    for (let k = 0; k < 2; k++) {
      let result = 0, shift = 0, b;
      do {
        b = str.charCodeAt(i++) - 63;
        result |= (b & 0x1f) << shift;
        shift += 5;
      } while (b >= 0x20);
      const d = result & 1 ? ~(result >> 1) : result >> 1;
      if (k === 0) lat += d; else lng += d;
    }
    out.push([lat / 1e5, lng / 1e5]);
  }
  return out;
}

const inBox = (b, lat, lng) => lat >= b.s && lat <= b.n && lng >= b.w && lng <= b.e;

/**
 * Lazy access to the data. `base` is the data/th/ URL; `fetcher(url)` must return a
 * fetch-like Response (overridable for tests).
 */
export function createThaiData(base = new URL('../data/th/', import.meta.url).href, fetcher = (u) => fetch(u)) {
  let indexP = null;
  const files = new Map();
  const getJSON = async (url) => {
    const r = await fetcher(url);
    if (!r.ok) throw new Error(`could not load ${url.split('/').pop()} (HTTP ${r.status})`);
    return r.json();
  };

  const index = () => (indexP ||= getJSON(`${base}index.json`).then((idx) => {
    const units = idx.units.map(([code, level, en, th, parent, s, w, n, e]) => ({
      code, level, en, th, parent, bbox: { s, w, n, e }, province: code.slice(0, 4),
      nen: normalizeName(en), nth: normalizeName(th),
    }));
    return { ...idx, units, byCode: new Map(units.map((u) => [u.code, u])) };
  }).catch((err) => { indexP = null; throw err; }));

  const provinceFile = (code) => {
    if (!files.has(code)) {
      files.set(code, getJSON(`${base}${code}.json`).catch((err) => { files.delete(code); throw err; }));
    }
    return files.get(code);
  };

  /** Outline of one unit: [[outerRing, ...holes], ...] with rings as [[lat, lng], ...]. */
  async function parts(code) {
    const idx = await index();
    const u = idx.byCode.get(code);
    if (!u) throw new Error(`unknown Thai area ${code}`);
    const f = await provinceFile(u.province);
    return (f.units[code] || []).map((poly) => poly.map(decodePolyline));
  }

  /** Every unit containing the point, most specific first. */
  async function areasAt(lat, lng) {
    if (!inBox(TH_BBOX, lat, lng)) return [];
    const idx = await index();
    const hits = [];
    for (const u of idx.units) {
      if (!inBox(u.bbox, lat, lng)) continue;
      const p = await parts(u.code);
      if (p.some((rings) => new Region(rings).contains(lat, lng))) hits.push(u);
    }
    return hits.sort((a, b) => b.level - a.level);
  }

  /** Name search in English or Thai; exact, then prefix, then substring matches. */
  async function search(query, { level = 0, limit = 80 } = {}) {
    const idx = await index();
    const q = normalizeName(query);
    const pool = idx.units.filter((u) => !level || u.level === level);
    if (!q) return pool.filter((u) => u.level === (level || 1)).sort((a, b) => a.en.localeCompare(b.en)).slice(0, limit);
    const scored = [];
    for (const u of pool) {
      const en = u.nen, th = u.nth;
      const s = en === q || th === q ? 3 : en.startsWith(q) || th.startsWith(q) ? 2 : en.includes(q) || th.includes(q) ? 1 : 0;
      if (s) scored.push([s, u]);
    }
    return scored
      .sort((a, b) => b[0] - a[0] || a[1].level - b[1].level || a[1].en.localeCompare(b[1].en))
      .slice(0, limit)
      .map(([, u]) => u);
  }

  /** "Mueang Phitsanulok, Phitsanulok" — the parents of a unit, for display. */
  async function where(u) {
    const idx = await index();
    const out = [];
    for (let p = u.parent && idx.byCode.get(u.parent); p; p = p.parent && idx.byCode.get(p.parent)) out.push(p.en);
    return out.join(', ');
  }

  return { index, parts, areasAt, search, where };
}

/** Region name for a unit: subdistricts carry their district, since names repeat across Thailand. */
export function regionName(u, parent) {
  if (u.level === 3) return parent ? `${u.en}, ${parent.en}` : u.en;
  if (u.level === 2) return `${u.en} District`;
  return `${u.en} Province`;
}
