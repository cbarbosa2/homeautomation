import { test } from "node:test";
import { equal } from "node:assert/strict";
import { Temporal } from "./temporal.ts";
import { isNight, timeUntilMorning } from "./app-time.ts";

test("isNight classifies PlainTime across exact day/night boundaries", () => {
  for (const [time, expected] of [
    ["00:00:00", true],
    ["07:59:59.999999999", true],
    ["08:00:00", false],
    ["12:00:00", false],
    ["21:59:59.999999999", false],
    ["22:00:00", true],
    ["23:59:59", true],
  ] as const) {
    equal(isNight(Temporal.PlainTime.from(time)), expected, time);
  }
});

test("isNight converts Instant to app timezone in winter and summer", () => {
  for (const [instant, expected] of [
    // Winter (WET, UTC+0)
    ["2026-01-15T07:59:59Z", true],
    ["2026-01-15T08:00:00Z", false],
    ["2026-01-15T21:59:59Z", false],
    ["2026-01-15T22:00:00Z", true],
    // Summer (WEST, UTC+1)
    ["2026-07-15T06:59:59Z", true],
    ["2026-07-15T07:00:00Z", false],
    ["2026-07-15T20:59:59Z", false],
    ["2026-07-15T21:00:00Z", true],
  ] as const) {
    equal(isNight(Temporal.Instant.from(instant)), expected, instant);
  }
});

test("timeUntilMorning rounds up elapsed hours including DST transitions", () => {
  for (const [instant, hours] of [
    ["2026-01-15T22:00:00Z", 10],
    ["2026-01-15T07:59:59Z", 1],
    ["2026-01-15T08:00:00Z", 24],
    // Spring forward (2026-03-29): 22:00 WET -> 08:00 WEST is 9 elapsed hours
    ["2026-03-28T22:00:00Z", 9],
    // Fall back (2026-10-25): 22:00 WEST (21:00Z) -> 08:00 WET (08:00Z) is 11 elapsed hours
    ["2026-10-24T21:00:00Z", 11],
  ] as const) {
    equal(
      timeUntilMorning(Temporal.Instant.from(instant)).toString(),
      Temporal.Duration.from({ hours }).toString(),
      instant,
    );
  }
});
