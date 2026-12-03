// osm-core.js — OpenStreetMap (Overpass) query building and parsing.
// Pure functions; runs in the Web Worker and under Node for tests.

import { fastDistance } from './geo.js';

/** Public Overpass servers (all allow browser requests). Tiles are spread across them. */
export const OVERPASS_ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * POST one Overpass query. Starts at server `start` and moves to the next server on an error,
 * a rate limit or a timeout (a hung server must not stall anything). Works in the page,
 * in the Web Worker and in Node.
 *
 * Throws an error with `.heavy = true` when the query itself is too big — the server says
 * so in `remark` (Overpass answers HTTP 200 with partial data in that case!), or two servers
 * in a row time out — so the caller can split the area into smaller tiles.
 */
export async function fetchOverpass(query, endpoints = OVERPASS_ENDPOINTS, start = 0, timeoutMs = 90000, onBytes = null) {
  let lastErr;
  let timeouts = 0;
  for (let attempt = 0; attempt < endpoints.length * 2; attempt++) {
    const url = endpoints[(start + attempt) % endpoints.length];
    const host = new URL(url).host;
    const ctrl = new AbortController();
    // Idle timeout: a big tile that keeps streaming is fine; only silence for timeoutMs aborts.
    let timer;
    const arm = () => { clearTimeout(timer); timer = setTimeout(() => ctrl.abort(), timeoutMs); };
    arm();
    try {
      const res = await fetch(url, { method: 'POST', body: new URLSearchParams({ data: query }), signal: ctrl.signal });
      if (res.ok) {
        const json = await readJSON(res, (n) => { arm(); onBytes?.(n); });
        if (typeof json.remark === 'string' && /runtime error|timed out|out of memory/i.test(json.remark)) {
          throw Object.assign(new Error(`${host}: ${json.remark.trim().slice(0, 140)}`), { heavy: true });
        }
        return json;
      }
      lastErr = new Error(`${host} answered HTTP ${res.status}`);
      // 429 = rate limited, 502/503/504 = overloaded: give the servers a moment.
      if (res.status === 429 || res.status >= 500) await sleep(1500 * (attempt + 1));
    } catch (err) {
      if (err.heavy) throw err;
      if (err?.name === 'AbortError') {
        lastErr = new Error(`${host} timed out`);
        if (++timeouts >= 2) throw Object.assign(lastErr, { heavy: true });
      } else {
        lastErr = err;
      }
      await sleep(500);
    } finally {
      clearTimeout(timer);
    }
  }
  throw new Error(`all OpenStreetMap servers failed (last: ${lastErr?.message || lastErr})`);
}

/** Read a JSON body chunk by chunk so progress (and the idle timeout) see every chunk. */
async function readJSON(res, onChunk) {
  const reader = res.body && typeof res.body.getReader === 'function' ? res.body.getReader() : null;
  if (!reader) return res.json();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.length;
    onChunk(value.length);
  }
  const buf = new Uint8Array(size);
  let off = 0;
  for (const c of chunks) { buf.set(c, off); off += c.length; }
  return JSON.parse(new TextDecoder().decode(buf));
}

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

/**
 * One Overpass query per tile. `skel geom` = node refs + coordinates, no tags (smallest payload).
 * With `withTags`, roundabouts and one-way roads are printed with their tags (`body`), because
 * intersection grouping needs `junction=roundabout` and `oneway=*`; everything else stays `skel`.
 */
export function buildQuery([s, w, n, e], regex, { timeout = 180, withTags = false } = {}) {
  const f = (v) => +v.toFixed(6);
  const sel =
    `way["highway"~"${regex}"]["area"!="yes"]["access"!~"^(private|no)$"]` +
    `(${f(s)},${f(w)},${f(n)},${f(e)})`;
  if (!withTags) return `[out:json][timeout:${timeout}];${sel};out skel geom qt;`;
  return (
    `[out:json][timeout:${timeout}];${sel}->.a;` +
    'way.a["junction"~"^(roundabout|circular)$"]->.r;' +
    'way.a["oneway"~"^(yes|true|1|-1)$"]->.o;' +
    '(.r;.o;)->.t;(.a;- .t;)->.s;' +
    '.s out skel geom qt;.t out body geom qt;'
  );
}

