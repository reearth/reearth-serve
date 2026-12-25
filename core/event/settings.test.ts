import { expect, test } from "vitest";
import { MIN_LIVE_DAYS_ON_D1, parseEventRetention } from "./settings";

const DAY = 24 * 60 * 60_000;

test("the defaults are 30 days and 5 years, and longer or shorter whole numbers of days are taken", () => {
  expect(parseEventRetention({}, MIN_LIVE_DAYS_ON_D1)).toEqual({ liveMs: 30 * DAY, archiveMs: 1825 * DAY });
  expect(parseEventRetention({ EVENT_LIVE_DAYS: "90", EVENT_ARCHIVE_DAYS: "365" })).toEqual({ liveMs: 90 * DAY, archiveMs: 365 * DAY });
});

test.each(["", " ", "0", "-1", "-30", "1", "6", "30.5", "1e3", "0x40", "030", "30 ", "30d", "NaN", "Infinity", "36501", "99999999999999999999"])(
  "a live window of %j is refused", (value) => {
    expect(() => parseEventRetention({ EVENT_LIVE_DAYS: value })).toThrow(/EVENT_LIVE_DAYS/);
  },
);

test.each(["", "0", "-5", "5", "29", "1825.0", "5 years"])("an archive period of %j is refused", (value) => {
  expect(() => parseEventRetention({ EVENT_ARCHIVE_DAYS: value })).toThrow(/EVENT_ARCHIVE_DAYS/);
});

test("on D1 the live window is at least as long as a restore reaches back", () => {
  expect(() => parseEventRetention({ EVENT_LIVE_DAYS: "29" }, MIN_LIVE_DAYS_ON_D1)).toThrow(/from 30/);
  expect(parseEventRetention({ EVENT_LIVE_DAYS: "7" }).liveMs).toBe(7 * DAY);
});
