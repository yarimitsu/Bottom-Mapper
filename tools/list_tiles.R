# List the BlueTopo tiles touching the mapped area.
#   Rscript tools/list_tiles.R SCHEME.gpkg build/tiles.txt
# SCHEME.gpkg is the newest file under BlueTopo/_BlueTopo_Tile_Scheme/ in NOAA's public
# bucket: https://noaa-ocs-nationalbathymetry-pds.s3.amazonaws.com/
suppressMessages(library(sf)); sf_use_s2(FALSE)
a <- commandArgs(TRUE)
area <- read.csv(file.path(dirname(a[2]), "../data/area.csv"))
g <- st_transform(st_read(a[1], quiet = TRUE), 4326)
bb <- t(sapply(st_geometry(g), function(x) as.numeric(st_bbox(x))))
# Tiles with no link are planned but not delivered yet
i <- !is.na(g$GeoTIFF_Link) & bb[, 3] > area$west & bb[, 1] < area$east &
  bb[, 4] > area$south & bb[, 2] < area$north
stopifnot(any(i))
write.table(data.frame(g$tile, round(bb, 5), g$GeoTIFF_Link, g$RAT_Link, g$GeoTIFF_SHA256_Checksum)[i, ], a[2],
            row.names = FALSE, col.names = FALSE, quote = FALSE)
cat(sum(i), "tiles\n")
