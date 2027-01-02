import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SolarForecasts } from "./solar-forecasts/solar-forecasts.ts";
import { setTeslaSoc } from "./tesla-fleet/tesla-fleet.ts";
import { test } from "node:test";
import { deepStrictEqual, equal, match, rejects } from "node:assert/strict";
import { connect } from "node:net";
import { once } from "node:events";
import { HttpServer } from "./http-server.ts";
import { PrometheusMetrics } from "./prometheus/prometheus.ts";
import { scheduler } from "./task-scheduler.ts";
import { recordingTelemetry } from "./device-telemetry-fixture.test.ts";
import { CONTROL_PATHS, wallboxPath } from "./device-topics.ts";
import {
  unknownDischargeStatus,
  type BatteryDischargeStatus,
} from "./power-controller/battery-support-controller.ts";
import { Temporal } from "./temporal.ts";
import { WallboxLocation } from "./globals.ts";

const controlTelemetry = await recordingTelemetry();

// Exercise the real TCP adapter without starting MQTT or scheduled automation.
test("Node HTTP adapter preserves dashboard, APIs, metrics and request bodies", async () => {
  const metrics = new PrometheusMetrics();
  const server = new HttpServer(
    metrics,
    unknownDischargeStatus,
    undefined,
    controlTelemetry,
  );
  const originalRequest = globalThis.Request;
  const originalResponse = globalThis.Response;
  const port = await server.start(0);
  const base = `http://127.0.0.1:${port}`;
  try {
    equal(globalThis.Request, originalRequest);
    equal(globalThis.Response, originalResponse);
    equal(await (await fetch(`${base}/health`)).text(), "OK");
    const dashboard = await fetch(`${base}/`);
    equal(dashboard.status, 200);
    match(dashboard.headers.get("content-type") ?? "", /text\/html/);
    const html = await dashboard.text();
    equal(html.includes("__BUILD_TIMESTAMP__"), false);
    for (const location of ["inside", "outside"]) {
      match(
        html,
        new RegExp(
          `<select id="${location}-mode"[^>]*><option value="1">Manual</option><option value="2">Sun</option><option value="3">Reserve</option><option value="4">Battery</option><option value="5">Night</option><option value="6">Max</option></select>`,
        ),
      );
    }
    match(html, /id="automation-title"/);
    match(html, /"\/api\/trigger"/);
    const telemetry = await fetch(`${base}/metrics`);
    equal(telemetry.status, 200);
    match(await telemetry.text(), /mqtt_connection_status/);
    deepStrictEqual(await (await fetch(`${base}/api/tasks`)).json(), []);
    deepStrictEqual(await (await fetch(`${base}/api/bmw-soc`)).json(), null);
    const modes = await fetch(`${base}/api/wallbox-charge-mode`);
    equal(modes.status, 200);
    equal(modes.headers.get("cache-control"), "no-store");
    deepStrictEqual(await modes.json(), {
      Inside: 2,
      Outside: 2,
      preferredLocation: "Inside",
    });
    let calls = 0;
    scheduler.cron("HTTP test task", "0 0 1 1 *", () => {
      calls++;
    });
    const trigger = await fetch(`${base}/api/trigger`, {
      method: "POST",
      body: JSON.stringify({ taskName: "HTTP test task" }),
    });
    deepStrictEqual(await trigger.json(), { success: true });
    equal(calls, 1);
    const invalid = await fetch(`${base}/api/wallbox-charge-mode`, {
      method: "POST",
      body: JSON.stringify({ location: "invalid", value: 5 }),
    });
    equal(invalid.status, 400);
    const malformed = await fetch(`${base}/api/trigger`, {
      method: "POST",
      body: "{",
    });
    equal(malformed.status, 500);
    equal((await fetch(`${base}/missing`)).status, 404);
  } finally {
    scheduler.terminateAll();
    await server.stop();
    metrics.getRegister().clear();
  }
});

