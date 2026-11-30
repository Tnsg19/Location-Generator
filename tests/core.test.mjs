import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  haversine, Region, RegionSet, DupGrid, LineSampler, pointInRings, toFlatRing,
  mulberry32, shuffledIndices, geojsonPolygons,
} from '../js/geo.js';
import { OsmAccumulator, tileBBoxes, buildQuery, highwayRegex } from '../js/osm-core.js';
import { runGenerator, makeCandidateSource } from '../js/generator.js';
import { toMapJSON, parseMapJSON } from '../js/export.js';
import { isOfficialPano } from '../js/streetview.js';

const box = (s, w, n, e) => [[s, w], [s, e], [n, e], [n, w]];

test('haversine: Sydney → Melbourne ≈ 713 km', () => {
  const d = haversine(-33.8688, 151.2093, -37.8136, 144.9631);
  assert.ok(Math.abs(d / 1000 - 713.4) < 2, `${d}`);
});

test('Region.area: 1°×1° at the equator ≈ 12,364 km²', () => {
  const r = new Region([box(0, 0, 1, 1)]);
  assert.ok(Math.abs(r.area / 1e6 - 12364) / 12364 < 0.005, `${r.area / 1e6}`);
});

test('Region.contains (grid index) agrees with plain ray casting', () => {
  const rng = mulberry32(1);
  // concave "C" shape + a box with a hole + a 2000-vertex random star
  const star = [];
  for (let i = 0; i < 2000; i++) {
    const a = (i / 2000) * 2 * Math.PI;
    const rad = 1 + 0.6 * rng();
    star.push([10 + rad * Math.sin(a), 20 + rad * Math.cos(a)]);
  }
  const shapes = [
    [[[0, 0], [0, 3], [1, 3], [1, 1], [2, 1], [2, 3], [3, 3], [3, 0]]],
    [box(0, 0, 4, 4), box(1, 1, 3, 3)],
    [star],
  ];
  for (const rings of shapes) {
    const region = new Region(rings);
    const flat = rings.map(toFlatRing);
    const { s, w, n, e } = region.bbox;
    for (let k = 0; k < 40000; k++) {
      const lat = s - 0.1 + rng() * (n - s + 0.2);
      const lng = w - 0.1 + rng() * (e - w + 0.2);
      assert.equal(region.contains(lat, lng), pointInRings(lat, lng, flat), `${lat},${lng}`);
    }
  }
});

test('randomPoint is area-uniform on the sphere', () => {
  const r = new Region([box(0, 0, 60, 10)]);
  const rng = mulberry32(2);
  let above = 0;
  const N = 40000;
  for (let i = 0; i < N; i++) if (r.randomPoint(rng).lat > 30) above++;
  const expected = (Math.sin(Math.PI / 3) - 0.5) / Math.sin(Math.PI / 3); // 0.4226
  assert.ok(Math.abs(above / N - expected) < 0.01, `${above / N}`);
});

test('RegionSet picks regions by area', () => {
  const rs = new RegionSet([new Region([box(0, 0, 1, 1)]), new Region([box(0, 10, 1, 13)])]);
  const rng = mulberry32(3);
  let second = 0;
  for (let i = 0; i < 20000; i++) if (rs.randomPoint(rng).lng > 5) second++;
  assert.ok(Math.abs(second / 20000 - 0.75) < 0.015);
});

test('DupGrid agrees with brute-force haversine', () => {
  const rng = mulberry32(4);
  const grid = new DupGrid(1000);
  const pts = [];
  for (let i = 0; i < 3000; i++) {
    const lat = -31.7 + rng() * 0.3, lng = 142.3 + rng() * 0.3;
    const brute = pts.some(([a, b]) => haversine(a, b, lat, lng) < 1000);
    assert.equal(grid.has(lat, lng), brute);
    if (!brute) { grid.add(lat, lng); pts.push([lat, lng]); }
  }
  assert.ok(pts.length > 50);
});

test('DupGrid range 0 disables the check', () => {
  const g = new DupGrid(0);
  g.add(1, 1);
  assert.equal(g.has(1, 1), false);
});