/**
 * Road-data tiles: whole squares of a fixed global grid (tileDeg°) that touch an include
 * region. Tiles are never trimmed to a region, so the same area always maps to the same
 * tiles — whatever regions are drawn or combined — and tiles saved on this device are
 * reused by every later region that touches them.
 * A square touches a region when its centre is inside, or a region edge passes through its
 * interior (so small or thin regions, and narrow parts of big ones, still get their tiles).
 * A border lying exactly on a grid line doesn't pull in the empty square on the other side.
 */
export function tileBBoxes(regionSet, tileDeg) {
  const cells = new Set();
  for (const r of regionSet.regions) {
    const { s, w, n, e } = r.bbox;
    const a0 = Math.floor(s / tileDeg), a1 = Math.ceil(n / tileDeg) - 1;
    const b0 = Math.floor(w / tileDeg), b1 = Math.ceil(e / tileDeg) - 1;
    for (let a = a0; a <= a1; a++) {
      for (let b = b0; b <= b1; b++) {
        if (r.contains((a + 0.5) * tileDeg, (b + 0.5) * tileDeg)) cells.add(`${a},${b}`);
      }
    }
    // Squares crossed by an edge: rasterise each edge row by row over the grid.
    for (const ring of r.rings) {
      const len = ring.length;
      for (let i = 0, j = len - 2; i < len; j = i, i += 2) {
        const la1 = ring[j], lo1 = ring[j + 1], la2 = ring[i], lo2 = ring[i + 1];
        const laMin = Math.min(la1, la2), laMax = Math.max(la1, la2);
        // Half-open ranges: floor(min) … ceil(max) − 1 touches only squares whose inside the edge crosses.
        for (let a = Math.floor(laMin / tileDeg); a <= Math.max(Math.floor(laMin / tileDeg), Math.ceil(laMax / tileDeg) - 1); a++) {
          if (la1 === la2 && Number.isInteger(la1 / tileDeg)) break; // lies on a grid line
          let loA, loB;
          if (la1 === la2) {
            loA = Math.min(lo1, lo2); loB = Math.max(lo1, lo2);
          } else {
            const y0 = Math.max(laMin, a * tileDeg), y1 = Math.min(laMax, (a + 1) * tileDeg);
            const x0 = lo1 + ((y0 - la1) * (lo2 - lo1)) / (la2 - la1);
            const x1 = lo1 + ((y1 - la1) * (lo2 - lo1)) / (la2 - la1);
            loA = Math.min(x0, x1); loB = Math.max(x0, x1);
          }
          if (loA === loB && Number.isInteger(loA / tileDeg)) continue; // lies on a grid line
          for (let b = Math.floor(loA / tileDeg); b <= Math.max(Math.floor(loA / tileDeg), Math.ceil(loB / tileDeg) - 1); b++) cells.add(`${a},${b}`);
        }
      }
    }
  }
  return [...cells].map((k) => {
    const [a, b] = k.split(',').map(Number);
    return [a * tileDeg, b * tileDeg, (a + 1) * tileDeg, (b + 1) * tileDeg];
  });
}

class F64Buf {
  constructor(cap = 1 << 14) { this.a = new Float64Array(cap); this.n = 0; }
  push(v) {
    if (this.n === this.a.length) { const t = new Float64Array(this.a.length * 2); t.set(this.a); this.a = t; }
    this.a[this.n++] = v;
  }
  view() { return this.a.slice(0, this.n); }
}

const IN = 1, OUT = 2; // traffic direction of an edge relative to the node (0 = two-way)
const D2R = Math.PI / 180;

function flatBearing(lat1, lng1, lat2, lng2) {
  return Math.atan2((lng2 - lng1) * Math.cos(lat1 * D2R), lat2 - lat1) / D2R;
}
function angleDiff(a, b) {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
}

