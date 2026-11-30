# Thailand administrative boundaries

Official outlines of Thailand's 77 provinces (changwat), 928 districts (amphoe / khet) and
7,425 subdistricts (tambon / khwaeng), used by the "Thai area…" picker and by Google Maps
links that point to a place in Thailand.

- **Source:** *Thailand – Subnational Administrative Boundaries*, Royal Thai Survey Department,
  published by UN OCHA ROAP on the Humanitarian Data Exchange:
  https://data.humdata.org/dataset/cod-ab-tha (valid on 2022-01-22).
- **Licence:** Creative Commons Attribution for Intergovernmental Organisations
  ([CC BY-IGO 3.0](https://creativecommons.org/licenses/by/3.0/igo/)).
- **Changes made here:** outlines simplified with `shapely.coverage_simplify` (about 40 m for
  subdistricts, 60 m for districts, 80 m for provinces; borders shared by neighbouring areas
  stay identical, so no gaps or overlaps appear). Coordinates re-encoded as Google polylines
  (1e-5° ≈ 1 m) and split into one file per province.

| File | Contents |
|---|---|
| `index.json` | every unit: `[code, level (1–3), English name, Thai name, parent code, s, w, n, e]` |
| `TH##.json` | one province: the province, its districts and subdistricts, as polygons of encoded rings |

Rebuild after a new release of the dataset:

```bash
python3 -m venv .venv && .venv/bin/pip install shapely pyogrio
curl -LO https://data.humdata.org/dataset/d24bdc45-eb4c-4e3d-8b16-44db02667c27/resource/ccbf3740-0638-48ea-b612-cdb61ef5462c/download/tha_admin_boundaries.gdb.zip
unzip tha_admin_boundaries.gdb.zip
.venv/bin/python tools/build-thai-boundaries.py tha_admin_boundaries.gdb data/th
```
