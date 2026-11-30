import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  Region, RegionSet, circleRing, geojsonFeatures, regionsToGeoJSON, haversine, mulberry32,
} from '../js/geo.js';
import { OsmAccumulator, buildQuery } from '../js/osm-core.js';
import { normalizeMonth, makeDateFilter, choosePano } from '../js/dates.js';
import { parseHistory } from '../js/streetview.js';
import { runGenerator, makeCandidateSource } from '../js/generator.js';
import { toMapJSON } from '../js/export.js';

const box = (s, w, n, e) => [[s, w], [s, e], [n, e], [n, w]];

/* ------------------------------------------------------------ intersection grouping */

// A small synthetic road network:
//  - a divided road (two one-way carriageways) crossed by a street → 2 junction nodes, 33 m apart
//  - the divided road's north end, where it splits from a two-way road → not a junction
//  - a roundabout drawn as two OSM ways, with 4 approach roads → 4 junction nodes on the ring
//  - two ordinary crossroads ~1.1 km apart
//  - a two-way side road meeting a one-way street (real T-junction)
function network() {
  const P = {
    1: [0, 0], 2: [0.001, 0], 3: [0.002, 0], 10: [0.0025, 0.00015], 11: [0.004, 0.00015],
    4: [0.002, 0.0003], 5: [0.001, 0.0003], 6: [0, 0.0003], 7: [0.001, -0.002], 8: [0.001, 0.0023],
    101: [0.0103, 0.01], 102: [0.01, 0.0103], 103: [0.0097, 0.01], 104: [0.01, 0.0097],
    111: [0.012, 0.01], 112: [0.01, 0.012], 113: [0.008, 0.01], 114: [0.01, 0.008],
    201: [0.05, 0.049], 202: [0.05, 0.05], 203: [0.05, 0.051], 204: [0.049, 0.05], 205: [0.051, 0.05],
    301: [0.05, 0.059], 302: [0.05, 0.06], 303: [0.05, 0.061], 304: [0.049, 0.06], 305: [0.051, 0.06],
    401: [0.08, 0.08], 402: [0.08, 0.081], 403: [0.08, 0.082], 404: [0.081, 0.081],
  };
  const W = (id, nodes, tags) => ({
    type: 'way', id, nodes, tags, geometry: nodes.map((n) => ({ lat: P[n][0], lon: P[n][1] })),
  });
  const ow = { oneway: 'yes' };
  const rb = { junction: 'roundabout' };
  return [
    W(1, [1, 2, 3, 10], ow), W(2, [10, 4, 5, 6], ow), W(3, [10, 11]), W(4, [7, 2, 5, 8]),
    W(20, [101, 102, 103], rb), W(21, [103, 104, 101], rb),
    W(22, [101, 111]), W(23, [102, 112]), W(24, [103, 113]), W(25, [104, 114]),
    W(30, [201, 202, 203]), W(31, [204, 202, 205]), W(32, [301, 302, 303]), W(33, [304, 302, 305]),
    W(40, [401, 402, 403], ow), W(41, [402, 404]),
  ];
}

function intersectionsOf(opts) {
  const rs = new RegionSet([new Region([box(-1, -1, 1, 1)])]);
  const acc = new OsmAccumulator(rs, { wantSegments: false, wantIntersections: true, ...opts });
  acc.addElements(network());
  const res = acc.finish();
  const pts = [];
  for (let i = 0; i < res.intersections.length; i += 3) pts.push(res.intersections.slice(i, i + 3));
  return { pts, stats: res.stats };
}

test('grouping: divided road crossing = 1, roundabout = 1, carriageway split ignored', () => {
  const { pts, stats } = intersectionsOf({ mergeMeters: 50, groupRoundabouts: true });
  assert.equal(stats.intersections, 5);
  assert.equal(stats.roundabouts, 1);
  assert.equal(stats.splitsIgnored, 1);
  const near = (lat, lng) => pts.find(([a, b]) => haversine(a, b, lat, lng) < 5);
  const divided = near(0.001, 0.00015);
  assert.ok(divided, 'divided-road crossing at the median centre');
  assert.ok(divided[2] > 10 && divided[2] < 30, `radius ${divided[2]}`);
  const ring = near(0.01, 0.01);
  assert.ok(ring, 'roundabout at its centre');
  assert.ok(ring[2] > 30, `radius ${ring[2]}`);
  assert.ok(near(0.08, 0.081), 'side road onto a one-way street is a junction');
  assert.ok(!near(0.0025, 0.00015), 'carriageway split is not a junction');
});