/**
 * A degree-3 node where a two-way road splits into a pair of one-way carriageways
 * (start/end of a divided road). Not a junction: the two one-way branches carry traffic
 * in opposite directions (one in, one out) and leave the node at a narrow angle.
 * A side road meeting a one-way street also has one IN + one OUT edge, but those point
 * in opposite directions (~180°), so it is still counted.
 */
function isCarriagewaySplit(edges) {
  if (!edges || edges.length !== 3 || edges.some((e) => e.rb)) return false;
  for (let a = 0; a < 3; a++) {
    for (let b = a + 1; b < 3; b++) {
      const A = edges[a], B = edges[b], C = edges[3 - a - b];
      if (A.flow && B.flow && A.flow !== B.flow && !C.flow && angleDiff(A.brg, B.brg) < 60) return true;
    }
  }
  return false;
}

/**
 * Streams Overpass `elements` in (tile by tile) and builds:
 *  - segments: every road segment whose midpoint is in the region, plus cumulative length
 *  - intersections: grouped road junctions → [lat, lng, radius] triplets
 *
 * Junction = node with graph degree ≥ 3 (each occurrence of a node in a way adds one edge
 * per neighbour: 2 mid-way, 1 at an end). Two ways joined end-to-end → degree 2 → not a
 * junction. Then, so that one real-world intersection = one pin:
 *  1. carriageway split points are dropped (see isCarriagewaySplit)
 *  2. every node of a roundabout is merged into one cluster (all its exits = one intersection)
 *  3. junctions connected by a road piece ≤ mergeMeters long are merged (the 2–4 nodes where
 *     a divided road crosses another road), as long as the cluster stays ≤ 4 × mergeMeters wide
 * Ways are de-duplicated by id because a way crossing a tile border comes back twice.
 */
/**
 * Overpass elements → plain ways { id, ids, lat, lng, ow, rb }.
 * Node identity is the OSM node id, or the 7-decimal coordinate when ids are missing.
 */
export function elementsToWays(elements) {
  let nodeMap = null;
  for (const el of elements) {
    if (el.type === 'node') (nodeMap ||= new Map()).set(el.id, el);
  }
  const out = [];
  for (const el of elements) {
    if (el.type !== 'way') continue;
    const refs = el.nodes, geom = el.geometry;
    const len = geom ? geom.length : refs ? refs.length : 0;
    const ids = [], lat = [], lng = [];
    for (let i = 0; i < len; i++) {
      let la, lo;
      if (geom && geom[i]) { la = geom[i].lat; lo = geom[i].lon; }
      else if (nodeMap && refs) { const nd = nodeMap.get(refs[i]); if (nd) { la = nd.lat; lo = nd.lon; } }
      if (la === undefined) continue;
      ids.push(refs && refs.length === len ? refs[i] : `${la.toFixed(7)},${lo.toFixed(7)}`);
      lat.push(la);
      lng.push(lo);
    }
    const tags = el.tags || {};
    const rb = /^(roundabout|circular)$/.test(tags.junction || '');
    const o = tags.oneway;
    const ow = o === '-1' ? -1 : o === 'yes' || o === 'true' || o === '1' || rb ? 1 : 0;
    out.push({ id: el.id, ids, lat, lng, ow, rb });
  }
  return out;
}

/**
 * Ways → compact typed arrays for the on-device tile cache: 16 bytes per point
 * (node id + lat/lng as integers of 1e-7°, OSM's own precision) instead of ~70 bytes of
 * Overpass JSON, and no JSON parsing when reloaded. Null when node ids aren't numeric.
 */
