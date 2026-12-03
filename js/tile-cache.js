// tile-cache.js — OpenStreetMap road tiles saved on this device (IndexedDB).
//
// A downloaded tile is stored in the compact format from osm-core.js (toCompact), keyed by
// road-type query + tile box. Lookups also accept a saved tile that *contains* the requested
// one (e.g. a big tile saved by an older version serves today's smaller grid squares).
// Tiles expire after 90 days so new roads show up. Every failure (private mode, quota, no IndexedDB)
// just means "not saved" — downloads keep working.

const DB_NAME = 'location-generator-osm';
const MAX_AGE = 90 * 24 * 3600 * 1000;

const req = (r) => new Promise((resolve, reject) => { r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
const done = (t) => new Promise((resolve, reject) => { t.oncomplete = () => resolve(); t.onerror = t.onabort = () => reject(t.error); });
const keyOf = (regex, b) => `${regex}|${b.map((v) => +v.toFixed(6)).join(',')}`;
const contains = (a, b) => a[0] <= b[0] + 1e-9 && a[1] <= b[1] + 1e-9 && a[2] >= b[2] - 1e-9 && a[3] >= b[3] - 1e-9;
const area = (b) => (b[2] - b[0]) * (b[3] - b[1]);
const sizeOf = (c) => Object.values(c).reduce((n, a) => n + (a.byteLength || 0), 0);

export function openTileCache() {
  if (typeof indexedDB === 'undefined') return null;
  let dbp = null;
  const db = () => (dbp ||= new Promise((resolve, reject) => {
    const r = indexedDB.open(DB_NAME, 1);
    r.onupgradeneeded = () => {
      const d = r.result;
      d.createObjectStore('meta', { keyPath: 'key' }).createIndex('regex', 'regex');
      d.createObjectStore('data');
    };
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  }));
  const fresh = (m) => Date.now() - m.savedAt < MAX_AGE;

  return {
    /** Saved compact tile covering `bbox`, 'split' if this tile is known to be too heavy, or null. */
    async get(regex, bbox) {
      const d = await db();
      const metas = await req(d.transaction('meta').objectStore('meta').index('regex').getAll(regex));
      const exact = metas.find((m) => m.key === keyOf(regex, bbox) && fresh(m));
      if (exact?.split) return 'split';
      const hit = metas.filter((m) => !m.split && fresh(m) && contains(m.bbox, bbox)).sort((a, b) => area(a.bbox) - area(b.bbox))[0];
      if (!hit) return null;
      return (await req(d.transaction('data').objectStore('data').get(hit.key))) || null;
    },

    async put(regex, bbox, compact) {
      const d = await db();
      const t = d.transaction(['meta', 'data'], 'readwrite');
      const key = keyOf(regex, bbox);
      t.objectStore('meta').put({ key, regex, bbox, savedAt: Date.now(), split: false, bytes: sizeOf(compact) });
      t.objectStore('data').put(compact, key);
      await done(t);
    },

    async markSplit(regex, bbox) {
      const d = await db();
      const t = d.transaction('meta', 'readwrite');
      t.objectStore('meta').put({ key: keyOf(regex, bbox), regex, bbox, savedAt: Date.now(), split: true, bytes: 0 });
      await done(t);
    },

    /** How many of `tiles` still need downloading (no fresh saved tile contains them). */
    async missing(regex, tiles) {
      const d = await db();
      const metas = (await req(d.transaction('meta').objectStore('meta').index('regex').getAll(regex)))
        .filter((m) => !m.split && fresh(m));
      return tiles.filter((t) => !metas.some((m) => contains(m.bbox, t))).length;
    },

    async stats() {
      const d = await db();
      const metas = await req(d.transaction('meta').objectStore('meta').getAll());
      const kept = metas.filter((m) => !m.split && fresh(m));
      return { tiles: kept.length, bytes: kept.reduce((n, m) => n + m.bytes, 0) };
    },

    async clear() {
      const d = await db();
      const t = d.transaction(['meta', 'data'], 'readwrite');
      t.objectStore('meta').clear();
      t.objectStore('data').clear();
      await done(t);
    },
  };
}
