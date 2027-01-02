import { test } from "node:test";
import {
  deepStrictEqual as assertEquals,
  rejects as assertRejects,
} from "node:assert/strict";
import { SetSocLimitTask, calculateEveningSOC } from "./set-soc-limit-task.ts";
import { Temporal } from "../temporal.ts";
import { timeUntilMorning } from "../lisbon-clock.ts";
import { SolarForecasts } from "../solar-forecasts/solar-forecasts.ts";

test("hours to Lisbon morning round up actual elapsed time across DST", () => {
  for (const [time, hours] of [
    ["2026-03-28T22:01:00Z", 9],
    ["2026-10-24T21:01:00Z", 11],
    ["2026-07-01T22:30:00Z", 9],
    ["2026-01-01T23:30:00Z", 9],
    ["2026-01-02T07:59:00Z", 1],
  ] as const) {
    assertEquals(
      timeUntilMorning(Temporal.Instant.from(time)).toString(),
      Temporal.Duration.from({ hours }).toString(),
    );
  }
});

test("SOC examples enforce seasonal floors, efficiency, consumption and ceiling", () => {
  for (const [time, soc, kwh, expected] of [
    ["2026-10-14T21:01:00Z", 0, 100, 10],
    ["2026-10-15T21:01:00Z", 0, 100, 30],
    ["2026-02-28T22:01:00Z", 0, 100, 30],
    ["2026-03-01T22:01:00Z", 0, 100, 10],
    ["2026-01-01T22:01:00Z", 0, 0, 80],
    ["2026-07-01T21:01:00Z", 100, 0, 80],
    ["2026-07-01T21:01:00Z", 100, 20, 47.5],
    ["2026-07-01T06:59:00Z", 100, 0, 90],
  ] as const) {
    assertEquals(
      calculateEveningSOC(soc, kwh, Temporal.Instant.from(time)),
      expected,
    );
  }
});

test("real forecast evidence rejects wrong dates, future/stale data and accepts fresh zero on retry", async () => {
  let now = Temporal.Instant.from("2026-07-31T15:00:00Z");
  let target = "2026-07-31";
  let solarFails = false;
  const forecasts = new SolarForecasts({
    forecastSolarApiKey: "",
    victronApiKey: "",
    victronInstallationId: "1",
    clock: () => now,
    fetch: async (input) => {
      if (String(input).includes("api.forecast.solar")) {
        if (solarFails) throw new Error("offline");
        return Response.json({ result: { [target]: 0 } });
      }
      return Response.json({
        records: { solar_yield_forecast: [[now.epochMilliseconds, 5000]] },
      });
    },
    metrics: { setGauge: () => {} },
    logError: () => {},
  });
  await forecasts.refresh();
  const values: unknown[] = [];
  const task = new SetSocLimitTask(
    {
      publishJson: async (_, data) => {
        const { value } = data;
        values.push(value);
      },
    },
    () => now,
    () => 0,
    (date, at) => forecasts.forMinimumSoc(date, at),
  );
  now = Temporal.Instant.from("2026-07-31T21:00:00Z");
  assertEquals(await task.executeInEvening(), false);
  target = "2026-08-01";
  await forecasts.refresh();
  now = now.subtract({ nanoseconds: 1 });
  assertEquals(await task.executeInEvening(), false);
  now = now.add({ hours: 6, nanoseconds: 1 });
  assertEquals(
    await task.executeInEvening(Temporal.PlainDate.from(target)),
    true,
  );
  now = now.add({ nanoseconds: 1 });
  assertEquals(
    await task.executeInEvening(Temporal.PlainDate.from(target)),
    false,
  );
  values.length = 0;

  now = Temporal.Instant.from("2026-08-01T21:00:00Z");
  const retryTask = new SetSocLimitTask(
    {
      publishJson: async (_, data) => {
        const { value } = data;
        values.push(value);
      },
    },
    () => now,
    () => 0,
    (date, at) => forecasts.forMinimumSoc(date, at),
  );
  now = now.add({ minutes: 1 });
  await retryTask.tick();
  assertEquals(values, [10]);
  target = "2026-08-02";
  await forecasts.refresh();
  solarFails = true;
  await forecasts.refresh();
  now = now.add({ minutes: 5 });
  await retryTask.tick();
  assertEquals(values, [10, 60]);
});