export function toCompact(ways) {
  let total = 0;
  for (const w of ways) {
    if (w.ids.length && typeof w.ids[0] !== 'number') return null;
    total += w.ids.length;
  }
  const c = {
    wayIds: new Float64Array(ways.length), wayLen: new Uint32Array(ways.length), wayFlags: new Uint8Array(ways.length),
    nodeIds: new Float64Array(total), lat: new Int32Array(total), lng: new Int32Array(total),
  };
  let k = 0;
  ways.forEach((w, i) => {
    c.wayIds[i] = w.id;
    c.wayLen[i] = w.ids.length;
    c.wayFlags[i] = (w.rb ? 1 : 0) | (w.ow === 1 ? 2 : w.ow === -1 ? 4 : 0);
    for (let j = 0; j < w.ids.length; j++, k++) {
      c.nodeIds[k] = w.ids[j];
      c.lat[k] = Math.round(w.lat[j] * 1e7);
      c.lng[k] = Math.round(w.lng[j] * 1e7);
    }
  });
  return c;
}

export function compactToWays(c) {
  const out = [];
  let k = 0;
  for (let i = 0; i < c.wayIds.length; i++) {
    const n = c.wayLen[i], f = c.wayFlags[i];
    const lat = new Float64Array(n), lng = new Float64Array(n);
    for (let j = 0; j < n; j++) { lat[j] = c.lat[k + j] / 1e7; lng[j] = c.lng[k + j] / 1e7; }
    out.push({ id: c.wayIds[i], ids: c.nodeIds.subarray(k, k + n), lat, lng, rb: Boolean(f & 1), ow: f & 2 ? 1 : f & 4 ? -1 : 0 });
    k += n;
  }
  return out;
}

export class OsmAccumulator {
  constructor(regionSet, {
    wantSegments = true, wantIntersections = false,
    mergeMeters = 50, groupRoundabouts = true, maxRoundaboutMeters = 300,
  } = {}) {
    Object.assign(this, { wantSegments, wantIntersections, mergeMeters, groupRoundabouts, maxRoundaboutMeters });
    this.rs = regionSet;
    this.seenWays = new Set();
    this.degree = new Map();
    this.ways = [];
    this.segs = new F64Buf();
    this.cum = new F64Buf();
    this.total = 0;
    this.wayCount = 0;
  }

  addElements(elements) {
    for (const w of elementsToWays(elements)) this.addWay(w);
  }

  addCompact(c) {
    for (const w of compactToWays(c)) this.addWay(w);
  }

  addWay({ id, ids, lat, lng, ow, rb }) {
    if (this.seenWays.has(id)) return; // a way crossing a tile border comes back twice
    this.seenWays.add(id);
    this.wayCount++;
    const n = ids.length;

    if (this.wantSegments) {
      for (let i = 1; i < n; i++) {
        if (Math.abs(lng[i] - lng[i - 1]) >= 180) continue;
        if (!this.rs.contains((lat[i] + lat[i - 1]) / 2, (lng[i] + lng[i - 1]) / 2)) continue;
        const l = fastDistance(lat[i - 1], lng[i - 1], lat[i], lng[i]);
        if (l > 0) {
          this.segs.push(lat[i - 1]); this.segs.push(lng[i - 1]); this.segs.push(lat[i]); this.segs.push(lng[i]);
          this.cum.push((this.total += l));
        }
      }
    }

    if (this.wantIntersections && n > 1) {
      for (let i = 0; i < n; i++) {
        this.degree.set(ids[i], (this.degree.get(ids[i]) || 0) + (i > 0 ? 1 : 0) + (i < n - 1 ? 1 : 0));
      }
      this.ways.push({ ids, lat, lng, ow, rb });
    }
  }

  finish() {
    const segments = this.segs.view();
    const cum = this.cum.view();
    const inter = this.wantIntersections ? this._intersections() : { list: new Float64Array(0), stats: {} };
    return {
      segments,
      cum,
      intersections: inter.list,
      stats: {
        ways: this.wayCount,
        segments: segments.length / 4,
        roadKm: this.total / 1000,
        ...inter.stats,
      },
    };
  }

