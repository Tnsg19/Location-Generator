// pin-layer.js — every pin on ONE <canvas> overlay, in two display modes:
//
//  - 'pins'  : individual dots, except where ≥ 3 pins would overlap on screen: those are drawn
//              as one circle with the count (automatic clusters). Clicking a cluster zooms into
//              it; zooming in splits clusters back into pins. The cluster grid is fixed in map
//              space for each whole zoom level, so clusters don't jump while panning or during
//              fractional (vector-map) zooming.
//  - 'heat'  : a density heatmap.
//
// Cost per frame is one pass over the pins (bucketing, ~1 ms per 30,000) plus a bounded
// number of draws (at most ~2 per grid cell), so it stays smooth with hundreds of thousands
// of pins. Each pin keeps its Web Mercator world coordinates, computed once.

const TILE = 256;
const CELL = 44;        // cluster grid cell, screen px at the whole zoom level
const CLUSTER_MIN = 3;  // pins in one cell drawn as a cluster
const HEAT_CELL = 4;    // heatmap resolution, screen px
const HEAT_R = 5;       // heatmap blur radius, in heat cells (≈ 20 px)

/** Web Mercator "world" coordinates (0..256) — same space as Google's projection at zoom 0. */
export function worldXY(lat, lng) {
  const s = Math.min(0.9999, Math.max(-0.9999, Math.sin((lat * Math.PI) / 180)));
  return [((lng + 180) / 360) * TILE, (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * TILE];
}

export function worldToLatLng(wx, wy) {
  return { lat: (Math.atan(Math.sinh(Math.PI * (1 - (2 * wy) / TILE))) * 180) / Math.PI, lng: (wx / TILE) * 360 - 180 };
}

/** Shortest signed horizontal distance on a wrapping world of width w. */
function wrapDx(dx, w) {
  dx %= w;
  if (dx > w / 2) dx -= w;
  else if (dx < -w / 2) dx += w;
  return dx;
}

// Heatmap colour ramp: transparent → blue → green → yellow → red.
const HEAT_LUT = (() => {
  const stops = [[0, 37, 99, 235, 0], [0.12, 37, 99, 235, 120], [0.4, 16, 185, 129, 175], [0.7, 250, 204, 21, 205], [1, 239, 68, 68, 230]];
  const lut = new Uint8ClampedArray(256 * 4);
  for (let i = 0; i < 256; i++) {
    const t = i / 255;
    let k = 0;
    while (k < stops.length - 2 && t > stops[k + 1][0]) k++;
    const [t0, ...a] = stops[k], [t1, ...b] = stops[k + 1];
    const f = Math.min(1, Math.max(0, (t - t0) / (t1 - t0)));
    for (let c = 0; c < 4; c++) lut[i * 4 + c] = a[c] + (b[c] - a[c]) * f;
  }
  return lut;
})();

const fmtCount = (n) => (n < 1000 ? String(n) : n < 10000 ? `${(n / 1000).toFixed(1)}k` : `${Math.round(n / 1000)}k`);

export function createPinLayer(maps, map, { colors, radius = 4.5, mode = 'pins' } = {}) {
  class PinLayer extends maps.OverlayView {
    constructor() {
      super();
      this.pins = [];
      this.mode = mode;
      this.canvas = document.createElement('canvas');
      Object.assign(this.canvas.style, { position: 'absolute', pointerEvents: 'none', left: '0', top: '0' });
      this.ctx = this.canvas.getContext('2d');
      this.view = null; // { cx, cy, scale, w, h } of the last draw
      this.hits = { clusters: [], singles: [] };
      this.raf = 0;
      this.sprites = {};
      this.setMap(map);
    }

    sprite(color) {
      const dpr = window.devicePixelRatio || 1;
      const key = `${color}@${dpr}`;
      if (!this.sprites[key]) {
        const size = Math.ceil((radius + 2) * 2 * dpr);
        const c = document.createElement('canvas');
        c.width = c.height = size;
        const g = c.getContext('2d');
        g.scale(dpr, dpr);
        g.beginPath();
        g.arc(size / dpr / 2, size / dpr / 2, radius, 0, Math.PI * 2);
        g.fillStyle = color;
        g.fill();
        g.lineWidth = 1.5;
        g.strokeStyle = '#ffffff';
        g.stroke();
        this.sprites[key] = { img: c, size: size / dpr };
      }
      return this.sprites[key];
    }

    onAdd() {
      this.getPanes().overlayLayer.appendChild(this.canvas);
      this.listener = map.addListener('bounds_changed', () => this.schedule());
    }

    onRemove() {
      this.canvas.remove();
      this.listener?.remove();
    }

    // Maps calls draw() whenever the camera changes (every frame on vector maps):
    // redraw right away so the pins move in step with the map instead of a frame behind.
    draw() {
      if (this.raf) { cancelAnimationFrame(this.raf); this.raf = 0; }
      this.redraw();
    }

    schedule() {
      if (this.raf) return;
      this.raf = requestAnimationFrame(() => { this.raf = 0; this.redraw(); });
    }

    setMode(m) {
      this.mode = m;
      this.schedule();
    }

    add(pins) {
      for (const p of pins) [p.wx, p.wy] = worldXY(p.lat, p.lng);
      this.pins.push(...pins);
      this.schedule(); // at most one redraw per frame while pins stream in
    }

    refresh() { this.schedule(); }

    clear() {
      this.pins = [];
      this.schedule();
    }

    redraw() {
      const proj = this.getProjection();
      const center = map.getCenter();
      if (!proj || !center) return;
      const div = map.getDiv();
      const w = div.clientWidth, h = div.clientHeight;
      const dpr = window.devicePixelRatio || 1;
      const c = proj.fromLatLngToDivPixel(center);
      this.canvas.style.left = `${Math.round(c.x - w / 2)}px`;
      this.canvas.style.top = `${Math.round(c.y - h / 2)}px`;
      if (this.canvas.width !== Math.round(w * dpr) || this.canvas.height !== Math.round(h * dpr)) {
        this.canvas.width = Math.round(w * dpr);
        this.canvas.height = Math.round(h * dpr);
        this.canvas.style.width = `${w}px`;
        this.canvas.style.height = `${h}px`;
      }
      const zoom = map.getZoom();
      const scale = 2 ** zoom;
      const [wx, wy] = worldXY(center.lat(), center.lng());
      this.view = { cx: wx * scale, cy: wy * scale, scale, zoom, w, h };
      this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      this.ctx.clearRect(0, 0, w, h);
      if (this.mode === 'heat') this.paintHeat(); else this.paintPins();
      this.canvas.dataset.mode = this.mode;
    }

    /** Calls fn(p, x, y) for every pin within `margin` px of the screen. */
    eachVisible(margin, fn) {
      const v = this.view;
      const worldW = TILE * v.scale;
      for (const p of this.pins) {
        if (p.removed) continue;
        const x = wrapDx(p.wx * v.scale - v.cx, worldW) + v.w / 2;
        const y = p.wy * v.scale - v.cy + v.h / 2;
        if (x < -margin || y < -margin || x > v.w + margin || y > v.h + margin) continue;
        fn(p, x, y);
      }
    }

    paintPins() {
      const v = this.view, ctx = this.ctx;
      // Grid fixed in world space at the whole zoom level below the current (fractional) one.
      const cellWorld = CELL / 2 ** Math.floor(v.zoom + 1e-9);
      const cells = new Map();
      this.eachVisible(radius + 2, (p, x, y) => {
        const ix = Math.floor(p.wx / cellWorld), iy = Math.floor(p.wy / cellWorld);
        const key = ix * 1e7 + iy;
        let c = cells.get(key);
        if (!c) cells.set(key, (c = { ix, iy, n: 0, off: 0, sx: 0, sy: 0, first: [], s: Infinity, w: Infinity, nn: -Infinity, e: -Infinity }));
        c.n++;
        if (p.official) c.off++;
        c.sx += x; c.sy += y;
        if (c.first.length < CLUSTER_MIN - 1) c.first.push([p, x, y]);
        if (p.wy < c.s) c.s = p.wy; if (p.wy > c.nn) c.nn = p.wy;
        if (p.wx < c.w) c.w = p.wx; if (p.wx > c.e) c.e = p.wx;
      });
      const rFor = (n) => Math.min(30, 11 + 6 * Math.log10(n));
      let clusters = [];
      const singles = [], byCell = new Map();
      for (const c of cells.values()) {
        if (c.n < CLUSTER_MIN) {
          for (const [p, x, y] of c.first) {
            const s = this.sprite(p.official ? colors.official : colors.unofficial);
            ctx.drawImage(s.img, x - s.size / 2, y - s.size / 2, s.size, s.size);
            singles.push({ p, x, y });
          }
        } else {
          const k = { ix: c.ix, iy: c.iy, x: c.sx / c.n, y: c.sy / c.n, r: rFor(c.n), n: c.n, off: c.off, wb: [c.w, c.s, c.e, c.nn] };
          clusters.push(k);
          byCell.set(c.ix * 1e7 + c.iy, k);
        }
      }
      // A dense spot on a cell border would show as several overlapping circles:
      // the bigger cluster absorbs overlapping neighbours.
      clusters.sort((a, b) => b.n - a.n);
      for (const a of clusters) {
        if (a.dead) continue;
        for (let dx = -1; dx <= 1; dx++) {
          for (let dy = -1; dy <= 1; dy++) {
            const b = (dx || dy) && byCell.get((a.ix + dx) * 1e7 + (a.iy + dy));
            if (!b || b.dead || (b.x - a.x) ** 2 + (b.y - a.y) ** 2 >= (a.r + b.r) ** 2) continue;
            const n = a.n + b.n;
            a.x = (a.x * a.n + b.x * b.n) / n;
            a.y = (a.y * a.n + b.y * b.n) / n;
            a.n = n;
            a.off += b.off;
            a.r = rFor(n);
            a.wb = [Math.min(a.wb[0], b.wb[0]), Math.min(a.wb[1], b.wb[1]), Math.max(a.wb[2], b.wb[2]), Math.max(a.wb[3], b.wb[3])];
            b.dead = true;
          }
        }
      }
      clusters = clusters.filter((k) => !k.dead).map((k) => ({ ...k, official: k.off * 2 >= k.n }));
      ctx.font = '600 12px system-ui, -apple-system, "Segoe UI", sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      for (const k of clusters) {
        const color = k.official ? colors.official : colors.unofficial;
        ctx.globalAlpha = 0.25;
        ctx.beginPath(); ctx.arc(k.x, k.y, k.r + 5, 0, Math.PI * 2); ctx.fillStyle = color; ctx.fill();
        ctx.globalAlpha = 1;
        ctx.beginPath(); ctx.arc(k.x, k.y, k.r, 0, Math.PI * 2); ctx.fill();
        ctx.lineWidth = 2; ctx.strokeStyle = '#ffffff'; ctx.stroke();
        ctx.fillStyle = '#ffffff';
        ctx.fillText(fmtCount(k.n), k.x, k.y + 0.5);
      }
      this.hits = { clusters, singles };
      this.canvas.dataset.clusters = String(clusters.length);
      this.canvas.dataset.singles = String(singles.length);
    }

    paintHeat() {
      const v = this.view;
      const m = HEAT_R * 2; // extra cells around the screen so the edges blur correctly
      const gw = Math.ceil(v.w / HEAT_CELL) + 2 * m, gh = Math.ceil(v.h / HEAT_CELL) + 2 * m;
      if (!this.heat || this.heat.gw !== gw || this.heat.gh !== gh) {
        const c = document.createElement('canvas');
        c.width = gw; c.height = gh;
        this.heat = { gw, gh, a: new Float32Array(gw * gh), b: new Float32Array(gw * gh), c, g: c.getContext('2d'), img: c.getContext('2d').createImageData(gw, gh) };
      }
      const { a, b } = this.heat;
      a.fill(0);
      this.eachVisible(m * HEAT_CELL, (p, x, y) => {
        const gx = Math.floor(x / HEAT_CELL) + m, gy = Math.floor(y / HEAT_CELL) + m;
        if (gx >= 0 && gy >= 0 && gx < gw && gy < gh) a[gy * gw + gx] += 1;
      });
      // Two passes of a separable box blur ≈ gaussian.
      const R = HEAT_R;
      for (let pass = 0; pass < 2; pass++) {
        for (let y = 0; y < gh; y++) {
          let s = 0;
          for (let x = -R; x < gw + R; x++) {
            if (x + R < gw) s += a[y * gw + x + R];
            if (x - R - 1 >= 0) s -= a[y * gw + x - R - 1];
            if (x >= 0 && x < gw) b[y * gw + x] = s;
          }
        }
        for (let x = 0; x < gw; x++) {
          let s = 0;
          for (let y = -R; y < gh + R; y++) {
            if (y + R < gh) s += b[(y + R) * gw + x];
            if (y - R - 1 >= 0) s -= b[(y - R - 1) * gw + x];
            if (y >= 0 && y < gh) a[y * gw + x] = s;
          }
        }
      }
      let max = 0;
      for (let i = 0; i < a.length; i++) if (a[i] > max) max = a[i];
      const d = this.heat.img.data;
      for (let i = 0; i < a.length; i++) {
        const t = max ? Math.sqrt(a[i] / max) : 0; // sqrt: sparse areas stay visible next to dense ones
        const k = Math.round(t * 255) * 4;
        d[i * 4] = HEAT_LUT[k]; d[i * 4 + 1] = HEAT_LUT[k + 1]; d[i * 4 + 2] = HEAT_LUT[k + 2]; d[i * 4 + 3] = HEAT_LUT[k + 3];
      }
      this.heat.g.putImageData(this.heat.img, 0, 0);
      this.ctx.imageSmoothingEnabled = true;
      this.ctx.drawImage(this.heat.c, -m * HEAT_CELL, -m * HEAT_CELL, gw * HEAT_CELL, gh * HEAT_CELL);
      this.hits = { clusters: [], singles: [] };
      this.canvas.dataset.clusters = '0';
      this.canvas.dataset.singles = '0';
    }

    /**
     * What is under a clicked LatLng: { cluster: { count, bounds: {s,w,n,e} } },
     * { pin }, or null. Nothing in heatmap mode.
     */
    hitTest(latLng, maxPx = 9) {
      const v = this.view;
      if (!v || this.mode !== 'pins') return null;
      const [wx, wy] = worldXY(latLng.lat(), latLng.lng());
      const x = wrapDx(wx * v.scale - v.cx, TILE * v.scale) + v.w / 2;
      const y = wy * v.scale - v.cy + v.h / 2;
      for (let i = this.hits.clusters.length - 1; i >= 0; i--) {
        const k = this.hits.clusters[i];
        if ((k.x - x) ** 2 + (k.y - y) ** 2 <= (k.r + 2) ** 2) {
          const sw = worldToLatLng(k.wb[0], k.wb[3]), ne = worldToLatLng(k.wb[2], k.wb[1]);
          return { cluster: { count: k.n, bounds: { s: sw.lat, w: sw.lng, n: ne.lat, e: ne.lng } } };
        }
      }
      let best = null, bestD = maxPx * maxPx;
      for (const s of this.hits.singles) {
        const d = (s.x - x) ** 2 + (s.y - y) ** 2;
        if (d <= bestD) { bestD = d; best = s.p; }
      }
      return best ? { pin: best } : null;
    }
  }
  return new PinLayer();
}