test("missing forecast retries every five minutes with current SOC and fixed forecast date", async () => {
  let now = Temporal.Instant.from("2026-01-01T22:00:00Z");
  let soc: number | undefined;
  let forecast: number | undefined;
  const dates: string[] = [];
  const values: unknown[] = [];
  const task = new SetSocLimitTask(
    {
      publishJson: async (_, data) => {
        const { value } = data;
        values.push(value);
      },
    },
    () => now,
    () => soc,
    (date) => {
      dates.push(date.toString());
      return forecast;
    },
  );
  now = now.add({ minutes: 1 });
  await task.tick();
  assertEquals(values, [30]);
  soc = 90;
  forecast = 5000;
  now = now.add({ minutes: 4 });
  await task.tick();
  assertEquals(values, [30]);
  now = now.add({ minutes: 1 });
  await task.tick();
  assertEquals(values, [30, 70]);
  now = now.add({ minutes: 5 });
  await task.tick();
  assertEquals(values, [30, 70]);
  assertEquals(dates, ["2026-01-02", "2026-01-02"]);
});

test("retries continue through Lisbon 00:01, stop at 00:02, and reset at Lisbon 08:00", async () => {
  let now = Temporal.Instant.from("2026-07-01T21:00:00Z");
  let forecast: number | undefined;
  const values: unknown[] = [];
  const task = new SetSocLimitTask(
    {
      publishJson: async (_, data) => {
        const { value } = data;
        values.push(value);
      },
    },
    () => now,
    () => 50,
    () => forecast,
  );
  now = now.add({ minutes: 1 });
  await task.tick();
  assertEquals(values, [10]);
  // 00:00 Lisbon: still pending, no retry yet (retryAt is 22:06 -> let's jump to 00:01)
  now = Temporal.Instant.from("2026-07-01T23:01:00Z");
  await task.tick();
  // Still missing forecast at 00:01 -> fallback not republished.
  assertEquals(values, [10]);
  // 00:02 Lisbon: retries expired even after forecast arrives.
  now = Temporal.Instant.from("2026-07-01T23:02:00Z");
  forecast = 0;
  await task.tick();
  assertEquals(values, [10]);
  // 08:00 Lisbon: morning reset to 5%.
  now = Temporal.Instant.from("2026-07-02T07:00:00Z");
  await task.tick();
  assertEquals(values, [10, 5]);
});

test("restart does not catch up evening or morning actions or resume retries", async () => {
  for (const start of [
    "2026-01-01T22:01:30Z",
    "2026-01-01T22:06:00Z",
    "2026-01-02T08:00:30Z",
  ]) {
    let now = Temporal.Instant.from(start);
    const values: unknown[] = [];
    const task = new SetSocLimitTask(
      {
        publishJson: async (_, data) => {
          const { value } = data;
          values.push(value);
        },
      },
      () => now,
      () => 50,
      () => 0,
    );
    await task.tick();
    now = now.add({ minutes: 5 });
    await task.tick();
    assertEquals(values, []);
  }
});

test("winter schedule awaits publication failure and retries the evening job", async () => {
  let now = Temporal.Instant.from("2026-01-01T22:00:00Z");
  let fail = true;
  const values: unknown[] = [];
  const task = new SetSocLimitTask(
    {
      publishJson: async (_, data) => {
        if (fail) throw new Error("publish failed");
        const { value } = data;
        values.push(value);
      },
    },
    () => now,
    () => 0,
    () => 0,
  );
  now = now.add({ minutes: 1 });
  await assertRejects(() => task.tick(), /publish failed/);
  fail = false;
  now = now.add({ minutes: 5 });
  await task.tick();
  assertEquals(values, [80]);
  now = Temporal.Instant.from("2026-01-02T08:00:00Z");
  await task.tick();
  assertEquals(values, [80, 5]);
});

test("SOC schedule ignores repeated minutes and a backward clock", async () => {
  let now = Temporal.Instant.from("2026-01-02T07:59:59Z");
  const values: unknown[] = [];
  const task = new SetSocLimitTask(
    {
      publishJson: async (_, data) => {
        const { value } = data;
        values.push(value);
      },
    },
    () => now,
    () => undefined,
  );
  now = now.add({ seconds: 1 });
  await task.tick();
  now = now.add({ seconds: 30 });
  await task.tick();
  now = now.subtract({ minutes: 1 });
  await task.tick();
  now = now.add({ minutes: 1 });
  await task.tick();
  assertEquals(values, [5]);
});

