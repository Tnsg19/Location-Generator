// geo.js — pure geometry helpers. No Google dependency, so it also runs inside the
// OSM Web Worker and under Node for tests.

export const EARTH_R = 6371008.8; // mean Earth radius, metres
const D2R = Math.PI / 180;
const R2D = 180 / Math.PI;

/* ------------------------------------------------------------------ distances */

/** Great-circle distance in metres. */
export function haversine(lat1, lng1, lat2, lng2) {
  const dLat = (lat2 - lat1) * D2R;
  const dLng = (lng2 - lng1) * D2R;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * D2R) * Math.cos(lat2 * D2R) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_R * Math.asin(Math.min(1, Math.sqrt(a)));
}

/** Equirectangular distance — ~10x cheaper, accurate for road segments (< a few km). */
export function fastDistance(lat1, lng1, lat2, lng2) {
  const x = (lng2 - lng1) * D2R * Math.cos((lat1 + lat2) * 0.5 * D2R);
  const y = (lat2 - lat1) * D2R;
  return EARTH_R * Math.sqrt(x * x + y * y);
}

/** Initial bearing from point 1 to point 2, degrees 0..360. */
export function bearing(lat1, lng1, lat2, lng2) {
  const p1 = lat1 * D2R;
  const p2 = lat2 * D2R;
  const dl = (lng2 - lng1) * D2R;
  const y = Math.sin(dl) * Math.cos(p2);
  const x = Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl);
  return normHeading(Math.atan2(y, x) * R2D);
}

export function normHeading(h) {
  return ((h % 360) + 360) % 360;
}

/* ---------------------------------------------------------------------- rings */
// A ring is a Float64Array [lat0, lng0, lat1, lng1, ...] without the closing duplicate.

export function toFlatRing(points) {
  let pts = points.map((p) => (Array.isArray(p) ? p : [p.lat, p.lng]));
  if (pts.length > 1) {
    const a = pts[0];
    const b = pts[pts.length - 1];
    if (a[0] === b[0] && a[1] === b[1]) pts = pts.slice(0, -1);
  }
  const out = new Float64Array(pts.length * 2);
  for (let i = 0; i < pts.length; i++) {
    out[2 * i] = pts[i][0];
    out[2 * i + 1] = pts[i][1];
  }
  return out;
}

/** Spherical ring area in m² (same formula OpenLayers / Google geometry use). */
export function ringArea(ring) {
  const n = ring.length / 2;
  if (n < 3) return 0;
  let area = 0;
  for (let i = 0; i < n; i++) {
    const k = (i + 1) % n;
    area +=
      (ring[2 * k + 1] - ring[2 * i + 1]) * D2R *
      (2 + Math.sin(ring[2 * i] * D2R) + Math.sin(ring[2 * k] * D2R));
  }
  return Math.abs((area * EARTH_R * EARTH_R) / 2);
}

