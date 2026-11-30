// generator.js — the generation loop. UI-agnostic: takes a candidate source and a
// Street View lookup function, so it can be unit-tested with a fake lookup.

import { DupGrid, bearing, haversine, normHeading, shuffledIndices } from './geo.js';

export const MODES = {
  road: {
    label: 'Random along roads',
    hint: 'Uniform by road length (OpenStreetMap), snapped to official coverage.',
    officialOnly: true, accept: 'official', osm: 'roads', radius: 50, snapRadius: 1000,
  },
  intersection: {
    label: 'Random intersections',
    hint: 'Road junctions (OSM nodes with degree ≥ 3), snapped to the nearest official pano.',
    officialOnly: true, accept: 'official', osm: 'intersections', radius: 30,
  },
  highway: {
    label: 'Random along highways / motorways',
    hint: 'Only motorway + trunk roads (optionally their ramps).',
    officialOnly: true, accept: 'official', osm: 'highways', radius: 50,
  },
  unofficial: {
    label: 'Random unofficial Street View',
    hint: 'User-contributed photospheres only. Sparse — expect many misses.',
    officialOnly: false, accept: 'unofficial', osm: null, radius: 500,
  },
  all: {
    label: 'Random any Street View (incl. unofficial)',
    hint: 'Area-uniform points, nearest pano of any kind.',
    officialOnly: false, accept: 'any', osm: null, radius: 500,
  },
};

/**
 * Candidate generator per mode. Returns next() → {lat,lng,kind,bearing?} | null (exhausted).
 *  - 'road' / 'highway'   : LineSampler (uniform by length)
 *  - 'intersection'       : shuffled junction list, each tried once
 *  - 'area' / unofficial / all : area-uniform random point in the regions
 */
export function makeCandidateSource(kind, { regionSet, sampler, intersections, rng = Math.random }) {
  if (kind === 'road' || kind === 'highway') {
    if (!sampler || !sampler.count) throw new Error('No roads of the selected type were found in this region.');
    return () => ({ ...sampler.sample(rng), kind });
  }
  if (kind === 'intersection') {
    const n = intersections ? intersections.length / 2 : 0;
    if (!n) throw new Error('No intersections were found in this region.');
    const next = shuffledIndices(n, rng);
    return () => {
      const i = next();
      return i < 0 ? null : { lat: intersections[2 * i], lng: intersections[2 * i + 1], kind };
    };
  }
  return () => {
    const p = regionSet.randomPoint(rng);
    return p ? { ...p, kind: 'area' } : null;
  };
}

export function pickHeading(c, pano, rng, mode = 'road') {
  if (mode === 'random') return rng() * 360;
  if (c.kind === 'intersection' && haversine(pano.lat, pano.lng, c.lat, c.lng) > 6) {
    return bearing(pano.lat, pano.lng, c.lat, c.lng); // look into the junction
  }
  if (pano.links && pano.links.length) return normHeading(pano.links[Math.floor(rng() * pano.links.length)]);
  if (Number.isFinite(c.bearing)) return normHeading(c.bearing + (rng() < 0.5 ? 0 : 180));
  return rng() * 360;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Concurrent generation loop.
 * opts: { next, lookup, regionSet, target, dupMeters, radius, concurrency, accept,
 *         officialOnly, outdoorOnly, existing, headingMode, rng, signal,
 *         stallLimit, onPin, onProgress }
 */
export async function runGenerator(opts) {
  const {
    next, lookup, regionSet, target,
    dupMeters = 1000, radius = 50, concurrency = 20,
    accept = 'official', officialOnly = true, outdoorOnly = false,
    existing = [], headingMode = 'road', rng = Math.random, signal,
    stallLimit = 5000, onPin = () => {}, onProgress = () => {},
  } = opts;

  const grid = new DupGrid(dupMeters);
  const seenPanos = new Set();
  for (const p of existing) {
    grid.add(p.lat, p.lng);
    if (p.panoId) seenPanos.add(p.panoId);
  }

  const stats = {
    found: 0, target, attempts: 0, calls: 0, hits: 0, noCoverage: 0,
    dupSkipped: 0, wrongType: 0, outside: 0, errors: 0,
    started: Date.now(), reason: '',
  };
  let sinceLastPin = 0;
  let stop = false; // no new candidates; in-flight lookups still complete
  let backoff = 0;
  let errorStreak = 0;

  const finish = (reason) => { if (!stop) { stop = true; stats.reason = reason; } };

  async function worker() {
    let syncStreak = 0;
    while (!stop) {
      if (signal?.aborted) return finish('stopped');
      if (stats.found >= target) return finish('target reached');
      if (sinceLastPin >= stallLimit) return finish('region saturated (no new pins found recently)');

      const c = next();
      if (!c) return finish('all candidates tried');
      stats.attempts++;
      sinceLastPin++;

      // 1) Cheap pre-filter: skip the API call if a pin already sits within range.
      if (grid.has(c.lat, c.lng)) {
        stats.dupSkipped++;
        if (++syncStreak > 500) { syncStreak = 0; await sleep(0); } // keep the UI responsive
        continue;
      }
      syncStreak = 0;

      // 2) Street View lookup (the only slow step — run `concurrency` of them in parallel).
      if (backoff) await sleep(backoff);
      let pano;
      stats.calls++;
      try {
        pano = await lookup(c.lat, c.lng, radius, { officialOnly, outdoorOnly });
        backoff = 0;
        errorStreak = 0;
      } catch (err) {
        stats.errors++;
        stats.lastError = String(err?.code || err?.message || err);
        if (++errorStreak >= 40) return finish(`Street View requests keep failing (${stats.lastError})`);
        backoff = Math.min(8000, (backoff || 250) * 2); // rate limited / transient → back off
        onProgress(stats);
        continue;
      }
      if (signal?.aborted) break;
      if (!pano) { stats.noCoverage++; onProgress(stats); continue; }
      stats.hits++;

      // 3) Type filter (official vs unofficial).
      const ok = accept === 'any' || (accept === 'official' ? pano.official : !pano.official);
      if (!ok) { stats.wrongType++; onProgress(stats); continue; }

      // 4) Post-filter on the pano's real position (snapping can move it ~radius metres).
      if (seenPanos.has(pano.panoId) || grid.has(pano.lat, pano.lng)) {
        stats.dupSkipped++; onProgress(stats); continue;
      }
      if (!regionSet.contains(pano.lat, pano.lng)) { stats.outside++; onProgress(stats); continue; }
      if (stats.found >= target) break;

      seenPanos.add(pano.panoId);
      grid.add(pano.lat, pano.lng);
      stats.found++;
      sinceLastPin = 0;
      onPin({
        lat: pano.lat,
        lng: pano.lng,
        heading: pickHeading(c, pano, rng, headingMode),
        panoId: pano.panoId,
        panoDate: pano.panoDate,
        official: pano.official,
      });
      onProgress(stats);
    }
  }

  await Promise.all(Array.from({ length: Math.max(1, concurrency) }, worker));
  if (!stats.reason) stats.reason = signal?.aborted ? 'stopped' : 'target reached';
  stats.elapsed = Date.now() - stats.started;
  return stats;
}
