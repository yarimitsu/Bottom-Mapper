# Look up BlueTopo at the same places as (a) NOAA surveys and (b) charted soundings,
# both on MLLW. The difference is the datum offset.
#   Rscript tools/datum_points/3_match_depths.R build surveys K N
#   Rscript tools/datum_points/3_match_depths.R build charts  K N
# Worker K of N, K from 0. The random sample is seeded per worker, so reproducing
# data/datum_points.csv exactly needs N = 6 for surveys and N = 4 for charts.
Sys.setenv(OGR_S57_OPTIONS = "SPLIT_MULTIPOINT=ON,ADD_SOUNDG_DEPTH=ON,UPDATES=APPLY,RETURN_PRIMITIVES=OFF")
suppressMessages({library(terra); library(sf); library(xml2)})
a <- commandArgs(TRUE); build <- a[1]; k <- as.integer(a[3]); n <- as.integer(a[4])
out_dir <- file.path(build, "datum")
dir.create(out_dir, showWarnings = FALSE)
tiles <- read.table(file.path(build, "tiles.txt"))[, 1:5]
names(tiles) <- c("tile", "west", "south", "east", "north")

tile_file <- function(j) file.path(build, "bluetopo", paste0(tiles$tile[j], ".tiff"))
in_tile <- function(xy, j) {
  which(xy[, 1] >= tiles$west[j] & xy[, 1] < tiles$east[j] & xy[, 2] >= tiles$south[j] & xy[, 2] < tiles$north[j])
}
points_in <- function(xy, r) project(vect(xy, crs = "EPSG:4326"), crs(r))

# Survey numbers whose pixels are direct measurements in this BlueTopo tile
measured_ids <- function(f) {
  x <- xml_find_first(read_xml(paste0(f, ".aux.xml")), ".//GDALRasterAttributeTable")
  nm <- xml_text(xml_find_all(x, "FieldDefn/Name"))
  rat <- as.data.frame(matrix(xml_text(xml_find_all(x, "Row/F")), ncol = length(nm), byrow = TRUE,
                              dimnames = list(NULL, nm)))
  as.numeric(rat$value[rat$bathy_coverage == "1" & !grepl("interpolated", rat$source_survey_id)])
}

match_survey <- function(f) {
  r <- rast(f)
  v <- values(r, mat = FALSE)
  # Above -3 m, boats rarely surveyed; exact zeros are the service's "no data"
  i <- which(is.finite(v) & v < -3 & v > -1500)
  if (length(i) < 50) return(NULL)
  i <- i[sample.int(length(i), min(1500, length(i)))]
  xy <- xyFromCell(r, i)
  bt <- rep(NA_real_, length(i))
  for (j in seq_len(nrow(tiles))) {
    w <- in_tile(xy, j)
    if (!length(w)) next
    b <- rast(tile_file(j))[[1]]
    bt[w] <- extract(b, points_in(xy[w, , drop = FALSE], b))[, 2]
  }
  data.frame(id = sub("_[0-9]+\\.tif$", "", basename(f)), lon = xy[, 1], lat = xy[, 2], mllw = v[i], bt = bt, d = bt - v[i])
}

match_chart <- function(f) {
  dir <- file.path(tempdir(), basename(f))
  unzip(f, exdir = dir)
  cell <- list.files(dir, "\\.000$", recursive = TRUE, full.names = TRUE)[1]
  if (!"SOUNDG" %in% st_layers(cell)$name) return(NULL)
  s <- st_zm(st_read(cell, "SOUNDG", quiet = TRUE))
  s <- s[!is.na(s$DEPTH) & s$DEPTH > 3, ]
  xy <- st_coordinates(s)[, 1:2, drop = FALSE]
  res <- NULL
  for (j in seq_len(nrow(tiles))) {
    w <- in_tile(xy, j)
    if (!length(w)) next
    b <- rast(tile_file(j))[[c(1, 3)]]
    levels(b[[2]]) <- NULL                        # plain survey numbers, not category labels
    e <- extract(b, points_in(xy[w, , drop = FALSE], b), raw = TRUE)
    res <- rbind(res, data.frame(id = substr(basename(f), 1, 8), lon = xy[w, 1], lat = xy[w, 2], dep = s$DEPTH[w],
                                 bt = e[, 2], measured = e[, 3] %in% measured_ids(tile_file(j)), d = e[, 2] + s$DEPTH[w]))
  }
  res
}

if (a[2] == "surveys") {
  files <- list.files(file.path(build, "datum", "surveys"), "\\.tif$", full.names = TRUE)
  match_one <- match_survey
} else {
  files <- list.files(file.path(build, "enc"), "^US5.*\\.zip$", full.names = TRUE)
  match_one <- match_chart
}
stopifnot(length(files) > 0)
set.seed(1)
out <- do.call(rbind, lapply(files[seq_along(files) %% n == k], match_one))
write.csv(out[is.finite(out$d), ], file.path(out_dir, sprintf("%s_%d.csv", a[2], k)), row.names = FALSE)
