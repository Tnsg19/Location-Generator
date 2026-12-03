# Algorithm

## Pipeline

```
Regions ─► Candidate points ─► Pre-dedupe ─► Street View lookup ─► Filters ─► Pin
 include/    (depends on mode)   (spatial      (Maps JS API,         type, date, dedupe,
 exclude                          hash)         N in parallel)        inside region
```

1. **Regions.** Each region is either drawn (rectangle, polygon, circle, current view),
   picked from the country list (Natural Earth 1:50m borders), or imported from GeoJSON.
   Each region can be:
   - **Include** or **Exclude**. An exclude region cuts its area out of every include region.
   - **On** or **off**. Off regions stay on the map but are not used.
   - Renamed, zoomed to, or edited vertex by vertex.
   - Saved to and loaded from a GeoJSON file, keeping name, include/exclude, on/off and count.

   Pins are spread in one of two ways:
   - **Across all regions by area.** One run over all include regions together.
   - **Per region.** One run per include region, each with its own pin count.
     Pins from earlier runs count toward the duplicate check of later runs.
2. **Candidates.** Each mode produces candidate points differently (see the next section).
3. **Pre-dedupe.** If a pin already sits within *duplicate range* of the candidate, the
   candidate is dropped **before** any API call.
4. **Street View lookup.** `StreetViewService.getPanorama({location, radius, preference: NEAREST, sources})`,
   with `concurrency` requests in flight (default 20).
5. **Filters.**
   - Official vs unofficial (22-character pano id with a "© Google" copyright = official).
   - **Panorama date.** See below. This step may swap in older imagery at the same spot.
   - Applied to the pano's real position, because snapping can move it up to `radius` metres:
     pano id not already used, no pin within duplicate range, still inside the regions.
6. **Pin.** `{lat, lng, heading, panoId, panoDate, locked}`. Exported in the same format as the sample file.

A run stops on the first of these: target reached; Stop pressed; all candidates tried
(intersection mode); 5,000 attempts in a row without a new pin (the region is full at this
duplicate range); 40 API errors in a row.

### Thai areas (official outlines)
`data/th/` holds every Thai province, district and subdistrict from the Royal Thai Survey
Department dataset (UN OCHA / HDX, CC BY-IGO), built by `tools/build-thai-boundaries.py`:
- **Simplified** with `shapely.coverage_simplify` (~40 m for subdistricts). It keeps shared borders
  identical, so the subdistricts of each province still add up to the province within 0.02%.
- **Encoded** as Google polylines: 15.8 M vertices became 9.2 MB, or 6.1 MB as served compressed.
- **Split** into an index (all 8,430 names and boxes, 757 KB) plus one file per province (15–330 KB),
  so a lookup loads only the province it needs.
- **Finding the areas at a point**: box test over the index, then exact point-in-polygon on the
  few candidates, about 40 ms.

### Regions from a Google Maps link
Google has no API that returns boundary shapes, so the link is used only for **what** and **where**:

1. **Read the link** (`parseMapsLink`): the place name from `/maps/place/<name>/`, the pinned
   location from `!3d<lat>!4d<lng>` (or the `@lat,lng,zoom` centre, or `?q=lat,lng`).
   OpenStreetMap relation/way links and plain `lat, lng` also work. Short `maps.app.goo.gl`
   links cannot be expanded from a web page; the user is asked for the full link.
2. **List the areas containing that point**. Two sources run at the same time:
   - the official Thai data, when the point is in Thailand;
   - one OpenStreetMap `is_in` query, giving country, province, district, subdistrict and
     national parks (timezones and similar are dropped).
   In Thailand, OSM's provinces, districts and subdistricts are dropped as duplicates (often
   incomplete ones) of the official set. If OSM is down, the Thai results still work.
3. **Rank** them. The area whose name matches the link is first and marked. Matching ignores
   accents and words like "District", "Province" and "Amphoe", and compares whole words, so
   "Phran Kratai District" picks the district over its same-named subdistrict, and
   "Tai" (Thailand in some language) does not match "Phran Kra**tai**". The rest follow from
   most to least specific. If the link has a zoom level, a last option adds the
   approximate rectangle that the link showed.
   If **no** area matches the link's name (OpenStreetMap may simply not have that outline yet,
   as with many Thai subdistricts), the page first searches for the name within 15 km, in case
   OSM's border puts Google's pin just outside. If that finds nothing, the chooser says so,
   pre-selects nothing, and keeps "Add region" disabled until the user picks. It used to
   silently pick the smallest area *containing* the pin, which turned a subdistrict into its
   whole district. The fallback rectangle uses the link's view centre (Google fits that view
   to the place's outline), sized to the current window.
   Thai names match as well: prefixes like ตำบล/อำเภอ/จังหวัด are ignored, and vowel and tone marks are kept.
4. **Download the chosen outline** (`relation(id); out geom;`) and **stitch** its pieces:
   pieces are joined end to end in either direction into closed rings, and each hole is
   attached to the smallest outer ring containing it. Pieces that don't close are reported
   and left out, not guessed.