  _intersections() {
    const deg = this.degree;

    // 1) Incident edges of degree-3 nodes → find carriageway splits.
    const edges3 = new Map();
    for (const w of this.ways) {
      const n = w.ids.length;
      for (let i = 0; i < n; i++) {
        const id = w.ids[i];
        if (deg.get(id) !== 3) continue;
        let arr = edges3.get(id);
        if (!arr) edges3.set(id, (arr = []));
        const flowPrev = w.ow === 0 ? 0 : w.ow === 1 ? IN : OUT;
        const flowNext = w.ow === 0 ? 0 : w.ow === 1 ? OUT : IN;
        if (i > 0) arr.push({ brg: flatBearing(w.lat[i], w.lng[i], w.lat[i - 1], w.lng[i - 1]), flow: flowPrev, rb: w.rb });
        if (i < n - 1) arr.push({ brg: flatBearing(w.lat[i], w.lng[i], w.lat[i + 1], w.lng[i + 1]), flow: flowNext, rb: w.rb });
      }
    }
    const J = new Set();
    let splits = 0;
    for (const [id, d] of deg) {
      if (d < 3) continue;
      if (d === 3 && isCarriagewaySplit(edges3.get(id))) { splits++; continue; }
      J.add(id);
    }

    // 2) Union-find over junction nodes (+ roundabout ring nodes).
    const parent = new Map();
    const info = new Map(); // root → { sLat, sLng, n, s, nn, w, e, j, rb }
    let junctionNodes = 0;
    const find = (x) => {
      let r = x;
      while (parent.get(r) !== r) r = parent.get(r);
      while (parent.get(x) !== r) { const nx = parent.get(x); parent.set(x, r); x = nx; }
      return r;
    };
    const add = (id, la, lo) => {
      if (parent.has(id)) return;
      parent.set(id, id);
      const j = J.has(id) ? 1 : 0;
      if (j && this.rs.contains(la, lo)) junctionNodes++;
      info.set(id, { sLat: la, sLng: lo, n: 1, s: la, nn: la, w: lo, e: lo, j, rb: false });
    };
    const union = (a, b, cap) => {
      let ra = find(a), rb = find(b);
      if (ra === rb) return;
      let A = info.get(ra), B = info.get(rb);
      const s = Math.min(A.s, B.s), nn = Math.max(A.nn, B.nn), w = Math.min(A.w, B.w), e = Math.max(A.e, B.e);
      if (cap && fastDistance(s, w, nn, e) > cap) return;
      if (A.n < B.n) { [ra, rb] = [rb, ra]; [A, B] = [B, A]; }
      parent.set(rb, ra);
      Object.assign(A, { sLat: A.sLat + B.sLat, sLng: A.sLng + B.sLng, n: A.n + B.n, s, nn, w, e, j: A.j + B.j, rb: A.rb || B.rb });
      info.delete(rb);
    };

    for (const w of this.ways) {
      for (let i = 0; i < w.ids.length; i++) if (J.has(w.ids[i])) add(w.ids[i], w.lat[i], w.lng[i]);
    }

    // 3) Roundabouts → one cluster each (pieces of a split roundabout join through shared nodes).
    if (this.groupRoundabouts) {
      for (const w of this.ways) {
        if (!w.rb) continue;
        let s = 90, nn = -90, west = 180, e = -180;
        for (let i = 0; i < w.ids.length; i++) {
          s = Math.min(s, w.lat[i]); nn = Math.max(nn, w.lat[i]);
          west = Math.min(west, w.lng[i]); e = Math.max(e, w.lng[i]);
        }
        if (fastDistance(s, west, nn, e) > this.maxRoundaboutMeters) continue; // huge rotary: treat as roads
        for (let i = 0; i < w.ids.length; i++) {
          add(w.ids[i], w.lat[i], w.lng[i]);
          if (i > 0) union(w.ids[i - 1], w.ids[i], 0);
        }
        info.get(find(w.ids[0])).rb = true;
      }
    }

    // 4) Divided roads / complex junctions: junctions linked by a short road piece.
    const D = this.mergeMeters;
    if (D > 0) {
      const cap = 4 * D;
      for (const w of this.ways) {
        let last = null, dist = 0;
        for (let i = 0; i < w.ids.length; i++) {
          if (i > 0) dist += fastDistance(w.lat[i - 1], w.lng[i - 1], w.lat[i], w.lng[i]);
          const id = w.ids[i];
          if (!J.has(id)) continue;
          if (last !== null && dist <= D) union(last, id, cap);
          last = id;
          dist = 0;
        }
      }
    }

    // 5) One intersection per cluster that contains at least one junction.
    const out = new F64Buf();
    let count = 0, roundabouts = 0;
    for (const c of info.values()) {
      if (!c.j) continue;
      const la = c.sLat / c.n, lo = c.sLng / c.n;
      if (!this.rs.contains(la, lo)) continue;
      out.push(la); out.push(lo); out.push(fastDistance(c.s, c.w, c.nn, c.e) / 2);
      count++;
      if (c.rb) roundabouts++;
    }
    return { list: out.view(), stats: { junctionNodes, splitsIgnored: splits, intersections: count, roundabouts } };
  }
}