test("battery API exposes fresh SOC independently and clears invalid, expired and disconnected readings", async (context) => {
  let now = Temporal.Instant.from("2026-11-07T12:00:00Z");
  context.mock.method(Temporal.Now, "instant", () => now);
  const metrics = new PrometheusMetrics();
  const server = new HttpServer(
    metrics,
    unknownDischargeStatus,
    undefined,
    controlTelemetry,
  );
  const port = await server.start(0);
  const url = `http://127.0.0.1:${port}/api/battery`;
  const read = async () => {
    const response = await fetch(url);
    equal(response.status, 200);
    equal(response.headers.get("cache-control"), "no-store");
    const {
      discharge,
      targetFullCharge,
      minCellVoltage,
      maxCellVoltage,
      minVoltagePackName,
      maxVoltagePackName,
      minCellVoltageAt,
      maxCellVoltageAt,
      ...readings
    } = await response.json();
    deepStrictEqual(targetFullCharge, { enabled: false, active: false });
    deepStrictEqual(
      {
        minCellVoltage,
        maxCellVoltage,
        minVoltagePackName,
        maxVoltagePackName,
        minCellVoltageAt,
        maxCellVoltageAt,
      },
      {
        minCellVoltage: null,
        maxCellVoltage: null,
        minVoltagePackName: null,
        maxVoltagePackName: null,
        minCellVoltageAt: null,
        maxCellVoltageAt: null,
      },
    );
    deepStrictEqual(discharge, {
      state: "unknown",
      reason: "Battery support has not been evaluated yet.",
    });
    return readings;
  };
  controlTelemetry.invalidate();

  try {
    deepStrictEqual(await read(), { soc: null, minSoc: null });
    controlTelemetry.record(CONTROL_PATHS.batterySOC, { value: 72.5 });
    deepStrictEqual(await read(), { soc: 72.5, minSoc: null });
    controlTelemetry.record(CONTROL_PATHS.batteryMinSOC, { value: 30 });
    deepStrictEqual(await read(), { soc: 72.5, minSoc: 30 });
    controlTelemetry.record(CONTROL_PATHS.batterySOC, { value: 0 });
    controlTelemetry.record(CONTROL_PATHS.batteryMinSOC, { value: 0 });
    deepStrictEqual(await read(), { soc: 0, minSoc: 0 });

    for (const invalid of [-1, 101, NaN, Infinity, "72", null]) {
      controlTelemetry.record(CONTROL_PATHS.batterySOC, { value: invalid });
      deepStrictEqual(await read(), { soc: null, minSoc: 0 });
    }
    controlTelemetry.record(CONTROL_PATHS.batterySOC, { value: 100 });
    controlTelemetry.record(CONTROL_PATHS.batteryMinSOC, { value: 101 });
    deepStrictEqual(await read(), { soc: 100, minSoc: null });
    controlTelemetry.record(CONTROL_PATHS.batteryMinSOC, { value: 30 });

    now = now.add({ seconds: 60 });
    deepStrictEqual(await read(), { soc: 100, minSoc: 30 });
    now = now.add({ nanoseconds: 1 });
    deepStrictEqual(await read(), { soc: null, minSoc: null });
    controlTelemetry.record(CONTROL_PATHS.batteryMinSOC, { value: 5 });
    deepStrictEqual(await read(), { soc: null, minSoc: 5 });

    controlTelemetry.record(CONTROL_PATHS.batterySOC, { value: 80 });
    controlTelemetry.invalidate();
    deepStrictEqual(await read(), { soc: null, minSoc: null });
    equal((await fetch(url, { method: "POST" })).status, 404);
  } finally {
    controlTelemetry.invalidate();
    await server.stop();
    metrics.getRegister().clear();
  }
});

