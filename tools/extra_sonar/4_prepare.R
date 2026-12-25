# Put the extra sonar on one footing: elevation in meters on MLLW, one mosaic per source.
#   Rscript tools/extra_sonar/4_prepare.R build
# build_depth.py then uses build/extra/*.vrt. See SOURCES there for the order of preference.
suppressMessages({library(terra); library(sf)})
x <- file.path(commandArgs(TRUE)[1], "extra")
tif <- function(r, name) writeRaster(r, file.path(x, name), overwrite = TRUE, NAflag = -9999,
                                     gdal = c("COMPRESS=DEFLATE", "TILED=YES"))
vrt <- function(files, name) gdal_utils("buildvrt", files, file.path(x, name), quiet = TRUE,
                                        options = c("-a_srs", "EPSG:26908"))

# Variable resolution, 1 m and up: resampled to 4 m, the finest the app shows
gdal_utils("translate", file.path(x, "H14230.bag"), file.path(x, "graves_harbor_4m.tif"), quiet = TRUE,
           options = c("-oo", "MODE=RESAMPLED_GRID", "-oo", "RESX=4", "-oo", "RESY=4",
                       "-oo", "VALUE_POPULATION=MEAN", "-b", "1", "-co", "COMPRESS=DEFLATE"))
# Rewritten so that empty cells are -9999, as in the other sources; the survey uses 1000000
tif(rast(file.path(x, "graves_harbor_4m.tif")), "graves_harbor.tif")
vrt(file.path(x, "graves_harbor.tif"), "graves_harbor.vrt")

# Its metadata names no vertical datum. It agrees with NOAA's MLLW surveys to 0.3 m, so
# it is on MLLW (on NAVD88 it would be 2.1 m off)
tif(rast(file.path(x, "bathygrd/bathyg")), "glacier_bay.tif")
vrt(file.path(x, "glacier_bay.tif"), "glacier_bay.vrt")

for (s in c("ship_fine", "ship_coarse")) {
  vrt(list.files(file.path(x, s), "\\.bin$", full.names = TRUE), paste0(s, ".vrt"))
}
