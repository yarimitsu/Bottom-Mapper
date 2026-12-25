# Zimmermann and Prescott's grid in Web Mercator, for build_offshore.py.
#   Rscript tools/offshore_grid.R GRID OUT.bin XMIN XMAX YMIN YMAX PIXELS_X PIXELS_Y
suppressMessages(library(terra))
a <- commandArgs(TRUE)
n <- as.numeric(a[3:8])
to <- rast(xmin = n[1], xmax = n[2], ymin = n[3], ymax = n[4], ncols = n[5], nrows = n[6], crs = "EPSG:3857")
r <- rast(a[1])
r <- crop(r, project(ext(to), crs(to), crs(r)))
# Land holds a filler value a hair below zero. It must go first, or it would pull the
# depths along the shore toward zero
r[abs(r) < 1e-6] <- NA
v <- values(project(r, to, method = "bilinear"), mat = FALSE)
v[!is.finite(v)] <- -9999
con <- file(a[2], "wb")
writeBin(as.numeric(v), con, size = 4, endian = "little")
close(con)