/** Plain even-odd ray cast over all rings (reference implementation, O(vertices)). */
export function pointInRings(lat, lng, rings) {
  let inside = false;
  for (const ring of rings) {
    const n = ring.length;
    for (let i = 0, j = n - 2; i < n; j = i, i += 2) {
      const yi = ring[i], xi = ring[i + 1], yj = ring[j], xj = ring[j + 1];
      if (yi > lat !== yj > lat && lng < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
    }
  }
  return inside;
}

function orient(ax, ay, bx, by, px, py) {
  return (bx - ax) * (py - ay) - (by - ay) * (px - ax);
}

/* --------------------------------------------------------------------- Region */

/**
 * One polygon (outer ring + optional holes, even-odd rule) with a grid index so that
 * contains() is ~O(1) even for country outlines with tens of thousands of vertices.
 *
 * Index: the bbox is cut into N×N cells. For every cell we store (a) whether the cell
 * centre is inside (computed once per row with a scanline) and (b) the polygon edges
 * that touch the cell. A query starts from the centre's known state and flips it for
 * every edge crossed by the short segment centre→point; only that cell's edges can be
 * crossed, so the cost is a handful of orientation tests.
 */
export class Region {
  constructor(rings, { gridRes } = {}) {
    this.rings = rings
      .map((r) => (r instanceof Float64Array ? r : toFlatRing(r)))
      .filter((r) => r.length >= 6);
    let s = 90, n = -90, w = 180, e = -180;
    for (const r of this.rings) {
      for (let i = 0; i < r.length; i += 2) {
        if (r[i] < s) s = r[i];
        if (r[i] > n) n = r[i];
        if (r[i + 1] < w) w = r[i + 1];
        if (r[i + 1] > e) e = r[i + 1];
      }
    }
    this.bbox = { s, w, n, e };
    let area = this.rings[0] ? ringArea(this.rings[0]) : 0;
    for (let k = 1; k < this.rings.length; k++) area -= ringArea(this.rings[k]);
    this.area = Math.max(0, area);
    this.vertexCount = this.rings.reduce((a, r) => a + r.length / 2, 0);
    if (this.rings.length) this._buildIndex(gridRes);
  }

  _buildIndex(res) {
    const E = this.vertexCount;
    const edges = new Float64Array(E * 4);
    let k = 0;
    for (const r of this.rings) {
      const n = r.length;
      for (let i = 0, j = n - 2; i < n; j = i, i += 2) {
        edges[k++] = r[j]; edges[k++] = r[j + 1]; edges[k++] = r[i]; edges[k++] = r[i + 1];
      }
    }
    const { s, w, n, e } = this.bbox;
    const N = res ?? Math.max(16, Math.min(512, Math.ceil(Math.sqrt(E) * 4)));
    const nx = N, ny = N;
    const cw = (e - w) / nx || 1e-9;
    const ch = (n - s) / ny || 1e-9;
    const cells = new Array(nx * ny);
    const eps = 1e-9;

    // Rasterise each edge row by row (exact lng span inside each lat band).
    for (let ei = 0; ei < E; ei++) {
      const la1 = edges[4 * ei], lo1 = edges[4 * ei + 1], la2 = edges[4 * ei + 2], lo2 = edges[4 * ei + 3];
      const laMin = Math.min(la1, la2), laMax = Math.max(la1, la2);
      const j0 = clampI(Math.floor((laMin - s) / ch - eps), 0, ny - 1);
      const j1 = clampI(Math.floor((laMax - s) / ch + eps), 0, ny - 1);
      for (let j = j0; j <= j1; j++) {
        let loA, loB;
        if (la1 === la2) {
          loA = Math.min(lo1, lo2); loB = Math.max(lo1, lo2);
        } else {
          const b0 = Math.max(laMin, s + j * ch), b1 = Math.min(laMax, s + (j + 1) * ch);
          const x0 = lo1 + ((b0 - la1) * (lo2 - lo1)) / (la2 - la1);
          const x1 = lo1 + ((b1 - la1) * (lo2 - lo1)) / (la2 - la1);
          loA = Math.min(x0, x1); loB = Math.max(x0, x1);
        }
        const i0 = clampI(Math.floor((loA - w) / cw - eps), 0, nx - 1);
        const i1 = clampI(Math.floor((loB - w) / cw + eps), 0, nx - 1);
        for (let i = i0; i <= i1; i++) (cells[j * nx + i] ||= []).push(ei);
      }
    }

    // Scanline through every row's centre latitude → inside/outside state of each cell centre.
    const state = new Uint8Array(nx * ny);
    const xs = [];
    for (let j = 0; j < ny; j++) {
      const lat = s + (j + 0.5) * ch;
      xs.length = 0;
      for (let ei = 0; ei < E; ei++) {
        const la1 = edges[4 * ei], la2 = edges[4 * ei + 2];
        if (la1 > lat !== la2 > lat) {
          const lo1 = edges[4 * ei + 1], lo2 = edges[4 * ei + 3];
          xs.push(lo1 + ((lat - la1) * (lo2 - lo1)) / (la2 - la1));
        }
      }
      xs.sort((a, b) => a - b);
      let p = 0;
      for (let i = 0; i < nx; i++) {
        const lng = w + (i + 0.5) * cw;
        while (p < xs.length && xs[p] < lng) p++;
        state[j * nx + i] = p & 1;
      }
    }
    Object.assign(this, { edges, nx, ny, cw, ch, cells, state });
  }

  contains(lat, lng) {
    const b = this.bbox;
    if (!this.rings.length || lat < b.s || lat > b.n || lng < b.w || lng > b.e) return false;
    const i = clampI(Math.floor((lng - b.w) / this.cw), 0, this.nx - 1);
    const j = clampI(Math.floor((lat - b.s) / this.ch), 0, this.ny - 1);
    const idx = j * this.nx + i;
    let inside = this.state[idx] === 1;
    const list = this.cells[idx];
    if (!list) return inside;
    const cy = b.s + (j + 0.5) * this.ch;
    const cx = b.w + (i + 0.5) * this.cw;
    const ed = this.edges;
    for (let t = 0; t < list.length; t++) {
      const q = 4 * list[t];
      const ay = ed[q], ax = ed[q + 1], by = ed[q + 2], bx = ed[q + 3];
      const d1 = orient(ax, ay, bx, by, cx, cy) > 0;
      const d2 = orient(ax, ay, bx, by, lng, lat) > 0;
      if (d1 === d2) continue;
      const d3 = orient(cx, cy, lng, lat, ax, ay) > 0;
      const d4 = orient(cx, cy, lng, lat, bx, by) > 0;
      if (d3 !== d4) inside = !inside;
    }
    return inside;
  }

  /** Area-uniform random point (uniform on the sphere, rejection-sampled in the bbox). */
  randomPoint(rng = Math.random, maxTries = 100000) {
    const { s, n, w, e } = this.bbox;
    const z1 = Math.sin(s * D2R), z2 = Math.sin(n * D2R);
    for (let t = 0; t < maxTries; t++) {
      const lat = Math.asin(z1 + rng() * (z2 - z1)) * R2D;
      const lng = w + rng() * (e - w);
      if (this.contains(lat, lng)) return { lat, lng };
    }
    return null;
  }
}

function clampI(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

/**
 * Include regions (drawn shapes, country parts…) weighted by area, minus exclude regions.
 * A point is "in" the set when it is inside any include region and inside no exclude region.
 */
export class RegionSet {
  constructor(regions, excludes = []) {
    this.regions = regions.filter((r) => r.area > 0);
    this.excludes = excludes.filter((r) => r.area > 0);
    this.cum = [];
    let acc = 0;
    for (const r of this.regions) this.cum.push((acc += r.area));
    this.area = acc; // include area (exclusions not subtracted)
    let s = 90, n = -90, w = 180, e = -180;
    for (const r of this.regions) {
      s = Math.min(s, r.bbox.s); n = Math.max(n, r.bbox.n);
      w = Math.min(w, r.bbox.w); e = Math.max(e, r.bbox.e);
    }
    this.bbox = { s, w, n, e };
  }

  static fromTransfer({ inc, exc = [] }) {
    return new RegionSet(inc.map((rings) => new Region(rings)), exc.map((rings) => new Region(rings)));
  }

  toTransfer() {
    return { inc: this.regions.map((r) => r.rings), exc: this.excludes.map((r) => r.rings) };
  }

  excluded(lat, lng) {
    for (const r of this.excludes) if (r.contains(lat, lng)) return true;
    return false;
  }

  contains(lat, lng) {
    for (const r of this.regions) if (r.contains(lat, lng)) return !this.excluded(lat, lng);
    return false;
  }

  randomPoint(rng = Math.random, maxTries = 1000) {
    if (!this.regions.length) return null;
    for (let t = 0; t < maxTries; t++) {
      const x = rng() * this.area;
      let lo = 0, hi = this.cum.length - 1;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (this.cum[mid] > x) hi = mid; else lo = mid + 1;
      }
      const p = this.regions[lo].randomPoint(rng);
      if (p && !this.excluded(p.lat, p.lng)) return p;
    }
    return null;
  }
}

/** Point reached by travelling `dist` metres from (lat,lng) on bearing `brg`. */
export function destination(lat, lng, brg, dist) {
  const d = dist / EARTH_R, t = brg * D2R, p1 = lat * D2R, l1 = lng * D2R;
  const p2 = Math.asin(Math.sin(p1) * Math.cos(d) + Math.cos(p1) * Math.sin(d) * Math.cos(t));
  const l2 = l1 + Math.atan2(Math.sin(t) * Math.sin(d) * Math.cos(p1), Math.cos(d) - Math.sin(p1) * Math.sin(p2));
  return [p2 * R2D, ((l2 * R2D + 540) % 360) - 180];
}

/** Circle as a polygon ring [[lat,lng], ...] with `n` vertices. */
export function circleRing(lat, lng, radiusM, n = 72) {
  const out = [];
  for (let i = 0; i < n; i++) out.push(destination(lat, lng, (360 * i) / n, radiusM));
  return out;
}

/* ------------------------------------------------------------ duplicate check */

/**
 * O(1) "is there already a pin within `rangeMeters`?" check.
 * Points are mapped to 3-D unit vectors and hashed into cubes whose edge equals the
 * chord length of the range, so only the 27 neighbouring cubes need checking.
 * Works everywhere (poles, antimeridian) without special cases.
 */
export class DupGrid {
  constructor(rangeMeters) {
    this.range = rangeMeters;
    this.enabled = rangeMeters > 0;
    this.chord = 2 * Math.sin(Math.min(Math.PI, rangeMeters / EARTH_R) / 2);
    this.cell = this.chord || 1;
    this.c2 = this.chord * this.chord;
    this.map = new Map();
    this.size = 0;
  }

  _xyz(lat, lng) {
    const p = lat * D2R, l = lng * D2R, c = Math.cos(p);
    return [c * Math.cos(l), c * Math.sin(l), Math.sin(p)];
  }

  has(lat, lng) {
    if (!this.enabled) return false;
    const [x, y, z] = this._xyz(lat, lng);
    const i = Math.floor(x / this.cell), j = Math.floor(y / this.cell), k = Math.floor(z / this.cell);
    for (let di = -1; di <= 1; di++)
      for (let dj = -1; dj <= 1; dj++)
        for (let dk = -1; dk <= 1; dk++) {
          const bucket = this.map.get(`${i + di},${j + dj},${k + dk}`);
          if (!bucket) continue;
          for (let t = 0; t < bucket.length; t += 3) {
            const dx = bucket[t] - x, dy = bucket[t + 1] - y, dz = bucket[t + 2] - z;
            if (dx * dx + dy * dy + dz * dz < this.c2) return true;
          }
        }
    return false;
  }

  add(lat, lng) {
    this.size++;
    if (!this.enabled) return;
    const [x, y, z] = this._xyz(lat, lng);
    const key = `${Math.floor(x / this.cell)},${Math.floor(y / this.cell)},${Math.floor(z / this.cell)}`;
    const bucket = this.map.get(key);
    if (bucket) bucket.push(x, y, z); else this.map.set(key, [x, y, z]);
  }
}

/* ----------------------------------------------------------- road sampling */

/**
 * Uniform-by-length sampling along road polylines.
 * segs = Float64Array [lat1, lng1, lat2, lng2, ...]; cum = running length (m).
 * One sample = one binary search over the prefix sums: O(log n).
 */
export class LineSampler {
  constructor(segs, cum) {
    this.segs = segs;
    const n = segs.length / 4;
    if (!cum) {
      cum = new Float64Array(n);
      let acc = 0;
      for (let i = 0; i < n; i++) {
        acc += fastDistance(segs[4 * i], segs[4 * i + 1], segs[4 * i + 2], segs[4 * i + 3]);
        cum[i] = acc;
      }
    }
    this.cum = cum;
    this.count = n;
    this.total = n ? cum[n - 1] : 0;
  }

  sample(rng = Math.random) {
    if (!this.count) return null;
    const t = rng() * this.total;
    const cum = this.cum;
    let lo = 0, hi = this.count - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (cum[mid] > t) hi = mid; else lo = mid + 1;
    }
    const prev = lo ? cum[lo - 1] : 0;
    const len = cum[lo] - prev;
    const f = len > 0 ? (t - prev) / len : 0;
    const s = this.segs, q = 4 * lo;
    const lat1 = s[q], lng1 = s[q + 1], lat2 = s[q + 2], lng2 = s[q + 3];
    return {
      lat: lat1 + f * (lat2 - lat1),
      lng: lng1 + f * (lng2 - lng1),
      bearing: bearing(lat1, lng1, lat2, lng2),
    };
  }
}

