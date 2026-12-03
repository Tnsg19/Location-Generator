# Location Generator

**Live:** https://tnsg19.github.io/Location-Generator/

A browser tool that generates random Street View locations inside regions you choose,
then exports them as map-making.app / GeoGuessr `customCoordinates` JSON.

- **Regions:**
  - Sources: rectangle, polygon, circle, current view, country picker, **Thai area picker** (all 77 provinces,
    928 districts and 7,425 subdistricts, official outlines, search in English or Thai), GeoJSON import, or a pasted
    **Google Maps link** (e.g. a district's page): the page lists the areas at that place, with the one
    the link names pre-selected, and adds its outline: official Thai data for places in Thailand, OpenStreetMap
    elsewhere (Google doesn't publish boundary shapes).
  - Each region can be set to include or exclude, switched on or off, renamed, and edited.
  - Pins are spread by area, or set per region.
  - Regions can be saved to and loaded from a GeoJSON file.
- **Modes:**
  - Along roads
  - Intersections: every junction counts; a roundabout or a divided-road crossing counts as one.
  - Highways / motorways
  - Unofficial Street View
  - Any Street View, including unofficial
- **Panorama date:**
  - Any date
  - Latest imagery only
  - A date range such as 2016–2022, optionally using older imagery at each spot
- **Options:** duplicate range (default 1 km), pin count, search radius, parallel requests, road types, heading, size limit for downloading road data.

See [ALGORITHM.md](ALGORITHM.md) for how it works and why it is fast.

## Google Maps API key

1. In Google Cloud Console, enable **Maps JavaScript API** for a project with billing set up.
2. Create an API key. Under *Application restrictions → Websites*, add:
   - `https://tnsg19.github.io/*`
   - `http://localhost:8080/*` (for running it locally)
3. Open the page and paste the key. It is stored only in that browser's `localStorage`.
   You can also pass it once as `?key=...`.
4. Optional: paste a **Map ID** (Google Cloud Console → Map Management, JavaScript type) in the same
   form for a **vector** map with smooth, fractional zoom. Tilt and rotation stay locked so pins
   line up. Without a Map ID the page uses the standard raster map. "Map settings" in the footer
   changes either value.

## Hosting (GitHub Pages)

`.github/workflows/pages.yml` runs the tests and publishes `index.html`, `css/` and `js/`
on every push to `claude/gifted-gauss-b7kzfl` or `main`.

One-time setup: **Settings → Pages → Build and deployment → Source: GitHub Actions**.
After that, re-run the workflow or push a commit.

## Run locally

It is a static page with no build step. ES modules and Web Workers need `http://`, not `file://`:

```bash
npm start            # or: python3 -m http.server 8080
# open http://localhost:8080
```

## Data sources

- **Google Maps JavaScript API.** Provides the map and `StreetViewService.getPanorama`, which finds and checks coverage.
- **OpenStreetMap via Overpass API.** Provides roads and junctions for the road, intersection and
  highway modes. © OpenStreetMap contributors (ODbL). The public Overpass servers are shared,
  so very large downloads may be slow or rate-limited. Downloaded tiles are saved in the browser
  for 90 days, so an area is downloaded once. **Download roads** (next to Generate) fetches them
  ahead of time without generating. "Clear saved roads" in the footer removes them.
- **Natural Earth** 1:50m country borders (public domain), loaded from jsDelivr when the country picker opens.
- **Thailand – Subnational Administrative Boundaries** (Royal Thai Survey Department / UN OCHA, HDX),
  CC BY-IGO 3.0: province, district and subdistrict outlines in [`data/th/`](data/th/README.md), simplified
  and split per province by `tools/build-thai-boundaries.py`. Served with the site, so it works even
  when the OpenStreetMap servers are down.

## Layout

```
index.html          page
css/style.css       styles (light/dark, phone layout)
js/app.js           UI: map, regions, country picker, settings, runs, export
js/generator.js     generation loop + per-mode candidate sources
js/geo.js           geometry: region index, include/exclude, sampling, duplicate grid, GeoJSON
js/osm-core.js      Overpass query, junction detection and grouping
js/osm-worker.js    Web Worker wrapper for the OSM download (keeps recent downloads)
js/boundary.js      Google Maps / OSM link → area list → stitched outline
js/pin-layer.js     pins on one canvas overlay: automatic count clusters, heatmap mode
js/tile-cache.js    OpenStreetMap road tiles saved on this device (IndexedDB, 90 days)
js/thai.js          official Thai province/district/subdistrict outlines (data/th/)
js/dates.js         panorama date filter
js/streetview.js    getPanorama wrapper, official/unofficial check, older-imagery list
js/export.js        JSON import/export
data/th/            Thai boundaries, one file per province (see data/th/README.md)
tools/              build-thai-boundaries.py (regenerates data/th/)
tests/              node --test (no browser or network needed)
```

```bash
npm test
```