Example: the Phran Kratai District link gives 22 outline pieces → 1 closed ring of 14,658 points, 1,007 km².

## Modes

| Mode | Candidate source | Lookup | Default radius |
|---|---|---|---|
| **Along roads** | Random point **uniform by road length** on OSM roads of the selected types | official only | 50 m |
| **Intersections** | Every grouped junction (see below), in shuffled order, each tried once | official only | 30 m + junction size |
| **Highways / motorways** | Uniform by length on `motorway` + `trunk` (+ `_link` ramps, optional) | official only | 50 m |
| **Unofficial** | Area-uniform random point | any source; keep **unofficial** only | 500 m |
| **All (incl. unofficial)** | Area-uniform random point | any source; keep anything | 500 m |

### Road sampling (uniform by length)
OSM ways are split into segments, and only segments whose midpoint is inside the regions
are kept. Segments are stored in a `Float64Array` with a running total of lengths.
One sample works like this:

```
t = random() * totalLength
i = binarySearch(cumulativeLength, t)        // O(log n)
point = lerp(segment[i], (t - cum[i-1]) / len[i])
```

Every metre of road is equally likely. The segment direction is kept and used as the fallback heading.

### Intersections: count every junction, one pin per real-world intersection

**Step 1: find junction points.** For each node, count its neighbours across all ways:
+1 for the previous node in a way, +1 for the next.

- A node in the middle of one road has degree **2**.
- Two ways joined end to end (the same road split in OSM) also have degree **2**, so they are not junctions.
- Degree **≥ 3** is a junction: a T, a Y, a crossroads, or a roundabout exit.

**Step 2: drop carriageway splits.** Where a two-way road splits into a pair of one-way
carriageways (the start or end of a divided road), the node also has degree 3, but it is
not an intersection. It is recognised by three things:
- the two one-way branches carry traffic in opposite directions (one in, one out);
- they leave the node at a narrow angle (< 60°);
- the third branch is two-way.

A side road meeting a one-way street also has one "in" and one "out" one-way branch, but
those point in opposite directions (~180°), so it still counts.

**Step 3: group with union-find.**
- **Roundabouts.** All nodes of `junction=roundabout|circular` ways are merged, including
  roundabouts drawn as several ways. All exits become one intersection at the
  roundabout's centre. Rings over 300 m across are treated as ordinary roads.
- **Divided roads and complex junctions.** Junctions joined by a road piece shorter than
  *merge distance* (default 50 m, adjustable, 0 = off) are merged. A divided road crossing
  a street gives 2 junction points, and two divided roads crossing give 4; each becomes
  one intersection. A cluster may not grow wider than 4 × merge distance, so a dense
  street grid can't chain into one giant cluster.

**Step 4: one candidate per cluster.** The candidate is the cluster's centre plus its size.
The Street View search radius is widened by that size (max +150 m), so a pano on the ring of
a large roundabout is still found. The camera heading points from the pano toward the centre.

The road-type chips limit which roads take part. For example, selecting Primary and
above gives junctions between major roads only.

### Area-uniform points
The point is sampled uniformly **on the sphere** inside the bounding box:
`lat = asin(U(sin s, sin n))`, `lng = U(w, e)`. Points outside the include regions, or
inside an exclude region, are rejected and redrawn.

## Panorama date filter

| Setting | Behaviour |
|---|---|
| **Any date** | Use the panorama Street View returns (normally the newest). |
| **Latest imagery only** | Use the newest panorama at the spot. If Google lists a newer one than the default, switch to it and lock it. |
| **Date range** (e.g. 2016 – 2022) | Keep the current panorama if its date is in range. Otherwise, with "Also search older imagery" on, pick the **newest older panorama inside the range** and lock it. If none fits, reject the spot. |

From and To accept `YYYY` or `YYYY-MM`, and either one can be empty for an open range.
"2016" means from 2016-01, and "2022" means up to 2022-12.

The list of older panoramas comes from the `time` field of the `getPanorama` response.
That field is **not documented** by Google, so it is read defensively (see `parseHistory`).
If it is missing, only the current imagery is checked, and the status line says so.

A **locked** pin is exported with its top-level `panoId` set. Without it, GeoGuessr would
show the current imagery instead of the chosen older panorama. The "Lock pano ID for every
pin" checkbox does the same for all pins.

## Why it is fast

The only slow step is the network call to Street View (about 100–300 ms each). Everything else is built so that it is never the bottleneck:

| Technique | Where | Cost |
|---|---|---|
| Parallel `getPanorama` pool (default 20) | `generator.js` | about 20× faster than sequential |
| Duplicate check **before** the API call | `generator.js` | avoids wasted requests |
| Duplicate check with a **3-D spatial hash**: points become unit vectors in cubes the size of the duplicate range, so only 27 neighbour cubes are checked; no special case at the poles or the date line | `DupGrid` | O(1) per check |
| Point-in-polygon with a **grid index**: each cell stores whether its centre is inside, plus the polygon edges that touch it; a query flips that state for each edge crossed between the cell centre and the point | `Region` | ~O(1). On real borders it is 12–23× faster than plain ray casting with identical results (Canada: 141 parts, 11k vertices, indexed in 26 ms) |
| Road sampling with prefix sums and binary search | `LineSampler` | O(log n) |
| Junction grouping: one pass to count node degrees, then union-find with path compression | `OsmAccumulator` | ~linear in road nodes |
| Lazy Fisher–Yates shuffle (no repeats, no full shuffle up front) | `shuffledIndices` | O(1) per draw |
| OSM download, JSON parsing and grouping in a **long-lived Web Worker** that keeps the last 3 downloads | `osm-worker.js` | UI never freezes; changing only the grouping settings needs no new download |
| **Road tiles on a fixed grid, saved on this device** (IndexedDB, 90 days). Tiles are whole squares of a global grid (0.25° ≈ 27 km for roads, 3° for highways). They are never trimmed to a region, so any later region touching the same squares reuses them, however regions are drawn or combined. A square counts when its centre is inside a region or a region edge crosses its interior. **Download roads** saves them ahead of time. Stored compactly: node id + coordinates as integers of 1e-7°, 16 bytes per point, 4.7× smaller than Overpass JSON and ~9× faster to load. A saved tile that contains the requested one is reused, and each tile is saved as soon as it arrives | `tile-cache.js`, `osm-core.js` | re-running an area needs **no** server at all; a failed download resumes where it stopped |
| Overpass `out skel geom qt` (tags only for roundabouts and one-way roads, so road and intersection modes share tiles). 5 lanes: 2 on each of the first two servers, 1 on the third. Backoff on 429/5xx. Idle timeout of 90 s with no data: a big tile that keeps streaming is never cut off. A tile that is too heavy (server says `runtime error`, or two timeouts) is retried as 4 smaller tiles, and that split is remembered | `osm-core.js` | smallest payload; overloaded servers don't sink the download; partial data is never mistaken for complete |
| **All pins on one `<canvas>` overlay, with automatic clusters**. Each pin keeps two pre-computed Web Mercator numbers. Every frame, visible pins are counted into a grid of ~44 px cells, fixed in map space per whole zoom level so groups don't jump while panning or during fractional zoom. A cell with 3+ pins is drawn as one circle with its count; neighbouring circles that would overlap are merged; clicking a circle zooms into it. Other pins are drawn as dots | `pin-layer.js` | Draws stay bounded (≤ ~2 per cell) however many pins exist: 6–10 ms per full redraw from 10,000 to 300,000 pins on screen, against 31–946 ms for plain dots. With one Google marker per pin, the tab had crashed at 5,000 |
| **Heatmap mode**: pins counted into a 4 px grid, blurred (two box-blur passes ≈ gaussian), coloured through a lookup table, drawn as one image | `pin-layer.js` | constant ~8 ms per redraw regardless of pin count |

### Big regions (countries)
OSM road data for a whole country can be hundreds of MB. Road mode therefore has a
**"Coverage snap"** source: area-uniform points, snapped to the nearest *official* pano
within 1 km. It needs no download, and because official coverage is almost all on roads,
it still lands on roads.

In **Auto** (the default), regions up to a size **you set** use OSM, and larger ones use snap.
The default limit is 20,000 km². You can also force either source.

Highway mode stays practical at country scale because only motorway and trunk roads are
downloaded, in 3° tiles. Before downloading more than 60 tiles that aren't saved yet, the page asks
for confirmation; tiles already saved on the device don't count.

## Known biases and limits

- **Snapping bias.** Area sampling plus "nearest pano" favours isolated panos, because a lonely
  pano collects all the points around it. Road and intersection modes avoid most of this.
- **Unofficial mode.** The API cannot search for unofficial panos only. With "any source",
  the nearest pano is usually official wherever cars have driven, so unofficial pins come
  mostly from places without car coverage. Expect a low hit rate.
- **OSM coverage ≠ Street View coverage.** Roads without imagery are tried, and they are
  rejected when no pano is within the radius.
- **Older-imagery data is undocumented** (see the date filter section). If Google changes it,
  the date range falls back to current imagery only.
- Regions that cross the antimeridian (±180°) are not supported, except as separate
  parts, the way Natural Earth splits Russia and Fiji.
- Polygon edges are treated as straight lines in latitude/longitude. Over very long edges
  this differs slightly from the line drawn on the map.

## Export format

The same shape as the sample `All Saved Location.json`, one coordinate per line:

```json
{"name":"Generated Locations","customCoordinates":[
{"lat":-31.51,"lng":145.66,"heading":264.84,"pitch":0,"zoom":0,"panoId":null,"countryCode":null,"stateCode":null,"extra":{"panoId":"OivS5Khjb95bJQ48phwNHw","panoDate":"2022-12"}}
]}
```

Loaded JSON files are re-exported unchanged, byte for byte, and their pins count toward the duplicate check.