/* -------------------------------------------------------------------- misc */

/** Lazy Fisher–Yates: returns next() that yields 0..n-1 in random order, O(1) per draw. */
export function shuffledIndices(n, rng = Math.random) {
  const idx = new Uint32Array(n);
  for (let i = 0; i < n; i++) idx[i] = i;
  let left = n;
  return () => {
    if (left === 0) return -1;
    const j = Math.floor(rng() * left);
    left--;
    const v = idx[j];
    idx[j] = idx[left];
    idx[left] = v;
    return v;
  };
}

/** Small seedable PRNG (tests / reproducible runs). */
export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** GeoJSON (Feature/Collection/Polygon/MultiPolygon) → [[ring:[[lat,lng],...], hole, ...], ...] */
export function geojsonPolygons(gj) {
  const out = [];
  const flip = (ring) => ring.map(([lng, lat]) => [lat, lng]);
  const visit = (g) => {
    if (!g) return;
    switch (g.type) {
      case 'FeatureCollection': g.features.forEach(visit); break;
      case 'Feature': visit(g.geometry); break;
      case 'GeometryCollection': g.geometries.forEach(visit); break;
      case 'Polygon': out.push(g.coordinates.map(flip)); break;
      case 'MultiPolygon': g.coordinates.forEach((p) => out.push(p.map(flip))); break;
      default: break;
    }
  };
  visit(gj);
  return out;
}