const MIN_TILE_DEG = 0.0625; // smallest tile we split down to

/**
 * Download all roads for a RegionSet into an OsmAccumulator.
 *
 * - Tiles already saved on this device (`cache`, see tile-cache.js) load without any server.
 *   Each downloaded tile is saved right away, so a failed download resumes where it stopped.
 * - Every tile is fetched with the same query (tags for roundabouts/one-way roads included),
 *   so "along roads" and "intersections" share saved tiles.
 * - Lanes: 2 on each of the first two servers + 1 on the third. A slow server only slows its
 *   own lanes; failing lanes move on to the next server.
 * - A tile that is too heavy, or that every server fails on, is retried as 4 smaller tiles
 *   (down to MIN_TILE_DEG); the split is remembered so the next run skips straight to it.
 */
export async function downloadRoads({
  regionSet, regex, tileDeg, wantSegments, wantIntersections,
  endpoints = OVERPASS_ENDPOINTS, onProgress = () => {}, fetcher = fetchOverpass, cache = null,
}) {
  const queue = tileBBoxes(regionSet, tileDeg);
  const acc = new OsmAccumulator(regionSet, { wantSegments, wantIntersections });
  let total = queue.length, done = 0, active = 0, splits = 0, cached = 0, bytes = 0, lastReport = 0;
  const report = () => onProgress({ done, total, ways: acc.wayCount, splits, cached, bytes });
  const onBytes = (n) => {
    bytes += n;
    const now = Date.now();
    if (now - lastReport > 250) { lastReport = now; report(); }
  };
  const split = ([s, w, n, e]) => {
    const ms = (s + n) / 2, mw = (w + e) / 2;
    queue.push([s, w, ms, mw], [s, mw, ms, e], [ms, w, n, mw], [ms, mw, n, e]);
    total += 3;
    splits++;
  };
  const lane = async (start) => {
    while (queue.length || active) {
      const tile = queue.shift();
      if (!tile) { await sleep(100); continue; } // another lane may still split a tile
      active++;
      try {
        const saved = cache ? await cache.get(regex, tile).catch(() => null) : null;
        if (saved === 'split') {
          split(tile);
        } else if (saved) {
          acc.addCompact(saved);
          cached++;
          done++;
        } else {
          const json = await fetcher(buildQuery(tile, regex, { withTags: true }), endpoints, start, undefined, onBytes);
          const ways = elementsToWays(json.elements || []);
          for (const w of ways) acc.addWay(w);
          if (cache) { const c = toCompact(ways); if (c) cache.put(regex, tile, c).catch(() => {}); }
          done++;
        }
      } catch (err) {
        const [s, w, n, e] = tile;
        if (n - s <= MIN_TILE_DEG && e - w <= MIN_TILE_DEG) throw err;
        // Remember only real "too heavy" splits; a split caused by a server outage would
        // otherwise make every later download use many more, smaller requests.
        if (err.heavy) cache?.markSplit(regex, tile).catch(() => {});
        split(tile);
      } finally {
        active--;
      }
      report();
    }
  };
  const starts = endpoints.length >= 3 ? [0, 1, 0, 1, 2] : endpoints.map((_, i) => i);
  await Promise.all(starts.map((i) => lane(i)));
  return acc;
}