test("HTTP bind failures reject startup", async () => {
  const metrics = new PrometheusMetrics();
  const first = new HttpServer(
    metrics,
    unknownDischargeStatus,
    undefined,
    controlTelemetry,
  );
  const second = new HttpServer(
    metrics,
    unknownDischargeStatus,
    undefined,
    controlTelemetry,
  );
  const port = await first.start(0);
  try {
    await rejects(() => second.start(port), { code: "EADDRINUSE" });
  } finally {
    await second.stop();
    await first.stop();
    metrics.getRegister().clear();
  }
});

test("HTTP shutdown closes a stalled connection at its deadline", async (context) => {
  const metrics = new PrometheusMetrics();
  const server = new HttpServer(
    metrics,
    unknownDischargeStatus,
    undefined,
    controlTelemetry,
  );
  const port = await server.start(0);
  const socket = connect(port, "127.0.0.1");
  socket.on("error", () => {});
  try {
    await once(socket, "connect");
    socket.write(
      "POST /api/trigger HTTP/1.1\r\nHost: localhost\r\nContent-Length: 100\r\n\r\n{",
    );
    // Let the real HTTP parser enter request-body handling before controlling timers.
    await new Promise((resolve) => setTimeout(resolve, 20));
    context.mock.timers.enable({ apis: ["setTimeout"] });
    const stopped = server.stop();
    context.mock.timers.tick(5000);
    await stopped;
    await server.stop();
  } finally {
    context.mock.timers.reset();
    socket.destroy();
    await server.stop();
    metrics.getRegister().clear();
  }
});

test("battery API reads live controller discharge status on every request", async () => {
  let discharge: BatteryDischargeStatus = unknownDischargeStatus();
  const metrics = new PrometheusMetrics();
  const server = new HttpServer(
    metrics,
    () => discharge,
    undefined,
    controlTelemetry,
  );
  const port = await server.start(0);
  try {
    for (const state of [
      "unknown",
      "available",
      "blocked",
      "unknown",
    ] as const) {
      discharge = { state, reason: `Controller reports ${state}.` };
      const response = await fetch(`http://127.0.0.1:${port}/api/battery`);
      equal(response.headers.get("cache-control"), "no-store");
      deepStrictEqual((await response.json()).discharge, discharge);
    }
  } finally {
    await server.stop();
    metrics.getRegister().clear();
  }
});

test("solar forecasts API aligns four Lisbon dates and keeps missing, zero and invalid values distinct", async (context) => {
  let now = Temporal.Instant.from("2026-07-02T22:59:00Z");
  context.mock.method(Temporal.Now, "instant", () => now);
  let populated = false;
  const forecasts = new SolarForecasts({
    forecastSolarApiKey: "",
    victronApiKey: "",
    victronInstallationId: "1",
    clock: () => now,
    fetch: async (input) =>
      Response.json(
        String(input).includes("api.forecast.solar")
          ? {
              result: populated ? { "2026-07-02": 0, "2026-07-04": 12345 } : {},
            }
          : {
              records: {
                solar_yield_forecast: populated
                  ? [
                      [
                        Temporal.Instant.from("2026-07-02T23:00:00Z")
                          .epochMilliseconds,
                        5000,
                      ],
                    ]
                  : [],
              },
            },
      ),
    metrics: { setGauge: () => {} },
    logError: () => {},
  });
  const metrics = new PrometheusMetrics();
  const server = new HttpServer(
    metrics,
    unknownDischargeStatus,
    (at) => forecasts.display(at),
    controlTelemetry,
  );
  const port = await server.start(0);
  const read = async () => {
    const response = await fetch(
      `http://127.0.0.1:${port}/api/solar-forecasts`,
    );
    equal(response.status, 200);
    equal(response.headers.get("cache-control"), "no-store");
    return response.json();
  };

  try {
    const emptyDay = (date: string) => ({
      date,
      forecastSolarWh: null,
      victronWh: null,
    });
    deepStrictEqual(await read(), {
      timeZone: "Europe/Lisbon",
      updatedAt: { forecastSolar: null, victron: null },
      days: [2, 3, 4, 5].map((day) => emptyDay(`2026-07-0${day}`)),
    });
    equal(
      (
        await fetch(`http://127.0.0.1:${port}/api/solar-forecasts`, {
          method: "POST",
        })
      ).status,
      404,
    );
    populated = true;
    await forecasts.refresh();
    deepStrictEqual((await read()).days, [
      { date: "2026-07-02", forecastSolarWh: 0, victronWh: null },
      { date: "2026-07-03", forecastSolarWh: null, victronWh: 5000 },
      { date: "2026-07-04", forecastSolarWh: 12345, victronWh: null },
      emptyDay("2026-07-05"),
    ]);
    now = Temporal.Instant.from("2026-07-02T23:00:00Z");
    const rolled = await read();
    equal(rolled.days[0].date, "2026-07-03");
    equal(rolled.days[3].date, "2026-07-06");
    equal(rolled.updatedAt.forecastSolar, "2026-07-02T22:59:00Z");
    for (const instant of ["2026-10-25T00:30:00Z", "2026-10-25T01:30:00Z"]) {
      now = Temporal.Instant.from(instant);
      deepStrictEqual(
        (await read()).days,
        [25, 26, 27, 28].map((day) => emptyDay(`2026-10-${day}`)),
      );
    }
  } finally {
    await server.stop();
    metrics.getRegister().clear();
  }
});

