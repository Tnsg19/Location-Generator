// osm-worker.js — downloads + parses OpenStreetMap roads off the main thread.
// Message in:  { id, key, regions:{inc,exc}, regex, tileDeg, wantSegments, wantIntersections,
//                mergeMeters, groupRoundabouts, endpoints }
// Messages out: {id, type:'progress', done, total, ways} … {id, type:'done', segments, cum, intersections, stats}
//
// Downloaded roads are kept per `key` (last 3), so re-running with different grouping
// settings, or the same region again, needs no new download.

import { RegionSet } from './geo.js';
import { OsmAccumulator, buildQuery, tileBBoxes } from './osm-core.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const cache = new Map();

const REQUEST_TIMEOUT = 90000; // a hung server must not stall the download

/**
 * Fetch one tile. Starts at server `start` and moves to the next server on an error,
 * a rate limit or a timeout. Servers that just failed are tried later, not first.
 */
async function fetchOverpass(query, endpoints, start = 0) {
  let lastErr;
  for (let attempt = 0; attempt < endpoints.length * 2; attempt++) {
    const url = endpoints[(start + attempt) % endpoints.length];
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), REQUEST_TIMEOUT);
    try {
      const res = await fetch(url, { method: 'POST', body: new URLSearchParams({ data: query }), signal: ctrl.signal });
      if (res.ok) return await res.json(); // JSON parse happens here, off the UI thread
      lastErr = new Error(`${new URL(url).host} answered HTTP ${res.status}`);
      if (res.status === 429 || res.status >= 500) await sleep(1000 * (attempt + 1));
    } catch (err) {
      lastErr = err?.name === 'AbortError' ? new Error(`${new URL(url).host} timed out`) : err;
      await sleep(500);
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastErr;
}

async function download(data) {
  const { id, regions, regex, tileDeg, wantSegments, wantIntersections, endpoints } = data;
  const rs = RegionSet.fromTransfer(regions);
  const tiles = tileBBoxes(rs, tileDeg);
  const acc = new OsmAccumulator(rs, { wantSegments, wantIntersections });
  let next = 0, done = 0;
  // One lane per server (max 3): each server only sees ~1 request at a time, which stays
  // inside the public servers' per-client limits, and a slow server only slows its own lane.
  const lane = async (start) => {
    while (next < tiles.length) {
      const tile = tiles[next++];
      const json = await fetchOverpass(buildQuery(tile, regex, { withTags: wantIntersections }), endpoints, start);
      acc.addElements(json.elements || []);
      done++;
      self.postMessage({ id, type: 'progress', done, total: tiles.length, ways: acc.wayCount });
    }
  };
  await Promise.all(endpoints.slice(0, 3).map((_, i) => lane(i)));
  return acc;
}

self.onmessage = async ({ data }) => {
  const { id, key, mergeMeters, groupRoundabouts } = data;
  try {
    let acc = cache.get(key);
    if (acc) cache.delete(key); // re-insert below = most recently used
    else acc = await download(data);
    cache.set(key, acc);
    while (cache.size > 3) cache.delete(cache.keys().next().value);

    if (mergeMeters != null) acc.mergeMeters = mergeMeters;
    if (groupRoundabouts != null) acc.groupRoundabouts = groupRoundabouts;
    const out = acc.finish(); // fresh copies each time, safe to transfer
    self.postMessage({ id, type: 'done', ...out }, [out.segments.buffer, out.cum.buffer, out.intersections.buffer]);
  } catch (err) {
    self.postMessage({ id, type: 'error', message: String(err?.message || err) });
  }
};
