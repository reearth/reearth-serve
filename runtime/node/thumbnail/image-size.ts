/** Every decoder ends here, so a header that lied about the size does not matter. */
export function requireAllowedSize(width: number, height: number, maxPixels: number): void {
  if (!(width > 0 && height > 0 && width * height <= maxPixels)) throw new Error(`the image has more pixels than its header says or than allowed: ${width} x ${height}`);
}