test("wallbox status API returns independent fresh statuses without power", async (context) => {
  let now = Temporal.Instant.from("2026-11-08T12:00:00Z");
  context.mock.method(Temporal.Now, "instant", () => now);
  const metrics = new PrometheusMetrics();
  const server = new HttpServer(
    metrics,
    unknownDischargeStatus,
    undefined,
    controlTelemetry,
  );
  const port = await server.start(0);
  const url = `http://127.0.0.1:${port}/api/wallbox-status`;
  const inside = wallboxPath(WallboxLocation.Inside, "Status");
  const outside = wallboxPath(WallboxLocation.Outside, "Status");
  const read = async (
    insideStatus: number | null,
    outsideStatus: number | null,
  ) => {
    const response = await fetch(url);
    equal(response.status, 200);
    equal(response.headers.get("cache-control"), "no-store");
    deepStrictEqual(await response.json(), {
      Inside: { status: insideStatus },
      Outside: { status: outsideStatus },
    });
  };
  controlTelemetry.invalidate();

  try {
    await read(null, null);
    controlTelemetry.record(inside, { value: 0 });
    await read(0, null);
    controlTelemetry.record(outside, { value: 2 });
    await read(0, 2);

    for (const status of [
      1, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 20, 21, 22, 23, 24,
    ]) {
      controlTelemetry.record(inside, { value: status });
      await read(status, 2);
    }
    for (const invalid of [-1, 15, 25, 2.5, NaN, Infinity, "2", null]) {
      controlTelemetry.record(inside, { value: invalid });
      await read(null, 2);
    }
    controlTelemetry.record(inside, { value: 0 });
    now = now.add({ seconds: 60 });
    await read(0, 2);
    now = now.add({ nanoseconds: 1 });
    await read(null, null);
    controlTelemetry.record(outside, { value: 4 });
    await read(null, 4);
    controlTelemetry.invalidate();
    await read(null, null);
    for (const method of ["POST", "PUT", "DELETE"]) {
      equal((await fetch(url, { method })).status, 404);
    }
  } finally {
    controlTelemetry.invalidate();
    await server.stop();
    metrics.getRegister().clear();
  }
});