test('grouping can be switched off', () => {
  assert.equal(intersectionsOf({ mergeMeters: 0, groupRoundabouts: true }).stats.intersections, 6);
  assert.equal(intersectionsOf({ mergeMeters: 0, groupRoundabouts: false }).stats.intersections, 9);
});

test('intersection query asks for tags only on roundabouts and one-way roads', () => {
  const q = buildQuery([0, 0, 1, 1], '^(primary)$', { withTags: true });
  assert.match(q, /\.s out skel geom qt;\.t out body geom qt;$/);
  assert.match(q, /junction/);
  assert.doesNotMatch(buildQuery([0, 0, 1, 1], '^(primary)$'), /body/);
});

/* ------------------------------------------------------------------ regions */

test('exclude regions are cut out of sampling and containment', () => {
  const rs = new RegionSet([new Region([box(0, 0, 1, 1)])], [new Region([box(0, 0, 0.5, 1)])]);
  assert.equal(rs.contains(0.25, 0.5), false);
  assert.equal(rs.contains(0.75, 0.5), true);
  const rng = mulberry32(9);
  for (let i = 0; i < 2000; i++) assert.ok(rs.randomPoint(rng).lat > 0.5);
  const back = RegionSet.fromTransfer(rs.toTransfer());
  assert.equal(back.contains(0.25, 0.5), false);
});

test('circleRing has the area of a circle', () => {
  const r = new Region([circleRing(10, 20, 5000)]);
  const ratio = r.area / (Math.PI * 5000 ** 2);
  assert.ok(ratio > 0.995 && ratio < 1.001, `${ratio}`);
});

test('saved regions GeoJSON loads back with name, include/exclude, on/off and count', () => {
  const regions = [
    { name: 'Bangkok', kind: 'include', enabled: true, count: 40, parts: [[box(13.6, 100.4, 13.9, 100.8)]] },
    { name: 'Airport', kind: 'exclude', enabled: false, count: null, parts: [[box(13.65, 100.7, 13.72, 100.78)]] },
  ];
  const gj = JSON.parse(JSON.stringify(regionsToGeoJSON(regions)));
  const ring = gj.features[0].geometry.coordinates[0][0];
  assert.deepEqual(ring[0], ring[ring.length - 1]); // closed
  assert.deepEqual(ring[0], [100.4, 13.6]); // [lng, lat]
  const back = geojsonFeatures(gj);
  assert.deepEqual(back.map((f) => [f.name, f.kind, f.enabled, f.count]),
    [['Bangkok', 'include', true, 40], ['Airport', 'exclude', false, null]]);
  assert.equal(back[0].polys[0][0][1][0], 13.6);
});

/* -------------------------------------------------------------------- dates */

test('date inputs: YYYY, YYYY-MM, validation', () => {
  assert.equal(normalizeMonth('2016'), '2016-01');
  assert.equal(normalizeMonth('2022', true), '2022-12');
  assert.equal(normalizeMonth('2019-3'), '2019-03');
  assert.equal(normalizeMonth(' '), null);
  assert.throws(() => normalizeMonth('2019-13'));
  assert.throws(() => makeDateFilter({ mode: 'range', from: '2022', to: '2016' }));
  assert.equal(makeDateFilter({ mode: 'range', from: '', to: '' }).mode, 'any');
  assert.deepEqual(makeDateFilter({ mode: 'range', from: '2016', to: '2022' }),
    { mode: 'range', from: '2016-01', to: '2022-12', history: true });
});

