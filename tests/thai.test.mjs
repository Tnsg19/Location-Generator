import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createThaiData, decodePolyline, regionName } from '../js/thai.js';
import { parseMapsLink, nameScore, levelHint, sortOptions } from '../js/boundary.js';
import { Region } from '../js/geo.js';

// Read the real data/th files from disk.
const base = new URL('../data/th/', import.meta.url).href;
const fetcher = async (u) => ({ ok: true, status: 200, json: async () => JSON.parse(fs.readFileSync(new URL(u), 'utf8')) });
const th = createThaiData(base, fetcher);

const MAKHAM_SUNG = 'https://www.google.com/maps/place/Makham+Sung,+Mueang+Phitsanulok+District,+Phitsanulok/@16.9318413,100.2388629,14z/data=!3m1!4b1!4m6!3m5!1s0x30dfa200a47cba9b:0x404fb54b009d9c0!8m2!3d16.9310618!4d100.2544044!16s%2Fm%2F03cjx2t?entry=ttu';
const PHRAN_KRATAI = 'https://www.google.com/maps/place/Phran+Kratai+District,+Kamphaeng+Phet/@16.7150196,99.3608646,11z/data=!3m1!4b1!4m6!3m5!1s0x30de6a93fb528b0b:0x304fb54b00876a0!8m2!3d16.7399494!4d99.5006143!16s%2Fm%2F02phk8z';

test('polyline decoding (Google reference example)', () => {
  assert.deepEqual(decodePolyline('_p~iF~ps|U_ulLnnqC_mqNvxq`@'), [[38.5, -120.2], [40.7, -120.95], [43.252, -126.453]]);
});

test('the Makham Sung link pin is in Makham Sung → Mueang Phitsanulok → Phitsanulok', async () => {
  const info = parseMapsLink(MAKHAM_SUNG);
  const at = await th.areasAt(info.lat, info.lng);
  assert.deepEqual(at.map((u) => u.code), ['TH650116', 'TH6501', 'TH65']);
  assert.equal(nameScore({ name: at[0].th, 'name:en': at[0].en }, info.name), 3);
  const parts = await th.parts('TH650116');
  const km2 = parts.reduce((a, r) => a + new Region(r).area, 0) / 1e6;
  assert.ok(Math.abs(km2 - 26.02) / 26.02 < 0.01, `${km2} km² (official 26.02)`);
  const idx = await th.index();
  assert.equal(regionName(at[0], idx.byCode.get(at[0].parent)), 'Makham Sung, Mueang Phitsanulok');
});

test('outside Thailand: no Thai areas', async () => {
  assert.deepEqual(await th.areasAt(-33.87, 151.21), []);
  assert.deepEqual(await th.areasAt(17.97, 102.6), []); // Vientiane, inside the Thai bbox but in Laos
});

test('search works in English and Thai, filtered by level', async () => {
  assert.equal((await th.search('makham sung'))[0].code, 'TH650116');
  assert.equal((await th.search('มะขามสูง'))[0].code, 'TH650116');
  assert.equal((await th.search('ตำบลมะขามสูง'))[0].code, 'TH650116');
  const pk = await th.search('phran kratai');
  assert.deepEqual(pk.slice(0, 2).map((u) => u.level), [2, 3]); // district before its namesake subdistrict
  assert.ok((await th.search('', { level: 1, limit: 100 })).length === 77);
  assert.equal(await th.where((await th.search('makham sung'))[0]), 'Mueang Phitsanulok, Phitsanulok');
});

test('a "… District" link picks the district even though a subdistrict has the same name', async () => {
  const info = parseMapsLink(PHRAN_KRATAI);
  assert.equal(levelHint(info.name), 6);
  const at = await th.areasAt(info.lat, info.lng);
  const opts = at.map((u) => ({ kind: 'thai', code: u.code, name: u.en, level: { 1: 4, 2: 6, 3: 8 }[u.level], score: nameScore({ name: u.th, 'name:en': u.en }, info.name), contains: true }));
  assert.equal(sortOptions(opts, levelHint(info.name))[0].code, 'TH6206');
  assert.equal(levelHint('Makham Sung Subdistrict'), 8);
  assert.equal(levelHint('ตำบลมะขามสูง'), 8);
  assert.equal(levelHint('Makham Sung'), 0);
});
