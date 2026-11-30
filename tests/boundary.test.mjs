import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseMapsLink, rankBoundaries, nameScore, normalizeName, assembleRings, viewRect, areaLabel,
} from '../js/boundary.js';
import { Region } from '../js/geo.js';

const LINK =
  'https://www.google.com/maps/place/Phran+Kratai+District,+Kamphaeng+Phet/@16.7150196,99.3608646,11z/' +
  'data=!3m1!4b1!4m6!3m5!1s0x30de6a93fb528b0b:0x304fb54b00876a0!8m2!3d16.7399494!4d99.5006143!16s%2Fm%2F02phk8z' +
  '?entry=ttu&g_ep=EgoyMDI2MTEyMy4wIKXMDSoASAFQAw%3D%3D';

test('Google place link: name, pinned location and zoom', () => {
  assert.deepEqual(parseMapsLink(LINK), {
    name: 'Phran Kratai District, Kamphaeng Phet', lat: 16.7399494, lng: 99.5006143, zoom: 11,
  });
});

test('other link shapes', () => {
  assert.deepEqual(parseMapsLink('https://www.google.com/maps/@13.7563,100.5018,12z'),
    { name: null, lat: 13.7563, lng: 100.5018, zoom: 12 });
  assert.deepEqual(parseMapsLink('https://maps.google.com/?q=16.5,99.4'), { name: null, lat: 16.5, lng: 99.4, zoom: null });
  assert.equal(parseMapsLink('https://www.google.co.th/maps/search/Kamphaeng+Phet/@16.47,99.52,10z').name, 'Kamphaeng Phet');
  assert.deepEqual(parseMapsLink(' 16.74, 99.5 '), { name: null, lat: 16.74, lng: 99.5, zoom: null });
  assert.deepEqual(parseMapsLink('https://www.openstreetmap.org/relation/18343166'), { osm: { type: 'relation', id: 18343166 } });
  assert.deepEqual(parseMapsLink('https://www.openstreetmap.org/#map=12/16.7400/99.5006'), { name: null, lat: 16.74, lng: 99.5006, zoom: 12 });
  assert.throws(() => parseMapsLink('https://maps.app.goo.gl/AbCdEf'), /Short links/);
  assert.throws(() => parseMapsLink('https://example.com/x'), /Google Maps or OpenStreetMap/);
  assert.throws(() => parseMapsLink('https://www.google.com/maps/place/Nowhere'), /No location/);
});

// What OpenStreetMap returned for the link's pin (tags trimmed).
const AT_PIN = [
  { type: 'relation', id: 903822, tags: { boundary: 'land_area', name: 'ประเทศไทย', 'name:en': 'Thailand' } },
  { type: 'relation', id: 1908776, tags: { boundary: 'administrative', admin_level: '4', name: 'จังหวัดกำแพงเพชร', 'name:en': 'Kamphaeng Phet Province' } },
  { type: 'relation', id: 2067731, tags: { boundary: 'administrative', admin_level: '2', name: 'ประเทศไทย', 'name:en': 'Thailand', 'name:xx': 'Tai' } },
  { type: 'relation', id: 18343166, tags: { boundary: 'administrative', admin_level: '6', name: 'อำเภอพรานกระต่าย', 'name:en': 'Phran Kratai District' } },
  { type: 'relation', id: 18501307, tags: { boundary: 'administrative', admin_level: '8', name: 'ตำบลท่าไม้', 'name:en': 'Tha Mai Subdistrict' } },
  { type: 'relation', id: 19269193, tags: { boundary: 'timezone', name: 'Asia/Bangkok timezone' } },
];

test('the district named in the link is ranked first; timezone/land-area dropped', () => {
  const r = rankBoundaries(AT_PIN, 'Phran Kratai District, Kamphaeng Phet');
  assert.deepEqual(r.map((c) => c.id), [18343166, 18501307, 1908776, 2067731]);
  assert.equal(r[0].score, 3);
  assert.equal(r[0].name, 'Phran Kratai District');
  assert.equal(r[0].label, 'District / county · level 6');
  // Without a name: most specific first.
  assert.deepEqual(rankBoundaries(AT_PIN, null).map((c) => c.level), [8, 6, 4, 2]);
});

test('name matching ignores admin words and accents', () => {
  assert.equal(normalizeName('Amphoe Phran Kratai'), 'phran kratai');
  assert.equal(nameScore({ name: 'São Paulo' }, 'Sao Paulo, Brazil'), 3);
  assert.equal(nameScore({ 'name:en': 'Mueang Kamphaeng Phet District' }, 'Kamphaeng Phet'), 2);
  assert.equal(nameScore({ name: 'Bangkok' }, 'Chiang Mai'), 0);
  // A country's name in some language ("Tai") is inside "Kratai" letter-wise, but not word-wise.
  assert.equal(nameScore({ name: 'ประเทศไทย', 'name:xx': 'Tai', alt_name: 'Thai' }, 'Phran Kratai District'), 0);
  assert.equal(areaLabel({ boundary: 'national_park' }), 'National park');
});

test('outline pieces in any direction are stitched; holes go to the right outer', () => {
  const g = (...pts) => pts.map(([lat, lon]) => ({ lat, lon }));
  const members = [
    // big square 0..10 split into 3 ways, one reversed
    { type: 'way', role: 'outer', geometry: g([0, 0], [0, 10], [10, 10]) },
    { type: 'way', role: 'outer', geometry: g([0, 0], [10, 0]) }, // reversed piece
    { type: 'way', role: 'outer', geometry: g([10, 10], [10, 0]) },
    // separate island 20..22
    { type: 'way', role: 'outer', geometry: g([20, 20], [20, 22], [22, 22], [22, 20], [20, 20]) },
    // hole inside the big square
    { type: 'way', role: 'inner', geometry: g([4, 4], [4, 6], [6, 6], [6, 4], [4, 4]) },
    { type: 'node', role: 'label', lat: 5, lon: 5 },
  ];
  const { parts, unclosed } = assembleRings(members);
  assert.equal(unclosed, 0);
  assert.equal(parts.length, 2);
  const big = parts.find((p) => p[0].some(([a]) => a === 10));
  assert.equal(big.length, 2, 'big square has its hole');
  const region = new Region(big);
  assert.equal(region.contains(2, 2), true);
  assert.equal(region.contains(5, 5), false); // in the hole
  assert.equal(new Region(parts.find((p) => p !== big)).contains(21, 21), true);
});

test('broken outlines are reported, not guessed', () => {
  const g = (...pts) => pts.map(([lat, lon]) => ({ lat, lon }));
  const { parts, unclosed } = assembleRings([{ type: 'way', role: 'outer', geometry: g([0, 0], [0, 1], [1, 1]) }]);
  assert.equal(parts.length, 0);
  assert.equal(unclosed, 1);
});

test('viewRect matches the zoom level', () => {
  const r = viewRect(16.715, 99.36, 11);
  const w = r[1][1] - r[0][1];
  assert.ok(Math.abs(w - 0.938) < 0.01, `${w}`); // 1366 px at zoom 11
  assert.ok(r[2][0] > 16.715 && r[0][0] < 16.715);
});
