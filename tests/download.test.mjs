import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fetchOverpass, downloadRoads } from '../js/osm-core.js';
import { Region, RegionSet } from '../js/geo.js';

const EP = ['https://a.example/api/interpreter', 'https://b.example/api/interpreter'];
const ok = (body) => ({ ok: true, status: 200, json: async () => body });

async function withFetch(fake, fn) {
  const real = globalThis.fetch;
  globalThis.fetch = fake;
  try { return await fn(); } finally { globalThis.fetch = real; }
}

test('Overpass "runtime error" with HTTP 200 is treated as too heavy, not as empty data', async () => {
  let calls = 0;
  await withFetch(async () => { calls++; return ok({ remark: 'runtime error: Query timed out in "query" at line 1 after 180 seconds.', elements: [] }); },
    () => assert.rejects(fetchOverpass('q', EP), (e) => e.heavy === true && /timed out/.test(e.message)));
  assert.equal(calls, 1);
});

test('a failing server is skipped for the next one', async () => {
  const hosts = [];
  const json = await withFetch(async (url) => {
    hosts.push(new URL(url).host);
    if (hosts.length === 1) throw new TypeError('Failed to fetch');
    return ok({ elements: [1] });
  }, () => fetchOverpass('q', EP));
  assert.deepEqual(hosts, ['a.example', 'b.example']);
  assert.deepEqual(json.elements, [1]);
});

test('when every server fails, the error says so', async () => {
  let calls = 0;
  await withFetch(async () => { calls++; throw new TypeError('Failed to fetch'); },
    () => assert.rejects(fetchOverpass('q', EP), /all OpenStreetMap servers failed/));
  assert.equal(calls, 4); // each server twice
});

test('two timeouts in a row count as a heavy query', async () => {
  const hang = (url, { signal }) => new Promise((_, reject) =>
    signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))));
  await withFetch(hang, () => assert.rejects(fetchOverpass('q', EP, 0, 30), (e) => e.heavy === true));
});

test('heavy tiles are split into smaller tiles and all roads still arrive', async () => {
  const rs = new RegionSet([new Region([[[0, 0], [0, 1], [1, 1], [1, 0]]])]);
  const seen = [];
  const fetcher = async (query) => {
    const [s, w, n, e] = /\(([-\d.]+),([-\d.]+),([-\d.]+),([-\d.]+)\)(?:->\.a)?;/.exec(query).slice(1).map(Number);
    if (n - s > 0.3) throw Object.assign(new Error('too heavy'), { heavy: true });
    seen.push([s, w]);
    const id = Math.round(s * 1000) * 10000 + Math.round(w * 1000);
    return { elements: [{ type: 'way', id, geometry: [{ lat: s + 0.01, lon: w + 0.01 }, { lat: s + 0.02, lon: w + 0.02 }] }] };
  };
  const progress = [];
  const acc = await downloadRoads({
    regionSet: rs, regex: '^(primary)$', tileDeg: 1, wantSegments: true, wantIntersections: false,
    endpoints: EP, fetcher, onProgress: (p) => progress.push(p),
  });
  assert.equal(seen.length, 16); // 1 → 4 → 16 tiles of 0.25°
  assert.equal(acc.wayCount, 16);
  const last = progress[progress.length - 1];
  assert.equal(last.done, 16);
  assert.equal(last.total, 16); // each split replaces 1 tile with 4, so progress ends at 16/16
  assert.equal(last.splits, 5);
});

test('download gives up once tiles cannot be split further', async () => {
  const rs = new RegionSet([new Region([[[0, 0], [0, 0.1], [0.1, 0.1], [0.1, 0]]])]);
  await assert.rejects(downloadRoads({
    regionSet: rs, regex: '^(primary)$', tileDeg: 0.5, wantSegments: true, endpoints: EP,
    fetcher: async () => { throw new Error('all OpenStreetMap servers failed (last: a.example answered HTTP 502)'); },
  }), /HTTP 502/);
});

