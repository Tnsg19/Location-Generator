# Location Generator

A browser tool that generates random Street View locations inside a region you draw,
then exports them as map-making.app / GeoGuessr `customCoordinates` JSON.

**Modes:** along roads · intersections · highways/motorways · unofficial Street View · all Street View (incl. unofficial)
**Options:** duplicate range (default 1 km) · pin count · search radius · parallel requests · road types · heading

See [ALGORITHM.md](ALGORITHM.md) for how the generator works and why it is fast.

## Run

It is a static page with no build step. ES modules and Web Workers need `http://`, not `file://`:

```bash
npm start            # or: python3 -m http.server 8080
# open http://localhost:8080
```

It also works as-is on GitHub Pages or any static host.

## Google Maps API key

1. In Google Cloud Console, enable **Maps JavaScript API**.
2. Create an API key and restrict it to **HTTP referrers**: your site and `localhost`.
3. Paste the key into the page. It is stored only in that browser's `localStorage`.
   You can also pass it once as `?key=...`.

## Data sources

- **Google Maps JavaScript API.** Provides the map and `StreetViewService.getPanorama`, which finds and checks coverage.
- **OpenStreetMap via Overpass API.** Provides road geometry and intersections for the road,
  intersection and highway modes. Data © OpenStreetMap contributors (ODbL).
  The public Overpass servers are shared, so very large downloads may be slow or rate-limited.

## Layout

```
index.html          page
css/style.css       styles (light/dark, phone layout)
js/app.js           UI: map, drawing, settings, run, export
js/generator.js     generation loop + per-mode candidate sources
js/geo.js           geometry: region index, sampling, duplicate grid
js/osm-core.js      Overpass query + intersection/segment extraction
js/osm-worker.js    Web Worker wrapper for the OSM download
js/streetview.js    getPanorama wrapper, official/unofficial check
js/export.js        JSON import/export
tests/              node --test (no browser or network needed)
```

```bash
npm test
```