test("evening lookup derives its default date and evidence instant from one clock reading", async () => {
  let calls = 0;
  const now = Temporal.Instant.from("2026-07-31T22:59:59.999999999Z");
  let observed: unknown;
  const task = new SetSocLimitTask(
    { publishJson: async () => {} },
    () => {
      calls++;
      return now;
    },
    () => 0,
    (date, at) => {
      observed = [date.toString(), at.toString()];
      return 0;
    },
  );
  calls = 0;
  await task.executeInEvening();
  assertEquals(calls, 1);
  assertEquals(observed, ["2026-08-01", now.toString()]);
});

test("missing or invalid battery SOC falls back to 10% without failing", async () => {
  const now = Temporal.Instant.from("2026-01-01T22:01:00Z");
  const expected = calculateEveningSOC(10, 5, now);
  for (const invalidSoc of [undefined, Number.NaN, -1, 101]) {
    let clockNow = Temporal.Instant.from("2026-01-01T22:00:00Z");
    const values: unknown[] = [];
    let forecastCalls = 0;
    const task = new SetSocLimitTask(
      {
        publishJson: async (_, data) => {
          const { value } = data;
          values.push(value);
        },
      },
      () => clockNow,
      () => invalidSoc,
      () => {
        forecastCalls++;
        return 5000;
      },
    );
    clockNow = now;
    await task.tick();
    assertEquals(values, [expected]);
    // Succeeded on first try, so no retry at +5 minutes.
    clockNow = clockNow.add({ minutes: 5 });
    await task.tick();
    assertEquals(values, [expected]);
    assertEquals(forecastCalls, 1);
  }
});

test("seasonal floor fallback is published only on the first failure, not on retries", async () => {
  let now = Temporal.Instant.from("2026-12-17T22:00:00Z");
  let forecast: number | undefined;
  const values: unknown[] = [];
  const task = new SetSocLimitTask(
    {
      publishJson: async (_, data) => {
        const { value } = data;
        values.push(value);
      },
    },
    () => now,
    () => 41,
    () => forecast,
  );
  now = now.add({ minutes: 1 });
  await task.tick();
  assertEquals(values, [30]);
  now = now.add({ minutes: 5 });
  await task.tick();
  assertEquals(values, [30]);
  now = now.add({ minutes: 5 });
  await task.tick();
  assertEquals(values, [30]);
  forecast = 5301;
  now = now.add({ minutes: 5 });
  await task.tick();
  const expected = calculateEveningSOC(41, 5.301, now);
  assertEquals(values, [30, expected]);
  now = now.add({ minutes: 5 });
  await task.tick();
  assertEquals(values, [30, expected]);
});

test("retries through Lisbon 00:01 catch post-midnight forecast recovery despite cron jitter", async () => {
  let now = Temporal.Instant.from("2026-12-17T22:00:00Z");
  let forecast: number | undefined;
  const dates: string[] = [];
  const values: unknown[] = [];
  const task = new SetSocLimitTask(
    {
      publishJson: async (_, data) => {
        const { value } = data;
        values.push(value);
      },
    },
    () => now,
    () => 41,
    (date) => {
      dates.push(date.toString());
      return forecast;
    },
  );
  // 22:01 -> publishes seasonal floor once.
  now = Temporal.Instant.from("2026-12-17T22:01:00.250Z");
  await task.tick();
  assertEquals(values, [30]);
  // 23:56 with late sub-second jitter -> still fails, does not republish fallback.
  now = Temporal.Instant.from("2026-12-17T23:56:00.250Z");
  await task.tick();
  assertEquals(values, [30]);
  // 00:00 -> pending retained (not expired at midnight).
  now = Temporal.Instant.from("2026-12-18T00:00:00.010Z");
  await task.tick();
  assertEquals(values, [30]);
  // Forecast recovers at 00:00:19; 00:01 fires earlier within the second than 23:56.
  forecast = 5301;
  now = Temporal.Instant.from("2026-12-18T00:01:00.010Z");
  await task.tick();
  const expected = calculateEveningSOC(41, 5.301, now);
  assertEquals(values, [30, expected]);
  assertEquals(dates, ["2026-12-18", "2026-12-18", "2026-12-18"]);
});

