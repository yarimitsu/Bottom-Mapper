#!/usr/bin/env python3
"""Reduce the matched depths to one median offset per location: data/datum_points.csv.

    python tools/datum_points/4_group_points.py build OUT.csv
"""
import csv
import sys
from pathlib import Path

import numpy as np

# source: (cell size in degrees, fewest points worth a median)
RULES = {"survey": (0.04, 200), "chart": (0.1, 8)}


def rows(folder, source):
    for path in sorted(folder.glob(f"{source}s_*.csv")):
        with path.open(newline="") as f:
            for r in csv.DictReader(f):
                # Charted soundings: only where BlueTopo is measured, and not very deep,
                # where a small position error means a large depth difference
                if source == "survey" or (r["measured"] == "TRUE" and float(r["dep"]) < 200):
                    yield r["id"], float(r["lon"]), float(r["lat"]), float(r["d"])


def main():
    folder, out = Path(sys.argv[1]) / "datum", Path(sys.argv[2])
    table = []
    for source, (cell, fewest) in RULES.items():
        groups = {}
        for name, lon, lat, d in rows(folder, source):
            groups.setdefault((name, round(lon / cell), round(lat / cell)), []).append((lon, lat, d))
        for (name, _, _), v in groups.items():
            v = np.array(v)
            if len(v) >= fewest:
                q = np.percentile(v[:, 2], [25, 50, 75])
                table.append([source, name, *v[:, :2].mean(0).round(4), len(v), *q.round(3)])
    if not table:
        raise SystemExit(f"No matched depths found in {folder}")
    with out.open("w", newline="") as f:
        w = csv.writer(f, lineterminator="\n")
        w.writerow("source id lon lat n q25 median q75".split())
        w.writerows(sorted(table, key=lambda r: r[:3]))
    print(len(table), "points")


if __name__ == "__main__":
    main()
