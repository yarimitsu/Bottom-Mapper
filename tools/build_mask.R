# Per-tile mask of where BlueTopo depths were actually measured.
#   Rscript tools/build_mask.R build K N    (worker K of N, K from 0)
#
# BlueTopo fills the space between survey lines by interpolation and presents it
# on the same 4 m grid as real multibeam. Its third band says which survey each
# pixel came from; the attribute table (.aux.xml) describes each survey. Output:
#   0  no data
#   1  fill: ".interpolated", i.e. guessed between soundings, or generalised
#   2  measured, coarse: ".upsampled" multibeam, really 8-30 m sonar cells drawn on
#      the 4 m grid. bathy_coverage is 0 for these too, so it cannot be used alone.
#   3  measured at or near 4 m: bathy_coverage = 1
suppressMessages({library(terra); library(xml2)})
a <- commandArgs(TRUE); build <- a[1]; k <- as.integer(a[2]); n <- as.integer(a[3])
dir.create(file.path(build, "mask"), showWarnings = FALSE)
fs <- sort(list.files(file.path(build, "bluetopo"), "\\.tiff$", full.names = TRUE))
fs <- fs[(seq_along(fs) - 1) %% n == k]

read_rat <- function(f) {
  x <- xml_find_first(read_xml(f), ".//GDALRasterAttributeTable")
  if (inherits(x, "xml_missing")) stop("no attribute table: ", f)
  nm <- xml_text(xml_find_all(x, "FieldDefn/Name"))
  m <- matrix(xml_text(xml_find_all(x, "Row/F")), ncol = length(nm), byrow = TRUE, dimnames = list(NULL, nm))
  as.data.frame(m)
}
stats <- NULL
for (f in fs) {
  id <- sub("\\.tiff$", "", basename(f))
  rat <- read_rat(paste0(f, ".aux.xml"))
  s <- rat$source_survey_id
  rat$class <- ifelse(rat$bathy_coverage == "1" & !grepl("interpolated", s), 3L,
               ifelse(grepl("\\.upsampled$", s), 2L, 1L))
  r <- rast(f); stopifnot(nlyr(r) == 3)
  con <- r[[3]]; levels(con) <- NULL
  v <- values(con, mat = FALSE); z <- values(r[[1]], mat = FALSE)
  m <- rat$class[match(v, as.numeric(rat$value))]
  if (anyNA(m[is.finite(z)])) stop("pixel with a survey number missing from the table: ", f)
  m[!is.finite(z)] <- 0L
  o <- rast(r[[1]]); values(o) <- m
  writeRaster(o, file.path(build, "mask", paste0(id, ".tif")), datatype = "INT1U", overwrite = TRUE, NAflag = NA,
              gdal = "COMPRESS=DEFLATE")
  stats <- rbind(stats, data.frame(tile = id, survey = s, class = rat$class,
                                   px = as.numeric(rat$count), end = rat$survey_date_end, res = res(r)[1]))
}
write.csv(stats, file.path(build, sprintf("mask_stats_%d.csv", k)), row.names = FALSE)