test("Victron forecast fallback satisfies evening target and stops retries", async () => {
  let now = Temporal.Instant.from("2026-12-17T22:00:00Z");
  let victronAvailable = false;
  const forecasts = new SolarForecasts({
    forecastSolarApiKey: "",
    victronApiKey: "",
    victronInstallationId: "1",
    clock: () => now,
    fetch: async (input) => {
      if (String(input).includes("api.forecast.solar")) {
        throw new Error("HTTP error! status: 502");
      }
      if (!victronAvailable) throw new Error("offline");
      return Response.json({
        records: {
          solar_yield_forecast: [
            [
              Temporal.Instant.from("2026-12-18T00:00:00Z").epochMilliseconds,
              5000,
            ],
          ],
        },
      });
    },
    metrics: { setGauge: () => {} },
    logError: () => {},
  });
  const values: unknown[] = [];
  const task = new SetSocLimitTask(
    {
      publishJson: async (_, data) => {
        const { value } = data;
        values.push(value);
      },
    },
    () => now,
    () => 40,
    (date, at) => forecasts.forMinimumSoc(date, at),
  );
  now = Temporal.Instant.from("2026-12-17T22:01:00Z");
  await task.tick();
  assertEquals(values, [30]);
  now = Temporal.Instant.from("2026-12-17T23:02:00Z");
  victronAvailable = true;
  await forecasts.refresh();
  now = Temporal.Instant.from("2026-12-17T23:06:00Z");
  await task.tick();
  const expected = calculateEveningSOC(40, 5, now);
  assertEquals(values, [30, expected]);
  // Stops retrying after Victron succeeds.
  now = Temporal.Instant.from("2026-12-17T23:11:00Z");
  await task.tick();
  assertEquals(values, [30, expected]);
});

test("seasonal floor fallback honors date boundaries and reads clock once", async () => {
  for (const [time, expected] of [
    ["2026-10-14T21:01:00Z", 10],
    ["2026-10-15T21:01:00Z", 30],
    ["2026-02-28T22:01:00Z", 30],
    ["2026-03-01T22:01:00Z", 10],
  ] as const) {
    let calls = 0;
    const now = Temporal.Instant.from(time);
    const values: unknown[] = [];
    const task = new SetSocLimitTask(
      {
        publishJson: async (_, data) => {
          const { value } = data;
          values.push(value);
        },
      },
      () => {
        calls++;
        return now;
      },
      () => 50,
      () => undefined,
    );
    calls = 0;
    assertEquals(
      await task.executeInEvening(undefined, { fallback: true }),
      false,
    );
    assertEquals(calls, 1);
    assertEquals(values, [expected]);
  }
});

test("failed MQTT publish on first fallback retries fallback once MQTT recovers", async () => {
  let now = Temporal.Instant.from("2026-01-01T22:00:00Z");
  let mqttFails = true;
  let forecast: number | undefined;
  const values: unknown[] = [];
  const task = new SetSocLimitTask(
    {
      publishJson: async (_, data) => {
        if (mqttFails) throw new Error("publish failed");
        const { value } = data;
        values.push(value);
      },
    },
    () => now,
    () => 50,
    () => forecast,
  );
  now = now.add({ minutes: 1 });
  await assertRejects(() => task.tick(), /publish failed/);
  assertEquals(values, []);
  mqttFails = false;
  now = now.add({ minutes: 5 });
  await task.tick();
  assertEquals(values, [30]);
  // Already published fallback -> next failed retry does not republish it.
  now = now.add({ minutes: 5 });
  await task.tick();
  assertEquals(values, [30]);
  forecast = 0;
  now = now.add({ minutes: 5 });
  await task.tick();
  assertEquals(values, [30, calculateEveningSOC(50, 0, now)]);
});