test("Tesla endpoints serve public key, OAuth callback, and cached SOC", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tesla-http-test-"));
  const keyFile = join(dir, "public-key.pem");
  const keyVar = "TESLA_PUBLIC_KEY_PATH";
  const previousKeyPath = process.env[keyVar];
  const metrics = new PrometheusMetrics();
  const server = new HttpServer(
    metrics,
    unknownDischargeStatus,
    undefined,
    controlTelemetry,
  );
  const port = await server.start(0);
  const base = `http://127.0.0.1:${port}`;

  try {
    // Public key returns 404 when not yet created.
    process.env[keyVar] = keyFile;
    equal(
      (
        await fetch(
          `${base}/.well-known/appspecific/com.tesla.3p.public-key.pem`,
        )
      ).status,
      404,
    );

    const samplePem =
      "-----BEGIN PUBLIC KEY-----\nMFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEtest\n-----END PUBLIC KEY-----\n";
    await writeFile(keyFile, samplePem, "utf8");

    const keyGet = await fetch(
      `${base}/.well-known/appspecific/com.tesla.3p.public-key.pem`,
    );
    equal(keyGet.status, 200);
    equal(keyGet.headers.get("content-type"), "application/x-pem-file");
    equal(await keyGet.text(), samplePem);

    const keyHead = await fetch(
      `${base}/.well-known/appspecific/com.tesla.3p.public-key.pem`,
      { method: "HEAD" },
    );
    equal(keyHead.status, 200);
    equal(await keyHead.text(), "");

    // OAuth callback renders escaped code with no-store.
    const callback = await fetch(
      `${base}/api/tesla/callback?code=abc%3Cscript%3E&state=xyz`,
    );
    equal(callback.status, 200);
    equal(callback.headers.get("cache-control"), "no-store");
    const callbackHtml = await callback.text();
    match(callbackHtml, /abc&lt;script&gt;/);

    // Tesla SOC endpoint returns null before a reading and JSON once populated.
    setTeslaSoc(undefined);
    const emptySoc = await fetch(`${base}/api/tesla-soc`);
    equal(emptySoc.status, 200);
    equal(emptySoc.headers.get("cache-control"), "no-store");
    deepStrictEqual(await emptySoc.json(), null);

    setTeslaSoc({
      percent: 82,
      observedAt: Temporal.Instant.from("2026-11-10T15:30:00Z"),
    });
    const populatedSoc = await fetch(`${base}/api/tesla-soc`);
    deepStrictEqual(await populatedSoc.json(), {
      percent: 82,
      observedAt: "2026-11-10T15:30:00Z",
    });
  } finally {
    setTeslaSoc(undefined);
    if (previousKeyPath === undefined) {
      delete process.env[keyVar];
    } else {
      process.env[keyVar] = previousKeyPath;
    }
    await rm(dir, { recursive: true, force: true });
    await server.stop();
    metrics.getRegister().clear();
  }
});