test('regions sharing a grid square both get their full area downloaded', async () => {
  const { tileBBoxes } = await import('../js/osm-core.js');
  const { mulberry32 } = await import('../js/geo.js');
  // Like Kamphaeng Phet (north) and Nakhon Sawan, whose western lobe lies just south of it
  // inside the same 0.5° grid squares.
  const north = new Region([[[15.9, 99.2], [15.9, 99.9], [16.6, 99.9], [16.6, 99.2]]]);
  const south = new Region([[[15.6, 99.3], [15.6, 100.6], [16.1, 100.6], [16.1, 99.9], [15.95, 99.9], [15.95, 99.3]]]);
  for (const order of [[north, south], [south, north]]) {
    const rs = new RegionSet(order);
    const tiles = tileBBoxes(rs, 0.5);
    const covered = (lat, lng) => tiles.some(([s, w, n, e]) => lat >= s && lat <= n && lng >= w && lng <= e);
    const rng = mulberry32(5);
    let missed = 0;
    for (let i = 0; i < 4000; i++) {
      const p = rs.randomPoint(rng);
      if (!covered(p.lat, p.lng)) missed++;
    }
    assert.equal(missed, 0, `${missed} of 4000 points in the regions fall outside every download tile`);
  }
});

/* ---------------------------------------------------------------- saved tiles */

import { toCompact, compactToWays, elementsToWays, OsmAccumulator } from '../js/osm-core.js';

/** In-memory stand-in for tile-cache.js (same contract). */
function memoryCache() {
  const data = new Map(), split = new Set();
  const key = (r, t) => `${r}|${t.join(',')}`;
  return {
    data, split,
    async get(r, t) {
      if (split.has(key(r, t))) return 'split';
      for (const [k, v] of data) {
        const [rr, bb] = k.split('|');
        const b = bb.split(',').map(Number);
        if (rr === r && b[0] <= t[0] && b[1] <= t[1] && b[2] >= t[2] && b[3] >= t[3]) return v;
      }
      return null;
    },
    async put(r, t, c) { data.set(key(r, t), c); },
    async markSplit(r, t) { split.add(key(r, t)); },
  };
}

test('compact format round-trips ways exactly (ids, 1e-7° coordinates, roundabout/one-way flags)', () => {
  const els = [
    { type: 'way', id: 11, nodes: [1, 2, 3], geometry: [{ lat: 16.7399494, lon: 99.5006143 }, { lat: 16.74, lon: 99.501 }, { lat: -33.8688, lon: 151.2093 }], tags: { junction: 'roundabout' } },
    { type: 'way', id: 9876543210, nodes: [3, 4], geometry: [{ lat: -33.8688, lon: 151.2093 }, { lat: 0, lon: -179.9999999 }], tags: { oneway: '-1' } },
  ];
  const ways = elementsToWays(els);
  const back = compactToWays(toCompact(ways));
  assert.equal(back.length, 2);
  back.forEach((w, i) => {
    assert.equal(w.id, ways[i].id);
    assert.deepEqual([...w.ids], ways[i].ids);
    assert.deepEqual([...w.lat], ways[i].lat);
    assert.deepEqual([...w.lng], ways[i].lng);
    assert.equal(w.ow, ways[i].ow);
    assert.equal(w.rb, ways[i].rb);
  });
  assert.equal(back[0].rb, true);
  assert.equal(back[1].ow, -1);
});

