# Bottom Mapper

Nautical chart and measured bottom relief, with your position and saved spots. Runs in a browser and,
once saved to a tablet or phone, works with no signal. Area: Juneau, Lynn Canal, Stephens Passage, Icy Strait
and Cross Sound, Alaska (57.75-59.55 N, 133.4-137.0 W).

**Not for navigation.** Use it with a chartplotter, not in place of one. Tablet and phone GPS is typically
good to several meters, so the position is less precise than the best bottom data.

Address: https://bottom-mapper.oceanbight.com

## See it on this computer

- **The full map:** double-click `open_full_map.cmd`. It opens the app in the browser, as on the website.
  Close its window when finished. It needs Node.js.
- **Quick look:** double-click `index.html`. This is a small preview that shows the bottom only near
  Gustavus. Elsewhere it has the soundings but no relief.

## Put it online (once)

1. In the DNS settings for oceanbight.com, add a CNAME record: host `bottom-mapper`, value
   `yarimitsu.github.io`.
2. Create an empty GitHub repository named `bottom-mapper`, commit, and push. The first push is about
   500 MB.
3. In the repository, *Settings*, *Pages*: deploy from the branch `main`, folder `/ (root)`. Check
   that *Custom domain* says `bottom-mapper.oceanbight.com`, and type it in if it is empty.
4. When GitHub has issued the certificate, tick *Enforce HTTPS*. This can take from minutes to a day.
   Location and offline use need https.

Do this before setting up a tablet or phone. The saved map and spots belong to the web address, so they do not
follow if the address changes.

## Set up a tablet or phone (once)

On wifi, with about 1 GB free. These steps are for Android, and menu wording varies a little between
versions.

1. Open https://bottom-mapper.oceanbight.com in **Chrome**.
2. Chrome menu (three dots), *Add to Home screen*, *Install*. Close Chrome.
3. Open **Bottom Mapper** from the home screen. Allow location when asked: *Precise*, *While using the
   app*.
4. Tap **Online map. Save it for use with no signal**, then **Save map**. Keep the app open until it
   says the map is saved. If the connection drops, tap *Save map* again and it continues.

On an iPhone or iPad, use Safari: *Share*, *Add to Home Screen*, then steps 3 and 4. Saving the map needs
iOS 26 or newer. The app has not been tried on an iPhone, so do the check below before relying on it.

## Check it before leaving the dock

1. Tap *Help* and scroll to the end. *Ready for no signal?* must say **Yes**.
2. Turn on airplane mode, swipe the app closed, go outside and open it again. The chart, the boat and
   any saved spots should appear. The first GPS fix can take several minutes.
3. Optional: copy `data/tablet_check.gpx` to the device, then tap *Spots*, *Import GPX* and pick it. The
   TEST spot should say **79 ft (measured)**. Delete it afterward.

## Use it

*Help* in the app explains every button, the boat symbol, the depth readout and what to do when
something is wrong. The essentials:

- **Mark spot** saves the boat's position. **Press and hold** the map to save any other place.
- **Go to**, in the Spots list, shows distance and true bearing to a spot.
- **The banner** shows the depth under the boat, or wherever you point a mouse or touch the map.
- **Bright** is bottom measured by sonar. **Pale** is estimated between scattered soundings: the broad
  shape is a fair guide, but rocks and pinnacles may be missing. About 63% of the area is estimated,
  including most of the water around Juneau. *Options* can turn the pale look off.
- **Small bold numbers** appear when you zoom in. They are the soundings from NOAA's original survey sheets,
  typically 15 to 60 m apart, where the chart prints only a few. Turn them off in *Options*. There are none where
  newer sonar covers the whole bottom.
- Depths are for average low tide (MLLW), with no tide correction.
- **Spots exist only on the device.** Export them regularly (*Spots*, *Export GPX*) and copy the file
  elsewhere. Uninstalling the app or clearing Chrome's data deletes the spots and the map.

---

# For developers

Plain HTML and JavaScript with no build step. Leaflet 1.9.4 and the two fonts are in `vendor/`, so the
app makes no requests to other sites. Icons are made from `oceanbightlogo.gif`. After editing any file
listed in `sw.js`, change `VERSION` there, or installed copies keep the old one.

## Data

| | Source | Notes |
|---|---|---|
| Depth | NOAA BlueTopo, 453 tiles (December 2026) | shifted from NAVD88 to MLLW |
| Depth | NOAA survey H14230, Graves Harbor, 2025 | 4 m; not yet in BlueTopo |
| Depth | USGS Open-File Report 02-391, lower Glacier Bay, 2001 | 5 m; BlueTopo marks it as interpolated |
| Depth | Sonar from 10 cruises of the ships Healy, Sikuliaq and Thompson, 2010-2022 | 8 or 16 m; raw files from NOAA NCEI, corrected for tide here |
| Depth | Zimmermann and Prescott 2015, central Gulf of Alaska | 100 m; offshore only, in `data/offshore.js` |
| Soundings | NOAA survey sheets, 1926-2009, digitized by NOAA NCEI | 1.42 million, in `data/soundings.js` |
| Chart | NOAA Chart Display Service, zoom 8-14 | layers 0-7; soundings in feet |

**Coverage.** Sonar covers 37% of the water in the area (3,350 of 9,050 km2), at 4 to 30 m detail. BlueTopo
alone covers 27%. The rest is interpolated between soundings. In Lynn Canal and Stephens Passage, apart
from the ship tracks, those are NOAA surveys from 1996-99 that were released only as soundings 46-80 m
apart.

**Which source wins.** The finest sonar at each place. Ship tracks are used only where nothing else
measured the bottom. See `SOURCES` in `tools/build_depth.py`.

