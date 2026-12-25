"""NAVD88 -> MLLW correction for BlueTopo in the Juneau / Icy Strait area.

BlueTopo depths are on NAVD88. Charts, and anyone reading a depth on a boat,
use MLLW. NAVD88 zero is above MLLW here, so raw BlueTopo depths read up to
2.4 m too deep. NOAA's VDatum has no Alaska coverage, so the offset is estimated
from places where the same bottom exists on both datums:

  survey  BlueTopo minus NOAA survey grids published on MLLW (used in the fit)
  chart   BlueTopo minus charted soundings, measured pixels only (check only)

Run directly to print the validation:  python tools/datum.py
"""
import csv
from pathlib import Path

import numpy as np
from scipy.interpolate import RBFInterpolator

POINTS = Path(__file__).resolve().parents[1] / "data" / "datum_points.csv"
MAX_IQR = 0.6           # m; wider means a steep or changed bottom, which says little about datum
SMOOTH = 1.0


def load(source):
    rows = [r for r in csv.DictReader(POINTS.open()) if r["source"] == source
            and float(r["q75"]) - float(r["q25"]) <= MAX_IQR]
    return (np.array([r["id"] for r in rows]),
            np.array([[float(r["lon"]), float(r["lat"])] for r in rows]),
            np.array([float(r["median"]) for r in rows]))


def scale(xy):          # degrees to roughly equal distances at 58.5 N
    return np.asarray(xy) * [np.cos(np.radians(58.5)), 1.0]


def fit(xy, d):
    f = RBFInterpolator(scale(xy), d, kernel="linear", smoothing=SMOOTH, degree=0)
    lo, hi = d.min(), d.max()
    # Clamped to the range seen: never extrapolate a datum shift past the evidence.
    return lambda q: np.clip(f(scale(q)), lo, hi)


def offset_model():
    """Function of [[lon, lat], ...] giving meters to subtract from BlueTopo elevation."""
    _, xy, d = load("survey")
    return fit(xy, d)


if __name__ == "__main__":
    ids, xy, d = load("survey")
    err = np.empty_like(d)
    for k in np.unique(ids):
        t = ids == k
        err[t] = fit(xy[~t], d[~t])(xy[t]) - d[t]
    print(f"{len(d)} windows, {len(np.unique(ids))} surveys, offset {d.min():.2f} to {d.max():.2f} m")
    print(f"Leave-one-survey-out error: median abs {np.median(abs(err)):.2f} m, "
          f"90th pct {np.percentile(abs(err), 90):.2f} m, worst {abs(err).max():.2f} m")
    for k in np.unique(ids):
        if abs(err[ids == k]).max() > 0.4:
            print(f"   {k}: at {xy[ids == k].mean(0).round(2)} errors {err[ids == k].round(2)}")
    f = offset_model()
    cid, cxy, cd = load("chart")
    e = f(cxy) - cd
    print(f"Charted soundings (independent, {len(cd)} groups): model minus chart median {np.median(e):+.2f} m, "
          f"IQR {np.percentile(e, 25):+.2f} to {np.percentile(e, 75):+.2f}")
    for name, lon, lat in [("Auke Bay", -134.7, 58.35), ("Lynn Canal N", -135.3, 59.1), ("Icy Strait", -135.6, 58.25),
                           ("Inian Islands", -136.3, 58.25), ("Cape Spencer", -136.7, 58.2)]:
        print(f"   {name:14s} {f([[lon, lat]])[0]:.2f} m")
