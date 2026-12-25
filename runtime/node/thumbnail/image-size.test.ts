import { expect, test } from "vitest";
import { requireAllowedSize } from "./image-size";

test("an image may have up to the largest number of pixels", () => {
  expect(() => requireAllowedSize(10, 10, 100)).not.toThrow();
});

test.each([[11, 10], [-1, -1], [0, 5], [-10, 10], [NaN, 10]])("%s x %s is refused", (width, height) => {
  expect(() => requireAllowedSize(width, height, 100)).toThrow("pixels");
});