**Offshore.** West and south of the main map, the shelf from Yakutat to Cape Ommaney comes from Zimmermann and
Prescott's grid, made from corrected smooth sheets and sonar. It includes the Fairweather Ground. It is not
used inside the main map, because its 100 m cells follow the soundings less closely there: in Lisianski Strait,
0.9 m (median) against 0.3 m. The chart covers this area only at zoom 8-10.

**Ship sonar.** It was recorded in transit, not by survey crews, so it is less exact. Of 202 files, 6 were
left out for scatter and 10 for false depths of thousands of meters. Cruises differ from each other by up
to 4 m (median). They are blended where they meet, and no depth is shifted to make them agree.

**Soundings.** `tools/build_soundings.py` drops soundings NOAA rejected, those on full sonar coverage, and older
ones within 60 m of a newer survey. Where numbers compete for space, the shallowest shows first. The
relief between the soundings comes from BlueTopo, which used most of the same surveys: it matches them
to 0.1-0.8 m (median, by area).

**Positions.** Each survey was compared with modern sonar, NOAA's electronic charts and neighboring surveys.

- Surveys from 1901-26 plot 180 to 300 m out of place, so they are left out, except H04640 at Cape Spencer,
  which agrees within 20 m.
- Of the later ones, 13 are left out: 6 in Taku Inlet, which has silted up since, 6 that are 30 to 310 m out,
  and 1 with depths in the wrong unit. See `EXCLUDE` in `tools/build_soundings.py`.
- The rest agree within about 25 m, and most within 10 m. One, H10013 in Tenakee Inlet, had nothing to be
  compared with.
- The chart pictures match the coastline in NOAA's chart data, with no measurable offset (391 tiles).
- Soundings are stored to 2.5 m. NAD83 and WGS84 are treated as the same, which adds 1-2 m.

NOAA's Alaska Fisheries Science Center corrected old sheets by hand for its smooth sheet compilations
(Zimmermann and Prescott, NOAA Technical Memorandum NMFS-AFSC-287), but those stop at Cross Sound and
leave out the inside waters.

**Datum.** Raw BlueTopo depths here read up to 2.4 m too deep compared with charts, because they are
on NAVD88. NOAA's VDatum does not cover Alaska, so `tools/datum.py` estimates the offset from 30 NOAA
surveys published on MLLW, skipping places where the two disagree unevenly (steep or changed
bottom). For surveys left out of the fit, the error is 0.11 m (median), 0.56 m
(90th percentile) and 1.0 m at worst, off Cape Spencer. No such surveys exist near Juneau or in most
of Lynn Canal. There the offset is extended from neighboring surveys, and charted soundings suggest
depths may read about 0.2 m too deep.

**Accuracy** (`tools/check_pack.py`, and `tools/extra_sonar/check_ship.py` for the last row):

| Compared with | Bottom shown as | Points | Median difference | Middle 90% |
|---|---|---|---|---|
| NOAA surveys | measured | 5,988 | 0.0 m | -1.2 to +0.6 m |
| NOAA surveys | estimated | 12 | -0.1 m | -24.8 to +4.3 m |
| Charted soundings | measured | 2,870 | +0.7 m | -1.1 to +6.0 m |
| Charted soundings | estimated | 3,130 | +0.7 m | -2.8 to +10.0 m |
| BlueTopo sonar | ship sonar, where they overlap | 9,189 | +1.3 m | -1.5 to +5.2 m |

Positive means the app reads deeper. The survey rows are not independent, because the datum offset
was fitted to the same surveys; the leave-one-out errors above are the fairer test of the offset. The
charted soundings were not used in the fit. Charts print the shallowest depth nearby, so the app
reads deeper than them on slopes. NAD83 and WGS84 positions are treated as the same, a
horizontal error of 1-2 m.

## Rebuild the map

R 4.5.1 with sf 1.0-21, terra 1.8-70 and xml2. Python packages are in `tools/requirements.txt`.
`list_tiles.R` says where to download the tile scheme.

    Rscript tools/list_tiles.R SCHEME.gpkg build/tiles.txt
    python tools/fetch_bluetopo.py build/tiles.txt build/bluetopo
    Rscript tools/build_mask.R build K 10      # K = 0 to 9, in parallel
    python tools/extra_sonar/1_ship_sonar.py build    # about 40 minutes; downloads 22 GB, keeps little; rerun to resume
    python tools/extra_sonar/2_fetch_grids.py build
    python tools/extra_sonar/3_grid_ship.py build
    Rscript tools/extra_sonar/4_prepare.R build
    python tools/build_depth.py build
    python tools/fetch_chart.py build          # about 40 minutes; rerun to resume
    python tools/make_pack.py build build/ocean_bight_juneau.obpack
    python tools/make_site_map.py build/ocean_bight_juneau.obpack
    python tools/build_soundings.py build BLUETOPO_ONLY.obpack     # about a minute
    python tools/build_offshore.py build

`BLUETOPO_ONLY.obpack` is a map built with `SOURCES` in `tools/build_depth.py` empty. `make_site_map.py` writes `map/`,
which is what the website serves. Each new version adds about 490 MB to
the repository's history, and GitHub Pages sites are limited to 1 GB, so delete the old version's folder
when publishing a new one. Installed copies then offer *Update saved map*.

The area is set in `data/area.csv`. For a different area, also regenerate `data/datum_points.csv`
before `build_depth.py`, by running the four scripts in `tools/datum_points/` in order, and change the
search box at the top of the first one.

## Tests

    node test_nav.js
    node test_browser.js SCREENSHOT_DIR build/ocean_bight_juneau.obpack        # needs Chrome
    python tools/datum.py
    python tools/check_pack.py build/ocean_bight_juneau.obpack build
