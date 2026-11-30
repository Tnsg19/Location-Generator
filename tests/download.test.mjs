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
    const [s, w, n, e] = /\(([-\d.]+),([-\d.]+),([-\d.]+),([-\d.]+)\);out/.exec(query).slice(1).map(Number);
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