test('LineSampler is uniform by length', () => {
  // ~1.11 km and ~3.34 km segments
  const segs = new Float64Array([0, 0, 0.01, 0, 1, 1, 1.03, 1]);
  const ls = new LineSampler(segs);
  const rng = mulberry32(5);
  let first = 0;
  for (let i = 0; i < 20000; i++) if (ls.sample(rng).lat < 0.5) first++;
  assert.ok(Math.abs(first / 20000 - 0.25) < 0.012, `${first / 20000}`);
});

test('shuffledIndices yields every index once', () => {
  const next = shuffledIndices(1000, mulberry32(6));
  const seen = new Set();
  for (let v; (v = next()) >= 0;) seen.add(v);
  assert.equal(seen.size, 1000);
});

test('OSM intersections = nodes with degree ≥ 3', () => {
  const rs = new RegionSet([new Region([box(-1, -1, 1, 1)])]);
  const node = (id, lat, lon) => ({ type: 'node', id, lat, lon });
  const way = (id, nodes) => ({ type: 'way', id, nodes });
  const nodes = [
    node(1, 0, 0), node(2, 0, 0.001), node(3, 0, 0.002), node(4, 0, 0.003), node(5, 0.001, 0.001),
    node(6, 0.01, 0), node(7, 0.01, 0.001), node(8, 0.01, 0.002), node(9, 0.009, 0.001), node(10, 0.011, 0.001),
    node(21, 0.02, 0), node(22, 0.02, 0.001), node(23, 0.021, 0.0005), node(24, 0.02, 0.002),
  ];
  const ways = [
    way(100, [1, 2, 3]), way(101, [3, 4]), // 3 = continuation (degree 2)
    way(102, [2, 5]), // T-junction at 2
    way(103, [6, 7, 8]), way(104, [9, 7, 10]), // crossroads at 7
    way(105, [21, 22, 23, 21]), way(106, [22, 24]), // roundabout exit at 22; 21 closes the ring
  ];
  const acc = new OsmAccumulator(rs, { wantIntersections: true, wantSegments: true });
  acc.addElements([...nodes, ...ways]);
  acc.addElements([...nodes, way(103, [6, 7, 8])]); // same way again from a neighbouring tile
  const res = acc.finish();
  const found = [];
  for (let i = 0; i < res.intersections.length; i += 3) found.push(`${res.intersections[i]},${res.intersections[i + 1]}`);
  assert.deepEqual(found.sort(), ['0,0.001', '0.01,0.001', '0.02,0.001'].sort());
  assert.equal(res.stats.ways, 7);
  assert.equal(res.stats.segments, 2 + 1 + 1 + 2 + 2 + 3 + 1);
});

test('OSM parser also works from `out geom` coordinates only (no node ids)', () => {
  const rs = new RegionSet([new Region([box(-1, -1, 1, 1)])]);
  const g = (...pts) => pts.map(([lat, lon]) => ({ lat, lon }));
  const acc = new OsmAccumulator(rs, { wantIntersections: true });
  acc.addElements([
    { type: 'way', id: 1, geometry: g([0, 0], [0, 0.001], [0, 0.002]) },
    { type: 'way', id: 2, geometry: g([0.001, 0.001], [0, 0.001]) },
  ]);
  assert.deepEqual([...acc.finish().intersections], [0, 0.001, 0]);
});

test('tiles cover the region on a global grid', () => {
  const rs = new RegionSet([new Region([box(10.1, 20.1, 10.8, 21.3)])]);
  const tiles = tileBBoxes(rs, 0.5);
  assert.equal(tiles.length, 2 * 3);
  assert.match(buildQuery(tiles[0], highwayRegex(['motorway'])), /motorway\|motorway_link/);
});

test('generator: target reached, spacing respected, all inside, unique panos', async () => {
  const region = new Region([box(-32, 142, -31.5, 142.5)]);
  const rs = new RegionSet([region]);
  const rng = mulberry32(7);
  // Fake Street View: coverage exists on a 0.004° lattice; ids are 22 chars (official).
  const lookup = async (lat, lng, radius) => {
    await new Promise((r) => setTimeout(r, 0));
    const pl = Math.round(lat / 0.004) * 0.004, pg = Math.round(lng / 0.004) * 0.004;
    if (haversine(lat, lng, pl, pg) > radius) return null;
    const id = `${pl.toFixed(3)}_${pg.toFixed(3)}`.padEnd(22, 'x').slice(0, 22);
    return { panoId: id, lat: pl, lng: pg, panoDate: '2024-08', links: [90, 270], official: true };
  };
  const pins = [];
  const stats = await runGenerator({
    next: makeCandidateSource('area', { regionSet: rs, rng }),
    lookup, regionSet: rs, target: 300, dupMeters: 1000, radius: 300, concurrency: 8, rng,
    onPin: (p) => pins.push(p),
  });
  assert.equal(stats.found, 300);
  assert.equal(pins.length, 300);
  assert.equal(new Set(pins.map((p) => p.panoId)).size, 300);
  for (const p of pins) assert.ok(region.contains(p.lat, p.lng));
  for (let i = 0; i < pins.length; i++)
    for (let j = i + 1; j < pins.length; j++)
      assert.ok(haversine(pins[i].lat, pins[i].lng, pins[j].lat, pins[j].lng) >= 1000);
});