test("armed 100% target publishes 100 at 22:01 and drops to normal evening target once 100% SOC is reached", async () => {
  let now = Temporal.Instant.from("2026-07-01T14:00:00Z"); // 15:00 Lisbon
  let soc = 55;
  const dates: string[] = [];
  const values: unknown[] = [];
  const task = new SetSocLimitTask(
    {
      publishJson: async (_, data) => {
        const { value } = data;
        values.push(value);
      },
    },
    () => now,
    () => soc,
    (date) => {
      dates.push(date.toString());
      return 20_000;
    },
  );

  assertEquals(await task.setTargetFullCharge(true), {
    enabled: true,
    active: false,
  });
  assertEquals(values, []);

  // 22:00 Lisbon (21:00Z): still armed, not yet active.
  now = Temporal.Instant.from("2026-07-01T21:00:00Z");
  await task.tick();
  assertEquals(values, []);

  // 22:01 Lisbon (21:01Z): publishes 100 and becomes active.
  now = Temporal.Instant.from("2026-07-01T21:01:00Z");
  await task.tick();
  assertEquals(values, [100]);
  assertEquals(task.getFullChargeTargetStatus(), {
    enabled: true,
    active: true,
  });

  // 02:30 Lisbon (01:30Z): still charging at 99%.
  soc = 99;
  now = Temporal.Instant.from("2026-07-02T01:30:00Z");
  await task.tick();
  assertEquals(values, [100]);

  // 02:31 Lisbon (01:31Z): reaches 100% -> resets flag and drops to normal target for 2026-07-02.
  soc = 100;
  now = Temporal.Instant.from("2026-07-02T01:31:00Z");
  await task.tick();
  const expectedNormal = calculateEveningSOC(100, 20, now);
  assertEquals(values, [100, expectedNormal]);
  assertEquals(dates, ["2026-07-02"]);
  assertEquals(task.getFullChargeTargetStatus(), {
    enabled: false,
    active: false,
  });

  // Next evening at 22:01 runs normal target since flag was reset.
  soc = 40;
  now = Temporal.Instant.from("2026-07-02T21:01:00Z");
  await task.tick();
  assertEquals(values, [100, expectedNormal, calculateEveningSOC(40, 20, now)]);
});

test("enabling 100% target during overnight window applies immediately and cancels pending retries", async () => {
  let now = Temporal.Instant.from("2026-01-01T22:00:00Z");
  let soc = 45;
  let forecast: number | undefined;
  const values: unknown[] = [];
  const task = new SetSocLimitTask(
    {
      publishJson: async (_, data) => {
        const { value } = data;
        values.push(value);
      },
    },
    () => now,
    () => soc,
    () => forecast,
  );

  // 22:01 without flag: publishes seasonal floor (30) and schedules retries.
  now = Temporal.Instant.from("2026-01-01T22:01:00Z");
  await task.tick();
  assertEquals(values, [30]);

  // 22:03: user enables 100% target -> immediately publishes 100 and cancels retry.
  now = Temporal.Instant.from("2026-01-01T22:03:00Z");
  assertEquals(await task.setTargetFullCharge(true), {
    enabled: true,
    active: true,
  });
  assertEquals(values, [30, 100]);

  // 22:06: forecast arrives, but normal retry was cancelled so 100 stays in effect.
  forecast = 5000;
  now = Temporal.Instant.from("2026-01-01T22:06:00Z");
  await task.tick();
  assertEquals(values, [30, 100]);

  // 23:00: reaches 100% -> drops to normal evening target.
  soc = 100;
  now = Temporal.Instant.from("2026-01-01T23:00:00Z");
  await task.tick();
  assertEquals(values, [30, 100, calculateEveningSOC(100, 5, now)]);
  assertEquals(task.getFullChargeTargetStatus(), {
    enabled: false,
    active: false,
  });
});

test("enabling 100% target overnight when already at 100% resets immediately to normal target", async () => {
  const now = Temporal.Instant.from("2026-01-02T01:00:00Z");
  const values: unknown[] = [];
  const task = new SetSocLimitTask(
    {
      publishJson: async (_, data) => {
        const { value } = data;
        values.push(value);
      },
    },
    () => now,
    () => 100,
    () => 10_000,
  );

  assertEquals(await task.setTargetFullCharge(true), {
    enabled: false,
    active: false,
  });
  assertEquals(values, [calculateEveningSOC(100, 10, now)]);
});

