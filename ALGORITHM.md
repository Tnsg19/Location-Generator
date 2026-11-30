# Algorithm

## Pipeline

```
Region(s) ─► Candidate points ─► Pre-dedupe ─► Street View lookup ─► Filters ─► Pin
 drawn /      (depends on mode)   (spatial      (Maps JS API,         type, dedupe,
 GeoJSON                           hash)         N in parallel)        inside region
```

1. **Region.** One or more polygons, drawn on the map (rectangle, polygon, current view) or
   imported from GeoJSON (Polygon or MultiPolygon, holes supported).
2. **Candidates.** Each mode produces candidate points differently (see the next section).
3. **Pre-dedupe.** If a pin already sits within *duplicate range* of the candidate, the
   candidate is dropped **before** any API call. This saves requests once a region fills up.
4. **Street View lookup.** `StreetViewService.getPanorama({location, radius, preference: NEAREST, sources})`,
   with `concurrency` requests in flight (default 20).
5. **Filters, applied to the pano's real position.** Snapping can move a point up to `radius` metres:
   - official vs unofficial (22-character pano id with a "© Google" copyright = official)
   - pano id not already used
   - no pin within duplicate range of the pano position
   - still inside the region
6. **Pin.** `{lat, lng, heading, panoId, panoDate}`. Exported in the same format as the sample file.

The run stops on the first of these: target reached; Stop pressed; all candidates tried
(intersection mode); 5,000 attempts in a row without a new pin (the region is full at this
duplicate range); 40 API errors in a row.

## Modes

| Mode | Candidate source | Lookup | Default radius |
|---|---|---|---|
| **Along roads** | Random point **uniform by road length** on OSM roads of the selected types | official only | 50 m |
| **Intersections** | Every OSM junction in the region, in shuffled order, each tried once | official only | 30 m |
| **Highways / motorways** | Uniform by length on `motorway` + `trunk` (+ `_link` ramps, optional) | official only | 50 m |
| **Unofficial** | Area-uniform random point | any source; keep **unofficial** only | 500 m |
| **All (incl. unofficial)** | Area-uniform random point | any source; keep anything | 500 m |

### Road sampling (uniform by length)
OSM ways are split into segments, and only segments whose midpoint is inside the region
are kept. Segments are stored in a `Float64Array` with a running total of lengths.
One sample works like this:

```
t = random() * totalLength
i = binarySearch(cumulativeLength, t)        // O(log n)
point = lerp(segment[i], (t - cum[i-1]) / len[i])
```

Every metre of road is equally likely, so a 100 km road gets 100 times the pins of a 1 km road.
The segment direction is kept and used as the fallback heading.

### Intersection detection (graph degree ≥ 3)
For each node, count its neighbours across all ways: +1 for the previous node in a way,
+1 for the next.

- A node in the middle of one road has degree **2**.
- Two ways joined end to end (the same road split in OSM) also have degree **2**, so they are not counted.
- A T-junction has degree **3**. A crossroads has degree **4**.
- A roundabout's closing node has degree 2; each road joining the roundabout makes a degree-3 node.

This takes one pass over the data and a `Map<nodeId, degree>`. Ways are de-duplicated by id,
because a way that crosses a tile border is returned twice.
The road-type chips also apply here. For example, selecting only Primary and above gives
junctions between major roads only.

### Area-uniform points
The point is sampled uniformly **on the sphere** inside the bounding box:
`lat = asin(U(sin s, sin n))`, `lng = U(w, e)`. Points outside the polygon are rejected and
redrawn. With plain uniform latitude, points near the poles would be over-sampled.

## Why it is fast

The only slow step is the network call to Street View (about 100–300 ms each). Everything else is built so that it is never the bottleneck:

| Technique | Where | Cost |
|---|---|---|
| Parallel `getPanorama` pool (default 20) | `generator.js` | about 20× faster than sequential |
| Duplicate check **before** the API call | `generator.js` | avoids wasted requests |
| Duplicate check with a **3-D spatial hash**: points become unit vectors in cubes the size of the duplicate range, so only 27 neighbour cubes are checked; no special case at the poles or the date line | `DupGrid` | O(1) per check |
| Point-in-polygon with a **grid index**: each cell stores whether its centre is inside, plus the polygon edges that touch it; a query flips that state for each edge crossed between the cell centre and the point | `Region` | ~O(1), even for country outlines with 10k+ vertices |
| Road sampling with prefix sums and binary search | `LineSampler` | O(log n) |
| Lazy Fisher–Yates shuffle (no repeats, no full shuffle up front) | `shuffledIndices` | O(1) per draw |
| OSM download, JSON parsing and graph building in a **Web Worker**; results returned as transferable typed arrays | `osm-worker.js` | UI never freezes |
| Overpass `out skel geom qt` (no tags, smallest payload); big regions split into tiles, 2 tiles in parallel | `osm-core.js` | |
| OSM result cached per region and road-type set | `app.js` | a second run with the same region and road types downloads nothing |
| Map pins on one `google.maps.Data` layer; counter and stats updated once per animation frame | `app.js` | handles thousands of pins |

### Big regions (countries)
OSM road data for a whole country can be hundreds of MB. Road mode therefore has a
**"Coverage snap"** source: area-uniform points, snapped to the nearest *official* pano
within 1 km. It needs no download, and because official coverage is almost all on roads,
it still lands on roads. In **Auto** (the default), regions over 20,000 km² use snap and
smaller ones use OSM. Highway mode stays practical at country scale because only
motorway and trunk roads are downloaded, in 3° tiles. Before downloading more than
40 tiles, the page asks for confirmation.

## Known biases and limits

- **Snapping bias.** Area sampling plus "nearest pano" favours isolated panos, because a lonely
  pano collects all the points around it. Road and intersection modes avoid most of this,
  since candidates are already on roads.
- **Unofficial mode.** The API cannot search for unofficial panos only. With "any source",
  the nearest pano is usually official wherever cars have driven, so unofficial pins come
  mostly from places without car coverage. Expect a low hit rate.
- **OSM coverage ≠ Street View coverage.** Roads without imagery are tried, and they are
  rejected when no pano is within the radius.
- Regions that cross the antimeridian (±180°) are not supported yet.
- Polygon edges are treated as straight lines in latitude/longitude. Over very long edges
  this differs slightly from the line drawn on the map.

## Export format

The same shape as the sample `All Saved Location.json`, one coordinate per line:

```json
{"name":"Generated Locations","customCoordinates":[
{"lat":-31.51,"lng":145.66,"heading":264.84,"pitch":0,"zoom":0,"panoId":null,"countryCode":null,"stateCode":null,"extra":{"panoId":"OivS5Khjb95bJQ48phwNHw","panoDate":"2022-12"}}
]}
```

"Lock pano ID" also fills the top-level `panoId`, which pins that exact panorama.
Loaded JSON files are re-exported unchanged, byte for byte, and their pins count toward the duplicate check.
