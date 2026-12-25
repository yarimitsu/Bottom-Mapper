#!/usr/bin/env python3
"""Download samples of NOAA survey grids that are published on MLLW.

    python tools/datum_points/1_fetch_surveys.py build

Takes up to six 0.03 degree windows inside each survey. The windows are small
because at coarse scales the service substitutes merged overviews, which carry no
survey name and come back empty when filtered by survey.
"""
import collections
import concurrent.futures as cf
import json
import random
import sys
from pathlib import Path

import requests
from shapely.geometry import Point, Polygon
from shapely.ops import unary_union

SERVICE = "https://gis.ngdc.noaa.gov/arcgis/rest/services/bag_bathymetry/ImageServer"
SEARCH = "-137.2,57.7,-133.3,59.6"      # west, south, east, north: slightly larger than the map
WINDOWS, HALF = 6, 0.015                # windows per survey, half width in degrees


def footprints():
    """Survey ID -> list of outline polygons."""
    r = requests.get(f"{SERVICE}/query", timeout=60, params={
        "where": "1=1", "geometry": SEARCH, "geometryType": "esriGeometryEnvelope", "inSR": 4326,
        "spatialRel": "esriSpatialRelIntersects", "outFields": "Name,SurveyID,Category",
        "returnGeometry": "true", "outSR": 4326, "geometryPrecision": 3, "f": "json"})
    r.raise_for_status()
    out = collections.defaultdict(list)
    for f in r.json()["features"]:
        if f["attributes"]["Category"] == 1:                # 1 = survey, 2 = overview
            for ring in f["geometry"]["rings"]:
                out[f["attributes"]["SurveyID"]].append(Polygon(ring).buffer(0))
    return out


def pick_windows(surveys):
    random.seed(1)
    jobs = []
    for survey, polygons in surveys.items():
        shape = unary_union(polygons)
        west, south, east, north = shape.bounds
        found = 0
        for _ in range(2000):
            x, y = random.uniform(west, east), random.uniform(south, north)
            if shape.contains(Point(x, y)):
                jobs.append((survey, found, x, y))
                found += 1
                if found == WINDOWS:
                    break
    return jobs


def fetch(job, out):
    survey, i, x, y = job
    rule = {"mosaicMethod": "esriMosaicAttribute", "where": f"SurveyID='{survey}'", "sortField": "LowPS"}
    try:
        r = requests.get(f"{SERVICE}/exportImage", timeout=30, params={
            "bbox": f"{x-HALF},{y-HALF},{x+HALF},{y+HALF}", "bboxSR": 4326, "imageSR": 4326,
            "size": "1000,1000", "format": "tiff", "pixelType": "F32",
            "interpolation": "RSP_NearestNeighbor", "mosaicRule": json.dumps(rule), "f": "image"})
    except requests.RequestException as e:
        return type(e).__name__
    if r.content[:2] not in (b"II", b"MM"):                 # TIFF byte-order marks
        return "not a TIFF"
    (out / f"{survey}_{i}.tif").write_bytes(r.content)
    return "ok"


def main():
    out = Path(sys.argv[1]) / "datum" / "surveys"
    out.mkdir(parents=True, exist_ok=True)
    jobs = pick_windows(footprints())
    with cf.ThreadPoolExecutor(8) as ex:
        result = collections.Counter(ex.map(lambda j: fetch(j, out), jobs))
    print(f"{len(jobs)} windows:", dict(result))
    return 0 if result["ok"] == len(jobs) else 1


if __name__ == "__main__":
    sys.exit(main())