test("cancelling 100% target mid-night drops to normal target; cancelling during day publishes nothing", async () => {
  let now = Temporal.Instant.from("2026-01-01T15:00:00Z");
  const values: unknown[] = [];
  const task = new SetSocLimitTask(
    {
      publishJson: async (_, data) => {
        const { value } = data;
        values.push(value);
      },
    },
    () => now,
    () => 60,
    () => 5000,
  );

  await task.setTargetFullCharge(true);
  assertEquals(await task.setTargetFullCharge(false), {
    enabled: false,
    active: false,
  });
  assertEquals(values, []);

  // Re-arm and activate overnight.
  now = Temporal.Instant.from("2026-01-01T23:00:00Z");
  await task.setTargetFullCharge(true);
  assertEquals(values, [100]);

  // Cancel mid-night -> immediately drops to normal evening target.
  now = Temporal.Instant.from("2026-01-01T23:15:00Z");
  assertEquals(await task.setTargetFullCharge(false), {
    enabled: false,
    active: false,
  });
  assertEquals(values, [100, calculateEveningSOC(60, 5, now)]);
});

test("unachieved 100% target stays armed across 08:00 morning reset and retries next evening", async () => {
  let now = Temporal.Instant.from("2026-01-01T22:00:00Z");
  let soc = 40;
  const values: unknown[] = [];
  const task = new SetSocLimitTask(
    {
      publishJson: async (_, data) => {
        const { value } = data;
        values.push(value);
      },
    },
    () => now,
    () => soc,
    () => 10_000,
  );

  await task.setTargetFullCharge(true);
  now = Temporal.Instant.from("2026-01-01T22:01:00Z");
  await task.tick();
  assertEquals(values, [100]);

  // Morning reset at 08:00 without reaching 100%: drops to 5%, clears active, keeps enabled.
  soc = 92;
  now = Temporal.Instant.from("2026-01-02T08:00:00Z");
  await task.tick();
  assertEquals(values, [100, 5]);
  assertEquals(task.getFullChargeTargetStatus(), {
    enabled: true,
    active: false,
  });

  // Following evening at 22:01 tries 100% again.
  now = Temporal.Instant.from("2026-01-02T22:01:00Z");
  await task.tick();
  assertEquals(values, [100, 5, 100]);
  assertEquals(task.getFullChargeTargetStatus(), {
    enabled: true,
    active: true,
  });
});

test("reaching 100% after midnight without forecast falls back to seasonal floor once", async () => {
  let now = Temporal.Instant.from("2026-01-01T22:00:00Z");
  let soc = 50;
  const values: unknown[] = [];
  const task = new SetSocLimitTask(
    {
      publishJson: async (_, data) => {
        const { value } = data;
        values.push(value);
      },
    },
    () => now,
    () => soc,
    () => undefined,
  );

  await task.setTargetFullCharge(true);
  now = Temporal.Instant.from("2026-01-01T22:01:00Z");
  await task.tick();
  assertEquals(values, [100]);

  // 02:00: reaches 100% without forecast -> publishes winter seasonal floor (30) once.
  soc = 100;
  now = Temporal.Instant.from("2026-01-02T02:00:00Z");
  await task.tick();
  assertEquals(values, [100, 30]);
  assertEquals(task.getFullChargeTargetStatus(), {
    enabled: false,
    active: false,
  });

  // Subsequent ticks do not republish fallback.
  now = Temporal.Instant.from("2026-01-02T02:05:00Z");
  await task.tick();
  assertEquals(values, [100, 30]);
});

test("MQTT failure on immediate enable leaves flag off and 22:01 failure retries on next minute", async () => {
  let now = Temporal.Instant.from("2026-01-01T23:00:00Z");
  let fail = true;
  const values: unknown[] = [];
  const task = new SetSocLimitTask(
    {
      publishJson: async (_, data) => {
        if (fail) throw new Error("mqtt down");
        const { value } = data;
        values.push(value);
      },
    },
    () => now,
    () => 50,
    () => 0,
  );

  // Immediate enable fails cleanly without arming.
  await assertRejects(() => task.setTargetFullCharge(true), /mqtt down/);
  assertEquals(task.getFullChargeTargetStatus(), {
    enabled: false,
    active: false,
  });

  // Arm during day, then fail at 22:01 and recover at 22:02.
  now = Temporal.Instant.from("2026-01-02T14:00:00Z");
  await task.setTargetFullCharge(true);
  now = Temporal.Instant.from("2026-01-02T22:01:00Z");
  await assertRejects(() => task.tick(), /mqtt down/);
  assertEquals(values, []);

  fail = false;
  now = Temporal.Instant.from("2026-01-02T22:02:00Z");
  await task.tick();
  assertEquals(values, [100]);
  assertEquals(task.getFullChargeTargetStatus(), {
    enabled: true,
    active: true,
  });
});
