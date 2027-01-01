import { test } from "node:test";
import { strictEqual as assertEquals } from "node:assert/strict";
import { BATTERY_CAPACITY_KWH, kwhToSoc } from "./index.ts";

test("kwhToSoc converts kWh to battery SOC percentage", () => {
  assertEquals(kwhToSoc(0), 0);
  assertEquals(kwhToSoc(BATTERY_CAPACITY_KWH), 100);
  assertEquals(kwhToSoc(10), 25);
  assertEquals(kwhToSoc(-2), -5);
  assertEquals(kwhToSoc(5), 12.5);
});