test('saved tiles: second run downloads nothing; a failed run resumes where it stopped', async () => {
  const rs = new RegionSet([new Region([[[0, 0], [0, 1], [1, 1], [1, 0]]])]);
  const cache = memoryCache();
  let calls = 0, failAfter = Infinity;
  const fetcher = async (query) => {
    const [s, w] = /\(([-\d.]+),([-\d.]+),/.exec(query).slice(1).map(Number);
    if (calls++ >= failAfter) throw new Error('all OpenStreetMap servers failed (last: x answered HTTP 502)');
    return { elements: [{ type: 'way', id: Math.round(s * 1e4) * 1e5 + Math.round(w * 1e4), nodes: [1, 2],
      geometry: [{ lat: s + 0.01, lon: w + 0.01 }, { lat: s + 0.02, lon: w + 0.02 }] }] };
  };
  const run = () => downloadRoads({ regionSet: rs, regex: '^(primary)$', tileDeg: 0.25, wantSegments: true, endpoints: EP, fetcher, cache });

  // first run: dies after 5 of 16 tiles (tiles of 0.25° → 16; MIN split stops at 0.0625 so make it fail hard)
  failAfter = 5;
  await assert.rejects(run());
  const savedAfterFailure = cache.data.size;
  assert.ok(savedAfterFailure >= 5, `${savedAfterFailure} tiles saved before the failure`);

  // second run: only the missing tiles are fetched
  failAfter = Infinity;
  calls = 0;
  const acc = await run();
  assert.equal(acc.wayCount, 16);
  assert.equal(calls, 16 - savedAfterFailure);

  // third run: everything comes from the saved tiles
  calls = 0;
  const progress = [];
  const acc3 = await downloadRoads({ regionSet: rs, regex: '^(primary)$', tileDeg: 0.25, wantSegments: true, endpoints: EP, fetcher, cache, onProgress: (p) => progress.push(p) });
  assert.equal(calls, 0);
  assert.equal(acc3.wayCount, 16);
  assert.equal(progress[progress.length - 1].cached, 16);
});

test('a remembered split skips the heavy tile next time', async () => {
  const rs = new RegionSet([new Region([[[0, 0], [0, 1], [1, 1], [1, 0]]])]);
  const cache = memoryCache();
  const queried = [];
  const fetcher = async (query) => {
    const [s, w, n] = /\(([-\d.]+),([-\d.]+),([-\d.]+),/.exec(query).slice(1).map(Number);
    queried.push(n - s);
    if (n - s > 0.6) throw Object.assign(new Error('too heavy'), { heavy: true });
    return { elements: [{ type: 'way', id: Math.round(s * 100) * 1000 + Math.round(w * 100), nodes: [1, 2], geometry: [{ lat: s + 0.1, lon: w + 0.1 }, { lat: s + 0.2, lon: w + 0.2 }] }] };
  };
  await downloadRoads({ regionSet: rs, regex: 'r', tileDeg: 1, wantSegments: true, endpoints: EP, fetcher, cache });
  assert.equal(queried.filter((d) => d > 0.6).length, 1); // first run tried the 1° tile once
  queried.length = 0;
  const acc = await downloadRoads({ regionSet: rs, regex: 'r', tileDeg: 1, wantSegments: true, endpoints: EP, fetcher, cache });
  assert.equal(queried.length, 0); // second run: split remembered, quarters all saved
  assert.equal(acc.wayCount, 4);
});

test('tiles are whole grid squares: same area → same tiles, whatever the region shape', async () => {
  const { tileBBoxes } = await import('../js/osm-core.js');
  const key = (ts) => ts.map((t) => t.join(',')).sort().join(' ');
  // a tiny region (≈ 1 km) → exactly its one square, untrimmed
  const tiny = tileBBoxes(new RegionSet([new Region([[[16.93, 100.25], [16.93, 100.26], [16.94, 100.26], [16.94, 100.25]]])]), 0.25);
  assert.deepEqual(tiny, [[16.75, 100.25, 17, 100.5]]);
  // two different shapes over the same area get identical tiles
  const a = tileBBoxes(new RegionSet([new Region([[[16.1, 99.6], [16.1, 100.4], [16.9, 100.4], [16.9, 99.6]]])]), 0.25);
  const b = tileBBoxes(new RegionSet([new Region([[[16.05, 99.55], [16.05, 100.45], [16.95, 100.45], [16.95, 99.55]]])]), 0.25);
  assert.equal(key(a), key(b));
  // a thin diagonal sliver (no square centre inside it) still gets every square it crosses
  const sliver = new Region([[[16.0, 99.0], [16.99, 99.99], [16.999, 99.99], [16.009, 99.0]]]);
  const st = tileBBoxes(new RegionSet([sliver]), 0.25);
  const rng = (await import('../js/geo.js')).mulberry32(3);
  for (let i = 0; i < 500; i++) {
    const p = sliver.randomPoint(rng);
    assert.ok(st.some(([s, w, n, e]) => p.lat >= s && p.lat <= n && p.lng >= w && p.lng <= e));
  }
});