test("configured CONTROL_PATH serves read-only dashboard at / and gates controls, manifest, and write APIs", async () => {
  const secret = "secret-control-42";
  const metrics = new PrometheusMetrics();
  const server = new HttpServer(
    metrics,
    unknownDischargeStatus,
    undefined,
    controlTelemetry,
    secret,
  );
  const port = await server.start(0);
  const base = `http://127.0.0.1:${port}`;

  try {
    // Public root dashboard is read-only and leaks neither controls nor secret path.
    const publicDashboard = await fetch(`${base}/`);
    equal(publicDashboard.status, 200);
    const publicHtml = await publicDashboard.text();
    equal(publicHtml.includes("<select"), false);
    equal(publicHtml.includes("changeChargeMode"), false);
    equal(publicHtml.includes("automation-title"), false);
    equal(publicHtml.includes("loadTasks"), false);
    equal(publicHtml.includes("triggerTask"), false);
    equal(publicHtml.includes("/api/trigger"), false);
    equal(publicHtml.includes("full-charge-toggle"), false);
    equal(publicHtml.includes("/api/battery-full-charge"), false);
    equal(publicHtml.includes(secret), false);
    equal(publicHtml.includes("CONTROL_ONLY"), false);
    equal(publicHtml.includes("READONLY_ONLY"), false);
    match(publicHtml, /id="full-charge-status"/);
    match(publicHtml, /id="inside-mode-label"/);
    match(publicHtml, /id="outside-mode-label"/);
    match(publicHtml, /href="\/site\.webmanifest\?v=bcfddce63617"/);

    // Control dashboard works with or without trailing slash and includes controls + no-store headers.
    for (const path of [`/${secret}`, `/${secret}/`]) {
      const controlDashboard = await fetch(`${base}${path}`);
      equal(controlDashboard.status, 200);
      equal(controlDashboard.headers.get("cache-control"), "no-store");
      equal(controlDashboard.headers.get("x-robots-tag"), "noindex, nofollow");
      const controlHtml = await controlDashboard.text();
      equal(controlHtml.includes("CONTROL_ONLY"), false);
      equal(controlHtml.includes("READONLY_ONLY"), false);
      equal(controlHtml.includes("inside-mode-label"), false);
      match(controlHtml, /<select id="inside-mode"/);
      match(controlHtml, /<select id="outside-mode"/);
      match(controlHtml, /id="automation-title"/);
      match(controlHtml, /id="tasks"/);
      match(controlHtml, /id="full-charge-toggle"/);
      match(
        controlHtml,
        new RegExp(`href="/${secret}/site\\.webmanifest\\?v=bcfddce63617"`),
      );
      match(controlHtml, new RegExp(`"/${secret}/api/wallbox-charge-mode"`));
      match(controlHtml, new RegExp(`"/${secret}/api/battery-full-charge"`));
      match(controlHtml, new RegExp(`"/${secret}/api/trigger"`));
    }

    // Dynamic manifest preserves the secret path for Add to Home Screen.
    const controlManifest = await fetch(`${base}/${secret}/site.webmanifest`);
    equal(controlManifest.status, 200);
    equal(
      controlManifest.headers.get("content-type"),
      "application/manifest+json",
    );
    equal(controlManifest.headers.get("cache-control"), "no-store");
    equal(controlManifest.headers.get("x-robots-tag"), "noindex, nofollow");
    const manifestJson = (await controlManifest.json()) as {
      start_url: string;
      scope: string;
    };
    equal(manifestJson.start_url, `/${secret}`);
    equal(manifestJson.scope, "/");

    const controlManifestHead = await fetch(
      `${base}/${secret}/site.webmanifest`,
      { method: "HEAD" },
    );
    equal(controlManifestHead.status, 200);
    equal(await controlManifestHead.text(), "");

    // Read APIs remain accessible on public paths.
    equal((await fetch(`${base}/api/wallbox-charge-mode`)).status, 200);
    equal((await fetch(`${base}/api/battery`)).status, 200);
    equal((await fetch(`${base}/api/wallbox-status`)).status, 200);

    // Unprefixed write APIs return 404.
    equal(
      (
        await fetch(`${base}/api/wallbox-charge-mode`, {
          method: "POST",
          body: JSON.stringify({ location: "Inside", value: 2 }),
        })
      ).status,
      404,
    );
    equal(
      (
        await fetch(`${base}/api/trigger`, {
          method: "POST",
          body: JSON.stringify({ taskName: "Control test task" }),
        })
      ).status,
      404,
    );
    equal(
      (
        await fetch(`${base}/api/battery-full-charge`, {
          method: "POST",
          body: JSON.stringify({ enabled: true }),
        })
      ).status,
      404,
    );

    // Prefixed write APIs succeed.
    let calls = 0;
    scheduler.cron("Control test task", "0 0 1 1 *", () => {
      calls++;
    });
    const trigger = await fetch(`${base}/${secret}/api/trigger`, {
      method: "POST",
      body: JSON.stringify({ taskName: "Control test task" }),
    });
    equal(trigger.status, 200);
    deepStrictEqual(await trigger.json(), { success: true });
    equal(calls, 1);

    const invalidMode = await fetch(
      `${base}/${secret}/api/wallbox-charge-mode`,
      {
        method: "POST",
        body: JSON.stringify({ location: "invalid", value: 5 }),
      },
    );
    equal(invalidMode.status, 400);

    // Wrong prefixes and unknown subpaths return 404.
    for (const url of [
      `${base}/wrong-secret`,
      `${base}/wrong-secret/site.webmanifest`,
      `${base}/${secret}/unknown`,
    ]) {
      equal((await fetch(url)).status, 404);
    }
    equal(
      (
        await fetch(`${base}/wrong-secret/api/wallbox-charge-mode`, {
          method: "POST",
          body: JSON.stringify({ location: "Inside", value: 2 }),
        })
      ).status,
      404,
    );
    equal(
      (
        await fetch(`${base}/wrong-secret/api/trigger`, {
          method: "POST",
          body: JSON.stringify({ taskName: "Control test task" }),
        })
      ).status,
      404,
    );
  } finally {
    scheduler.terminateAll();
    await server.stop();
    metrics.getRegister().clear();
  }
});

