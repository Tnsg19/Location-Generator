#!/usr/bin/env python3
"""Build data/th/ — Thailand's official province / district / subdistrict outlines.

Source: Thailand - Subnational Administrative Boundaries (Royal Thai Survey Department,
published by UN OCHA ROAP on HDX), licence CC BY-IGO 3.0:
  https://data.humdata.org/dataset/cod-ab-tha  ("tha_admin_boundaries.gdb.zip")

Usage:
  python3 -m venv .venv && .venv/bin/pip install shapely pyogrio
  .venv/bin/python tools/build-thai-boundaries.py path/to/tha_admin_boundaries.gdb data/th

Output:
  data/th/index.json      every unit: [code, level, English name, Thai name, parent code, s, w, n, e]
  data/th/<TH##>.json     one file per province: the province, its districts and subdistricts,
                          each as polygons of Google-polyline-encoded rings (precision 1e-5°)

Outlines are simplified with shapely.coverage_simplify, which keeps borders shared by
neighbouring units identical (no gaps or overlaps appear between them).
"""
import json
import math
import os
import sys
from datetime import date

import numpy as np
import pyogrio
import shapely

# level, layer, field prefix, simplification tolerance (degrees, ~ metres x 1e-5)
LEVELS = [
    (1, "tha_admin1", "adm1", 0.0008),
    (2, "tha_admin2", "adm2", 0.0006),
    (3, "tha_admin3", "adm3", 0.0004),
]


def enc_val(v):
    v = v << 1
    if v < 0:
        v = ~v
    out = []
    while v >= 0x20:
        out.append(chr((0x20 | (v & 0x1F)) + 63))
        v >>= 5
    out.append(chr(v + 63))
    return "".join(out)


def encode_ring(coords):
    """[(lng, lat), ...] → Google encoded polyline of lat,lng (closing point and repeats dropped)."""
    pts = []
    for lng, lat in coords:
        p = (round(lat * 1e5), round(lng * 1e5))
        if not pts or pts[-1] != p:
            pts.append(p)
    if len(pts) > 1 and pts[0] == pts[-1]:
        pts.pop()
    if len(pts) < 3:
        return None
    out, plat, plng = [], 0, 0
    for lat, lng in pts:
        out.append(enc_val(lat - plat))
        out.append(enc_val(lng - plng))
        plat, plng = lat, lng
    return "".join(out)


def encode_geom(g):
    polys = list(g.geoms) if g.geom_type == "MultiPolygon" else [g]
    parts = []
    for poly in polys:
        rings = [encode_ring(poly.exterior.coords)] + [encode_ring(r.coords) for r in poly.interiors]
        if rings[0] is None:
            continue
        parts.append([r for r in rings if r])
    return parts


def main(gdb, out_dir):
    os.makedirs(out_dir, exist_ok=True)
    units, by_province, version = [], {}, None
    for level, layer, f, tol in LEVELS:
        meta, _, wkb, fields = pyogrio.raw.read(gdb, layer=layer)
        names = meta["fields"].tolist()
        col = lambda n: fields[names.index(n)]
        geoms = shapely.coverage_simplify(shapely.from_wkb(wkb), tol)
        geoms = np.array([g if g.is_valid else shapely.make_valid(g) for g in geoms])
        codes, en, th = col(f"{f}_pcode"), col(f"{f}_name"), col(f"{f}_name1")
        parent = col(f"adm{level - 1}_pcode") if level > 1 else [None] * len(codes)
        prov = col("adm1_pcode")
        if version is None and "valid_on" in names:
            version = str(col("valid_on")[0])[:10]
        for i, g in enumerate(geoms):
            if g.is_empty:
                continue
            w, s, e, n = g.bounds
            # bbox rounded outward so it always contains the outline
            box = [math.floor(s * 1000) / 1000, math.floor(w * 1000) / 1000, math.ceil(n * 1000) / 1000, math.ceil(e * 1000) / 1000]
            units.append([str(codes[i]), level, str(en[i]).strip(), str(th[i]).strip(), parent[i] and str(parent[i]), *box])
            by_province.setdefault(str(prov[i]), {})[str(codes[i])] = encode_geom(g)
        print(f"level {level}: {len(geoms)} units", file=sys.stderr)

    index = {
        "source": "Thailand - Subnational Administrative Boundaries, Royal Thai Survey Department / UN OCHA ROAP (HDX)",
        "sourceUrl": "https://data.humdata.org/dataset/cod-ab-tha",
        "license": "CC BY-IGO 3.0",
        "changes": "Outlines simplified (shapely.coverage_simplify, ~40-80 m) and re-encoded as polylines.",
        "validOn": version,
        "built": date.today().isoformat(),
        "levels": {"1": "Province", "2": "District", "3": "Subdistrict"},
        "units": units,
    }
    with open(os.path.join(out_dir, "index.json"), "w", encoding="utf-8") as fh:
        json.dump(index, fh, ensure_ascii=False, separators=(",", ":"))
    for code, data in by_province.items():
        with open(os.path.join(out_dir, f"{code}.json"), "w", encoding="utf-8") as fh:
            json.dump({"code": code, "units": data}, fh, separators=(",", ":"))
    print(f"{len(units)} units, {len(by_province)} province files → {out_dir}", file=sys.stderr)


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2])
