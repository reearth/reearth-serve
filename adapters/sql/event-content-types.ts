/**
 * Media types an event may name. A caller types the header, so any other value
 * could be text of theirs, and an event cannot be edited later.
 */
export const EVENT_CONTENT_TYPES: ReadonlySet<string> = new Set([
  ...["geo+json", "geopackage+sqlite3", "gml+xml", "gzip", "java-archive", "javascript", "json", "ld+json", "manifest+json", "msword", "octet-stream",
    "ogg", "pdf", "postscript", "rtf", "sql", "topo+json", "toml", "vnd.apache.arrow.file", "vnd.apache.parquet", "vnd.google-earth.kml+xml",
    "vnd.google-earth.kmz", "vnd.las", "vnd.laszip", "vnd.mapbox-vector-tile", "vnd.ms-excel", "vnd.ms-fontobject", "vnd.ms-powerpoint",
    "vnd.oasis.opendocument.presentation", "vnd.oasis.opendocument.spreadsheet", "vnd.oasis.opendocument.text", "vnd.ogc.wms+xml",
    "vnd.openxmlformats-officedocument.presentationml.presentation", "vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "vnd.openxmlformats-officedocument.wordprocessingml.document", "vnd.pmtiles", "vnd.quantized-mesh", "vnd.rar", "vnd.sqlite3", "wasm",
    "x-7z-compressed", "x-bzip2", "x-gtar", "x-gzip", "x-hdf5", "x-ndjson", "x-netcdf", "x-protobuf", "x-rar-compressed", "x-sh", "x-shapefile",
    "x-sqlite3", "x-tar", "x-xz", "x-yaml", "x-zip-compressed", "xhtml+xml", "xml", "yaml", "zip", "zstd"].map((name) => `application/${name}`),
  ...["aac", "flac", "midi", "mp4", "mpeg", "ogg", "opus", "wav", "webm", "x-wav"].map((name) => `audio/${name}`),
  ...["collection", "otf", "ttf", "woff", "woff2"].map((name) => `font/${name}`),
  ...["apng", "avif", "bmp", "gif", "heic", "heif", "jp2", "jpeg", "jxl", "ktx2", "png", "svg+xml", "tiff", "vnd.adobe.photoshop", "vnd.dxf",
    "webp", "x-icon", "vnd.microsoft.icon"].map((name) => `image/${name}`),
  ...["3mf", "gltf+json", "gltf-binary", "mtl", "obj", "step", "stl", "vnd.usdz+zip", "vrml"].map((name) => `model/${name}`),
  ...["calendar", "css", "csv", "html", "javascript", "markdown", "plain", "tab-separated-values", "typescript", "vcard", "vtt", "xml", "yaml"].map((name) => `text/${name}`),
  ...["3gpp", "mp2t", "mp4", "mpeg", "ogg", "quicktime", "webm", "x-matroska", "x-msvideo"].map((name) => `video/${name}`),
]);
