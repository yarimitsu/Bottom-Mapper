# Warp BlueTopo depth and the measured mask to Web Mercator for one zoom-10 tile.
#   Rscript warp_chunk.R BUILD setup            build the two mosaics (once)
#   Rscript warp_chunk.R BUILD X Y OUTDIR       write OUTDIR/z.bin (float32), m.bin (uint8), and
#                                               NAME.bin (float32) for each BUILD/extra/NAME.vrt
suppressMessages(library(sf))
a <- commandArgs(TRUE); b <- a[1]
if (a[2] == "setup") {
  tl <- read.table(file.path(b, "tiles.txt"))
  tl <- tl[order(-(tl$V4 - tl$V2)), ]      # big coarse tiles first, so 4 m tiles land on top
  for (i in 1:2) {
    f <- if (i == 1) file.path(b, "bluetopo", paste0(tl$V1, ".tiff")) else file.path(b, "mask", paste0(tl$V1, ".tif"))
    stopifnot(all(file.exists(f)))
    # highest: a 16 m tile must not drag the whole mosaic down to 16 m
    o <- c("-resolution", "highest", "-a_srs", "EPSG:26908", if (i == 1) c("-b", "1") else c("-srcnodata", "0", "-vrtnodata", "0"))
    gdal_utils("buildvrt", f, file.path(b, c("depth.vrt", "mask.vrt")[i]), options = o, quiet = TRUE)
  }
} else {
  x <- as.integer(a[2]); y <- as.integer(a[3]); R <- 20037508.342789244
  px <- 2 * R / 2^10 / 8192; pad <- 16 * px; s <- 2 * R / 2^10
  te <- c(-R + x * s - pad, R - (y + 1) * s - pad, -R + (x + 1) * s + pad, R - y * s + pad)
  base <- c("-t_srs", "EPSG:3857", "-te", sprintf("%.6f", te), "-ts", "8224", "8224", "-of", "ENVI", "-overwrite", "-wm", "512")
  gdal_utils("warp", file.path(b, "depth.vrt"), file.path(a[4], "z.bin"), quiet = TRUE,
             options = c(base, "-r", "bilinear", "-ot", "Float32", "-dstnodata", "nan"))
  gdal_utils("warp", file.path(b, "mask.vrt"), file.path(a[4], "m.bin"), quiet = TRUE,
             options = c(base, "-r", "near", "-ot", "Byte", "-srcnodata", "0", "-dstnodata", "0"))
  for (f in list.files(file.path(b, "extra"), "\\.vrt$", full.names = TRUE)) {
    # Ship grids are 8 and 16 m: a spline hides the cell edges that bilinear leaves in the relief
    gdal_utils("warp", f, file.path(a[4], sub("vrt$", "bin", basename(f))), quiet = TRUE,
               options = c(base, "-r", if (grepl("ship", f)) "cubicspline" else "bilinear",
                           "-ot", "Float32", "-srcnodata", "-9999", "-dstnodata", "nan"))
  }
}