/**
 * GeoJSON → one entry per Feature: { name, kind, enabled, count, polys }.
 * Keeps the properties this app writes on export (name/kind/enabled/count) so a saved
 * region file loads back as it was; other files fall back to common name properties.
 */
export function geojsonFeatures(gj, fallbackName = 'Region') {
  const feats = gj?.type === 'FeatureCollection' ? gj.features : gj?.type === 'Feature' ? [gj] : [{ geometry: gj, properties: {} }];
  const out = [];
  feats.forEach((f, i) => {
    const polys = geojsonPolygons(f?.geometry);
    if (!polys.length) return;
    const p = f.properties || {};
    out.push({
      name: String(p.name ?? p.NAME ?? p.ADMIN ?? p.NAME_EN ?? (feats.length > 1 ? `${fallbackName} ${i + 1}` : fallbackName)),
      kind: p.kind === 'exclude' ? 'exclude' : 'include',
      enabled: p.enabled !== false,
      count: Number.isFinite(p.count) ? p.count : null,
      polys,
    });
  });
  return out;
}

/** Regions → GeoJSON FeatureCollection (rings closed, [lng, lat] order). */
export function regionsToGeoJSON(regions) {
  return {
    type: 'FeatureCollection',
    features: regions.map((r) => ({
      type: 'Feature',
      properties: { name: r.name, kind: r.kind, enabled: r.enabled, count: r.count ?? null },
      geometry: {
        type: 'MultiPolygon',
        coordinates: r.parts.map((rings) => rings.map((ring) => {
          const c = ring.map(([lat, lng]) => [+lng.toFixed(6), +lat.toFixed(6)]);
          if (c.length && (c[0][0] !== c[c.length - 1][0] || c[0][1] !== c[c.length - 1][1])) c.push(c[0]);
          return c;
        })),
      },
    })),
  };
}

export function formatArea(m2) {
  const km2 = m2 / 1e6;
  if (km2 < 1) return `${Math.round(m2).toLocaleString()} m²`;
  return `${Math.round(km2).toLocaleString()} km²`;
}