test('choosePano: any / latest / range, with and without older imagery', () => {
  const history = [
    { panoId: 'CUR', date: '2024-05' }, { panoId: 'OLD', date: '2019-03' },
    { panoId: 'OLDER', date: '2014-01' }, { panoId: 'MID', date: '2017-08' },
  ];
  const pano = { panoId: 'CUR', panoDate: '2024-05', history };
  assert.deepEqual(choosePano(pano, { mode: 'any' }), { panoId: 'CUR', panoDate: '2024-05', locked: false });
  assert.equal(choosePano(pano, { mode: 'latest' }).panoId, 'CUR');
  const stale = { panoId: 'CUR', panoDate: '2024-05', history: [...history, { panoId: 'NEW', date: '2025-02' }] };
  assert.deepEqual(choosePano(stale, { mode: 'latest' }), { panoId: 'NEW', panoDate: '2025-02', locked: true });

  const range = makeDateFilter({ mode: 'range', from: '2016', to: '2022' });
  assert.deepEqual(choosePano(pano, range), { panoId: 'OLD', panoDate: '2019-03', locked: true });
  assert.equal(choosePano(pano, { ...range, history: false }), null);
  assert.equal(choosePano({ panoId: 'X', panoDate: '2018-06' }, range).locked, false);
  assert.equal(choosePano({ panoId: 'X', panoDate: '2024-06' }, range), null); // no history known
});

test('parseHistory reads Date values under any (minified) key', () => {
  const data = {
    location: { pano: 'A' },
    imageDate: '2024-05',
    time: [{ pano: 'A', kf: new Date(2024, 4, 1) }, { pano: 'B', Qx: new Date(2019, 2, 1) }, { pano: 'C' }],
  };
  assert.deepEqual(parseHistory(data), [{ panoId: 'A', date: '2024-05' }, { panoId: 'B', date: '2019-03' }]);
  assert.equal(parseHistory({ location: { pano: 'A' } }), null);
});

test('generator swaps to older imagery inside the date range and locks it', async () => {
  const rs = new RegionSet([new Region([box(0, 0, 0.2, 0.2)])]);
  const rng = mulberry32(11);
  let n = 0;
  const lookup = async (lat, lng) => {
    const id = `cur${n++}`.padEnd(22, 'x');
    const hist = n % 2 ? [{ panoId: id, date: '2024-05' }, { panoId: `old${n}`.padEnd(22, 'y'), date: '2019-03' }] : [{ panoId: id, date: '2024-05' }];
    return { panoId: id, lat, lng, panoDate: '2024-05', links: [0], official: true, history: hist };
  };
  const lookupById = async (id) => ({ panoId: id, lat: 0.1, lng: 0.1 + Number(id.slice(3, 8).replace(/y/g, '')) * 1e-6, panoDate: '2019-03', links: [90], official: true });
  const pins = [];
  const stats = await runGenerator({
    next: makeCandidateSource('area', { regionSet: rs, rng }), lookup, lookupById, regionSet: rs,
    target: 1, dupMeters: 0, concurrency: 1, rng,
    dateFilter: makeDateFilter({ mode: 'range', from: '2016', to: '2022' }),
    onPin: (p) => pins.push(p),
  });
  assert.equal(stats.found, 1);
  assert.equal(stats.olderImagery, 1);
  assert.equal(pins[0].panoDate, '2019-03');
  assert.equal(pins[0].locked, true);
  assert.match(pins[0].panoId, /^old/);
  const exported = JSON.parse(toMapJSON('x', pins)).customCoordinates[0];
  assert.equal(exported.panoId, pins[0].panoId); // locked pins always carry their pano id
});

test('generator searches wider around grouped intersections', async () => {
  const rs = new RegionSet([new Region([box(0, 0, 1, 1)])]);
  const radii = [];
  const lookup = async (lat, lng, radius) => { radii.push(radius); return null; };
  await runGenerator({
    next: makeCandidateSource('intersection', { regionSet: rs, intersections: new Float64Array([0.5, 0.5, 47]) }),
    lookup, regionSet: rs, target: 1, radius: 30,
  });
  assert.deepEqual(radii, [77]);
});