test("battery full-charge API toggles state, validates input, and honors CONTROL_PATH", async () => {
  let state = { enabled: false, active: false };
  let shouldFail = false;
  const fullChargeTarget = {
    getStatus: () => state,
    setEnabled: async (enabled: boolean) => {
      if (shouldFail) throw new Error("mqtt unavailable");
      state = { enabled, active: enabled };
      return state;
    },
  };

  const metrics = new PrometheusMetrics();
  const openServer = new HttpServer(
    metrics,
    unknownDischargeStatus,
    undefined,
    controlTelemetry,
    undefined,
    fullChargeTarget,
  );
  const openPort = await openServer.start(0);
  const openBase = `http://127.0.0.1:${openPort}`;

  try {
    const html = await (await fetch(`${openBase}/`)).text();
    match(html, /id="full-charge-toggle"/);
    match(html, /"\/api\/battery-full-charge"/);

    const invalid = await fetch(`${openBase}/api/battery-full-charge`, {
      method: "POST",
      body: JSON.stringify({ enabled: "yes" }),
    });
    equal(invalid.status, 400);
    equal(invalid.headers.get("cache-control"), "no-store");

    const enable = await fetch(`${openBase}/api/battery-full-charge`, {
      method: "POST",
      body: JSON.stringify({ enabled: true }),
    });
    equal(enable.status, 200);
    equal(enable.headers.get("cache-control"), "no-store");
    deepStrictEqual(await enable.json(), {
      success: true,
      enabled: true,
      active: true,
    });

    const battery = await (await fetch(`${openBase}/api/battery`)).json();
    deepStrictEqual(battery.targetFullCharge, { enabled: true, active: true });

    shouldFail = true;
    const failure = await fetch(`${openBase}/api/battery-full-charge`, {
      method: "POST",
      body: JSON.stringify({ enabled: false }),
    });
    equal(failure.status, 500);
    shouldFail = false;
  } finally {
    await openServer.stop();
  }

  const secret = "battery-secret-99";
  const gatedServer = new HttpServer(
    metrics,
    unknownDischargeStatus,
    undefined,
    controlTelemetry,
    secret,
    fullChargeTarget,
  );
  const gatedPort = await gatedServer.start(0);
  const gatedBase = `http://127.0.0.1:${gatedPort}`;

  try {
    const unprefixed = await fetch(`${gatedBase}/api/battery-full-charge`, {
      method: "POST",
      body: JSON.stringify({ enabled: false }),
    });
    equal(unprefixed.status, 404);

    const disable = await fetch(
      `${gatedBase}/${secret}/api/battery-full-charge`,
      {
        method: "POST",
        body: JSON.stringify({ enabled: false }),
      },
    );
    equal(disable.status, 200);
    deepStrictEqual(await disable.json(), {
      success: true,
      enabled: false,
      active: false,
    });
  } finally {
    await gatedServer.stop();
    metrics.getRegister().clear();
  }
});
