// 100×100 solid-red JPEG, generated offline via `sips -s format jpeg`. Kept
// inline so the test has no runtime image-encoding dependency.
//
// JPEG (not PNG) is used because jSquash's PNG codec does not reliably
// load in wrangler dev's Vite environment; the same code paths work in
// production. The end-to-end pipeline (queue → generator → R2 → delivery)
// is exercised regardless of which format the source uses.
export function tinyImage(): { bytes: Uint8Array; filename: string; contentType: string } {
  const b64 =
    "/9j/4AAQSkZJRgABAQAASABIAAD/4QBMRXhpZgAATU0AKgAAAAgAAYdpAAQAAAABAAAAGgAAAAAAA6AB" +
    "AAMAAAABAAEAAKACAAQAAAABAAAAZKADAAQAAAABAAAAZAAAAAD/wAARCABkAGQDASIAAhEBAxEB/8QA" +
    "HwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIh" +
    "MUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVW" +
    "V1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXG" +
    "x8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQF" +
    "BgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAV" +
    "YnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOE" +
    "hYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq" +
    "8vP09fb3+Pn6/9sAQwACAgICAgIDAgIDBQMDAwUGBQUFBQYIBgYGBgYICggICAgICAoKCgoKCgoKDAwM" +
    "DAwMDg4ODg4PDw8PDw8PDw8P/9sAQwECAgIEBAQHBAQHEAsJCxAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQ" +
    "EBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQ/90ABAAH/9oADAMBAAIRAxEAPwD4vooor+Uz/fwKKKKACiii" +
    "gAooooAKKKKACiiigAooooA//9D4vooor+Uz/fwKKKKACiiigAooooAKKKKACiiigAooooA//9H4vooo" +
    "r+Uz/fwKKKKACiiigAooooAKKKKACiiigAooooA//9L4vooor+Uz/fwKKKKACiiigAooooAKKKKACiii" +
    "gAooooA//9P4vooor+Uz/fwKKKKACiiigAooooAKKKKACiiigAooooA//9T4vooor+Uz/fwKKKKACiii" +
    "gAooooAKKKKACiiigAooooA//9X4vooor+Uz/fwKKKKACiiigAooooAKKKKACiiigAooooA//9k=";
  return {
    bytes: Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)),
    filename: "tiny.jpg",
    contentType: "image/jpeg",
  };
}
