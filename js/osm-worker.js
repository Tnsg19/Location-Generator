// osm-worker.js — downloads + parses OpenStreetMap roads off the main thread.
// Message in:  { regions, regex, tileDeg, wantSegments, wantIntersections, endpoints }
// Messages out: {type:'progress', done, total, ways} … {type:'done', segments, cum, intersections, stats}

import { RegionSet } from './geo.js';
import { OsmAccumulator, buildQuery, tileBBoxes } from './osm-core.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchOverpass(query, endpoints) {
  let lastErr;
  for (let attempt = 0; attempt < endpoints.length * 2; attempt++) {
    const url = endpoints[attempt % endpoints.length];
    try {
      const res = await fetch(url, { method: 'POST', body: new URLSearchParams({ data: query }) });
      if (res.ok) return await res.json(); // JSON parse happens here, off the UI thread
      lastErr = new Error(`Overpass HTTP ${res.status}`);
      if (res.status === 429 || res.status >= 500) await sleep(1500 * (attempt + 1));
    } catch (err) {
      lastErr = err;
      await sleep(1000);
    }
  }
  throw lastErr;
}

self.onmessage = async ({ data }) => {
  const { regions, regex, tileDeg, wantSegments, wantIntersections, endpoints } = data;
  try {
    const rs = RegionSet.fromTransfer(regions);
    const tiles = tileBBoxes(rs, tileDeg);
    const acc = new OsmAccumulator(rs, { wantSegments, wantIntersections });
    let next = 0, done = 0;
    // Overpass gives each client ~2 slots; more parallelism just gets 429s.
    const lane = async () => {
      while (next < tiles.length) {
        const tile = tiles[next++];
        const json = await fetchOverpass(buildQuery(tile, regex), endpoints);
        acc.addElements(json.elements || []);
        done++;
        self.postMessage({ type: 'progress', done, total: tiles.length, ways: acc.wayCount });
      }
    };
    await Promise.all([lane(), lane()]);
    const out = acc.finish();
    self.postMessage({ type: 'done', ...out }, [out.segments.buffer, out.cum.buffer, out.intersections.buffer]);
  } catch (err) {
    self.postMessage({ type: 'error', message: String(err?.message || err) });
  }
};