test('generator: unofficial mode rejects official panos; intersections exhaust cleanly', async () => {
  const rs = new RegionSet([new Region([box(0, 0, 1, 1)])]);
  const official = async (lat, lng) => ({ panoId: 'A'.repeat(22), lat, lng, official: true, links: [] });
  const s1 = await runGenerator({
    next: makeCandidateSource('area', { regionSet: rs }), lookup: official, regionSet: rs,
    target: 5, accept: 'unofficial', stallLimit: 200,
  });
  assert.equal(s1.found, 0);
  assert.match(s1.reason, /saturated/);

  const inters = new Float64Array([0.1, 0.1, 0, 0.5, 0.5, 20, 0.9, 0.9, 0]);
  let n = 0;
  const any = async (lat, lng) => ({ panoId: `p${n++}`.padEnd(22, '0'), lat, lng, official: true, links: [] });
  const s2 = await runGenerator({
    next: makeCandidateSource('intersection', { regionSet: rs, intersections: inters }), lookup: any,
    regionSet: rs, target: 10,
  });
  assert.equal(s2.found, 3);
  assert.equal(s2.reason, 'all candidates tried');
});

test('isOfficialPano', () => {
  assert.equal(isOfficialPano('OivS5Khjb95bJQ48phwNHw', '© 2024 Google'), true);
  assert.equal(isOfficialPano('AF1QipNx3m5rN6x0c7c8r9sA1b2c3d4e5f6g7h8i9j0', '© Jane Doe'), false);
  assert.equal(isOfficialPano('OivS5Khjb95bJQ48phwNHw', '© Jane Doe'), false);
});

test('export matches the sample customCoordinates format and round-trips', () => {
  const pins = [
    { lat: -31.5152, lng: 145.6663, heading: 264.83752, panoId: 'OivS5Khjb95bJQ48phwNHw', panoDate: '2022-12', official: true },
    { lat: 25.4063, lng: 51.0738, heading: 40.59157, panoId: 'hjPSaOrMBeA5DWvmV0waNw', panoDate: '2023-03', official: true },
  ];
  const text = toMapJSON('All Saved Location', pins);
  const d = JSON.parse(text);
  assert.deepEqual(Object.keys(d), ['name', 'customCoordinates']);
  assert.deepEqual(Object.keys(d.customCoordinates[0]),
    ['lat', 'lng', 'heading', 'pitch', 'zoom', 'panoId', 'countryCode', 'stateCode', 'extra']);
  assert.deepEqual(d.customCoordinates[0].extra, { panoId: 'OivS5Khjb95bJQ48phwNHw', panoDate: '2022-12' });
  assert.equal(d.customCoordinates[0].panoId, null);
  assert.equal(JSON.parse(toMapJSON('x', pins, { pinPanoId: true })).customCoordinates[1].panoId, 'hjPSaOrMBeA5DWvmV0waNw');
  const back = parseMapJSON(text);
  assert.equal(back.pins.length, 2);
  assert.equal(toMapJSON('All Saved Location', back.pins), text); // imported pins re-export byte-identical
});

test('geojsonPolygons flips [lng,lat] and handles MultiPolygon', () => {
  const polys = geojsonPolygons({
    type: 'Feature',
    geometry: { type: 'MultiPolygon', coordinates: [[[[10, 1], [11, 1], [11, 2], [10, 1]]], [[[20, 5], [21, 5], [21, 6], [20, 5]]]] },
  });
  assert.equal(polys.length, 2);
  assert.deepEqual(polys[0][0][1], [1, 11]);
});
