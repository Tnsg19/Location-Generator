// osm-core.js — OpenStreetMap (Overpass) query building and parsing.
// Pure functions; runs in the Web Worker and under Node for tests.

import { fastDistance } from './geo.js';

export const OVERPASS_ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
];

/** Road classes offered in the UI (OSM `highway=*` values). */
export const ROAD_CLASSES = [
  { id: 'motorway', label: 'Motorway', on: true },
  { id: 'trunk', label: 'Trunk', on: true },
  { id: 'primary', label: 'Primary', on: true },
  { id: 'secondary', label: 'Secondary', on: true },
  { id: 'tertiary', label: 'Tertiary', on: true },
  { id: 'unclassified', label: 'Unclassified', on: true },
  { id: 'residential', label: 'Residential', on: true },
  { id: 'living_street', label: 'Living street', on: false },
  { id: 'service', label: 'Service', on: false },
  { id: 'track', label: 'Track', on: false },
];

export const HIGHWAY_CLASSES = ['motorway', 'trunk'];
const LINKABLE = new Set(['motorway', 'trunk', 'primary', 'secondary', 'tertiary']);

export function highwayRegex(classes, includeLinks = true) {
  const all = [...classes];
  if (includeLinks) for (const c of classes) if (LINKABLE.has(c)) all.push(`${c}_link`);
  return `^(${all.join('|')})$`;
}

/** One Overpass query per tile. `skel geom` = node refs + coordinates, no tags (smallest payload). */
export function buildQuery([s, w, n, e], regex, timeout = 180) {
  const f = (v) => +v.toFixed(6);
  return (
    `[out:json][timeout:${timeout}];` +
    `way["highway"~"${regex}"]["area"!="yes"]["access"!~"^(private|no)$"]` +
    `(${f(s)},${f(w)},${f(n)},${f(e)});out skel geom qt;`
  );
}

/**
 * Split the regions into tiles on a global grid (so overlapping regions share tiles),
 * keeping only tiles that actually touch a region. Big regions → many small queries
 * instead of one query that the Overpass server would time out on.
 */
export function tileBBoxes(regionSet, tileDeg) {
  const seen = new Map();
  for (const r of regionSet.regions) {
    const { s, w, n, e } = r.bbox;
    for (let a = Math.floor(s / tileDeg); a * tileDeg < n; a++) {
      for (let b = Math.floor(w / tileDeg); b * tileDeg < e; b++) {
        const key = `${a},${b}`;
        if (seen.has(key)) continue;
        const t = [
          Math.max(a * tileDeg, s), Math.max(b * tileDeg, w),
          Math.min((a + 1) * tileDeg, n), Math.min((b + 1) * tileDeg, e),
        ];
        if (tileTouches(t, r)) seen.set(key, t);
      }
    }
  }
  return [...seen.values()];
}

function tileTouches([s, w, n, e], region) {
  // Cheap test: 5×5 probe grid inside the tile, or any polygon vertex inside the tile.
  for (let i = 0; i <= 4; i++)
    for (let j = 0; j <= 4; j++)
      if (region.contains(s + ((n - s) * i) / 4, w + ((e - w) * j) / 4)) return true;
  for (const ring of region.rings)
    for (let k = 0; k < ring.length; k += 2)
      if (ring[k] >= s && ring[k] <= n && ring[k + 1] >= w && ring[k + 1] <= e) return true;
  return false;
}

class F64Buf {
  constructor(cap = 1 << 14) { this.a = new Float64Array(cap); this.n = 0; }
  push(v) {
    if (this.n === this.a.length) { const t = new Float64Array(this.a.length * 2); t.set(this.a); this.a = t; }
    this.a[this.n++] = v;
  }
  view() { return this.a.slice(0, this.n); }
}

/**
 * Streams Overpass `elements` in (tile by tile) and builds:
 *  - segments: every road segment whose midpoint is in the region, plus cumulative length
 *  - intersections: nodes whose graph degree ≥ 3 (T-junctions, crossroads, roundabout exits)
 *
 * Degree trick: each occurrence of a node in a way contributes one edge per neighbour
 * (2 in the middle of a way, 1 at an end). Two ways joined end-to-end → degree 2 (just a
 * continuation, NOT an intersection). A road ending on another road → 3. Crossroads → 4.
 * Ways are de-duplicated by id because a way crossing a tile border comes back twice.
 */
export class OsmAccumulator {
  constructor(regionSet, { wantSegments = true, wantIntersections = false } = {}) {
    this.rs = regionSet;
    this.wantSegments = wantSegments;
    this.wantIntersections = wantIntersections;
    this.seenWays = new Set();
    this.degree = new Map();
    this.interSeen = new Set();
    this.segs = new F64Buf();
    this.cum = new F64Buf();
    this.inters = new F64Buf();
    this.total = 0;
    this.wayCount = 0;
  }

  addElements(elements) {
    let nodeMap = null;
    for (const el of elements) {
      if (el.type === 'node') (nodeMap ||= new Map()).set(el.id, el);
    }
    for (const el of elements) {
      if (el.type !== 'way' || this.seenWays.has(el.id)) continue;
      this.seenWays.add(el.id);
      this.wayCount++;
      const ids = el.nodes;
      const geom = el.geometry;
      const len = geom ? geom.length : ids ? ids.length : 0;
      let pLat = NaN, pLng = NaN;
      for (let i = 0; i < len; i++) {
        let lat, lng;
        if (geom && geom[i]) { lat = geom[i].lat; lng = geom[i].lon; }
        else if (nodeMap && ids) { const nd = nodeMap.get(ids[i]); if (nd) { lat = nd.lat; lng = nd.lon; } }
        if (lat === undefined) { pLat = NaN; continue; }

        if (this.wantIntersections) {
          // Node identity: OSM id when present, otherwise the 7-decimal coordinate.
          const id = ids ? ids[i] : `${lat.toFixed(7)},${lng.toFixed(7)}`;
          const d = (this.degree.get(id) || 0) + (i > 0 ? 1 : 0) + (i < len - 1 ? 1 : 0);
          this.degree.set(id, d);
          if (d >= 3 && !this.interSeen.has(id)) {
            this.interSeen.add(id);
            if (this.rs.contains(lat, lng)) { this.inters.push(lat); this.inters.push(lng); }
          }
        }

        if (this.wantSegments && i > 0 && pLat === pLat && Math.abs(lng - pLng) < 180) {
          const mLat = (lat + pLat) / 2, mLng = (lng + pLng) / 2;
          if (this.rs.contains(mLat, mLng)) {
            const l = fastDistance(pLat, pLng, lat, lng);
            if (l > 0) {
              this.segs.push(pLat); this.segs.push(pLng); this.segs.push(lat); this.segs.push(lng);
              this.cum.push((this.total += l));
            }
          }
        }
        pLat = lat; pLng = lng;
      }
    }
  }

  finish() {
    const segments = this.segs.view();
    const cum = this.cum.view();
    const intersections = this.inters.view();
    return {
      segments,
      cum,
      intersections,
      stats: {
        ways: this.wayCount,
        segments: segments.length / 4,
        roadKm: this.total / 1000,
        intersections: intersections.length / 2,
      },
    };
  }
}
