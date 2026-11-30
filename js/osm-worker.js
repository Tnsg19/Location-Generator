// osm-worker.js — downloads + parses OpenStreetMap roads off the main thread.
// Message in:  { id, key, regions:{inc,exc}, regex, tileDeg, wantSegments, wantIntersections,
//                mergeMeters, groupRoundabouts, endpoints }
// Messages out: {id, type:'progress', done, total, ways} … {id, type:'done', segments, cum, intersections, stats}
//
// Downloaded roads are kept per `key` (last 3), so re-running with different grouping
// settings, or the same region again, needs no new download.

import { RegionSet } from './geo.js';
import { downloadRoads } from './osm-core.js';
import { openTileCache } from './tile-cache.js';

const cache = new Map(); // finished downloads in memory (last 3), for instant regrouping
const tiles = openTileCache(); // individual tiles saved on this device (IndexedDB)

async function download(data) {
  const { id, regions, regex, tileDeg, wantSegments, wantIntersections, endpoints } = data;
  return downloadRoads({
    regionSet: RegionSet.fromTransfer(regions), regex, tileDeg, wantSegments, wantIntersections, endpoints,
    onProgress: (p) => self.postMessage({ id, type: 'progress', ...p }),
    cache: tiles,
  });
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
