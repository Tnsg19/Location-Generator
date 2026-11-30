// pin-layer.js — draws every pin on ONE <canvas> overlay.
//
// One Google Maps marker / Data feature per pin costs a DOM node or a re-render each,
// and the map re-renders them on every add and every zoom — with thousands of pins the
// page stutters while generating. Here each pin is just two numbers (Web Mercator world
// coordinates, computed once) and a frame is a loop of drawImage() calls with a
// pre-rendered dot: ~1–3 ms for 10,000 pins. New pins are drawn incrementally between frames.

const TILE = 256;

/** Web Mercator "world" coordinates (0..256) — same space as Google's projection at zoom 0. */
export function worldXY(lat, lng) {
  const s = Math.min(0.9999, Math.max(-0.9999, Math.sin((lat * Math.PI) / 180)));
  return [((lng + 180) / 360) * TILE, (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * TILE];
}

/** Shortest signed horizontal distance on a wrapping world of width w. */
function wrapDx(dx, w) {
  dx %= w;
  if (dx > w / 2) dx -= w;
  else if (dx < -w / 2) dx += w;
  return dx;
}

export function createPinLayer(maps, map, { colors, radius = 4.5 } = {}) {
  class PinLayer extends maps.OverlayView {
    constructor() {
      super();
      this.pins = [];
      this.canvas = document.createElement('canvas');
      Object.assign(this.canvas.style, { position: 'absolute', pointerEvents: 'none', left: '0', top: '0' });
      this.ctx = this.canvas.getContext('2d');
      this.view = null; // { cx, cy, scale, w, h } of the last full draw
      this.raf = 0;
      this.setMap(map);
    }

    sprite(color) {
      const dpr = window.devicePixelRatio || 1;
      const key = `${color}@${dpr}`;
      this.sprites ||= {};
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

    draw() { this.schedule(); } // Maps calls this on zoom / projection changes

    schedule() {
      if (this.raf) return;
      this.raf = requestAnimationFrame(() => { this.raf = 0; this.redraw(); });
    }

    /** Full redraw for the current view. */
    redraw() {
      const proj = this.getProjection();
      const center = map.getCenter();
      if (!proj || !center) return;
      const div = map.getDiv();
      const w = div.clientWidth, h = div.clientHeight;
      const dpr = window.devicePixelRatio || 1;
      // Put the canvas exactly over the visible map, in the overlay pane's coordinates.
      const c = proj.fromLatLngToDivPixel(center);
      this.canvas.style.left = `${Math.round(c.x - w / 2)}px`;
      this.canvas.style.top = `${Math.round(c.y - h / 2)}px`;
      if (this.canvas.width !== Math.round(w * dpr) || this.canvas.height !== Math.round(h * dpr)) {
        this.canvas.width = Math.round(w * dpr);
        this.canvas.height = Math.round(h * dpr);
        this.canvas.style.width = `${w}px`;
        this.canvas.style.height = `${h}px`;
      }
      const scale = 2 ** map.getZoom();
      const [wx, wy] = worldXY(center.lat(), center.lng());
      this.view = { cx: wx * scale, cy: wy * scale, scale, w, h };
      this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      this.ctx.clearRect(0, 0, w, h);
      this.paint(this.pins);
    }

    /** Draw some pins onto the current canvas (no clearing). */
    paint(pins) {
      const v = this.view;
      if (!v) return;
      const worldW = TILE * v.scale;
      const m = radius + 2;
      for (const p of pins) {
        if (p.removed) continue;
        const x = wrapDx(p.wx * v.scale - v.cx, worldW) + v.w / 2;
        const y = p.wy * v.scale - v.cy + v.h / 2;
        if (x < -m || y < -m || x > v.w + m || y > v.h + m) continue; // off screen
        const s = this.sprite(p.official ? colors.official : colors.unofficial);
        this.ctx.drawImage(s.img, x - s.size / 2, y - s.size / 2, s.size, s.size);
      }
    }

    add(pins) {
      for (const p of pins) [p.wx, p.wy] = worldXY(p.lat, p.lng);
      this.pins.push(...pins);
      if (this.raf || !this.view) this.schedule();
      else this.paint(pins); // incremental: no full redraw while generating
    }

    refresh() { this.schedule(); } // after removing pins

    clear() {
      this.pins = [];
      this.schedule();
    }

    /** Nearest visible pin within `maxPx` screen pixels of a clicked LatLng. */
    pinAt(latLng, maxPx = 9) {
      const scale = 2 ** map.getZoom();
      const [x, y] = worldXY(latLng.lat(), latLng.lng());
      const worldW = TILE * scale;
      let best = null, bestD = maxPx * maxPx;
      for (const p of this.pins) {
        if (p.removed) continue;
        const dx = wrapDx((p.wx - x) * scale, worldW);
        const dy = (p.wy - y) * scale;
        const d = dx * dx + dy * dy;
        if (d <= bestD) { bestD = d; best = p; }
      }
      return best;
    }
  }
  return new PinLayer();
}
