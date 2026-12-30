export function filenameHeader(name: string) {
  return { "X-Filename": encodeURIComponent(name) };
}

export function decodeFilenameHeader(value: string): string | null {
  if (/[^\x20-\x7e]/.test(value)) return null;
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}
