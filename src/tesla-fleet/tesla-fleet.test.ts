import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { deepStrictEqual as assertEquals, rejects } from "node:assert/strict";
import { Temporal } from "../temporal.ts";
import {
  getTeslaSoc,
  loadTeslaSoc,
  parseTeslaSoc,
  parseTeslaVehicleState,
  saveTeslaTokens,
  setTeslaSoc,
  teslaAccessToken,
} from "./tesla-fleet.ts";

test("Tesla SOC parses battery_level and charge_state timestamp", () => {
  const fallback = Temporal.Instant.from("2026-11-10T12:00:00Z");
  const timestampMs = Temporal.Instant.from(
    "2026-11-10T11:45:00Z",
  ).epochMilliseconds;

  const value = parseTeslaSoc(
    {
      response: {
        charge_state: {
          battery_level: 78,
          timestamp: timestampMs,
        },
      },
    },
    fallback,
  );

  assertEquals(value?.percent, 78);
  assertEquals(value?.observedAt.toString(), "2026-11-10T11:45:00Z");
});

test("Tesla SOC accepts zero, falls back timestamp, and rejects invalid values", () => {
  const fallback = Temporal.Instant.from("2026-11-10T12:00:00Z");

  const zero = parseTeslaSoc(
    { response: { charge_state: { battery_level: 0 } } },
    fallback,
  );
  assertEquals(zero?.percent, 0);
  assertEquals(zero?.observedAt.toString(), "2026-11-10T12:00:00Z");

  assertEquals(
    parseTeslaSoc(
      { response: { charge_state: { battery_level: 101 } } },
      fallback,
    ),
    undefined,
  );
  assertEquals(
    parseTeslaSoc(
      { response: { charge_state: { battery_level: null } } },
      fallback,
    ),
    undefined,
  );
  assertEquals(parseTeslaSoc({ response: {} }, fallback), undefined);
});

test("Tesla vehicle state parser handles online, asleep, and malformed payloads", () => {
  assertEquals(
    parseTeslaVehicleState({ response: { state: "online" } }),
    "online",
  );
  assertEquals(
    parseTeslaVehicleState({ response: { state: "asleep" } }),
    "asleep",
  );
  assertEquals(parseTeslaVehicleState({ response: {} }), undefined);
  assertEquals(parseTeslaVehicleState(null), undefined);
});

test("Tesla token storage writes 0600 file and refreshes expiring tokens", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tesla-fleet-test-"));
  const tokenFile = join(dir, ".tesla-fleet-tokens.json");
  let now = Temporal.Instant.from("2026-11-10T10:00:00Z");

  try {
    await saveTeslaTokens(
      {
        access_token: "initial-access",
        refresh_token: "initial-refresh",
        expires_in: 3600,
      },
      { tokenFile, clock: () => now },
    );

    const fileStat = await stat(tokenFile);
    assertEquals(fileStat.mode & 0o777, 0o600);

    let refreshCalls = 0;
    const fetchStub = (async () => {
      refreshCalls++;
      return new Response(
        JSON.stringify({
          access_token: "refreshed-access",
          refresh_token: "rotated-refresh",
          expires_in: 7200,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;

    const cached = await teslaAccessToken("client-1", {
      tokenFile,
      fetchImpl: fetchStub,
      clock: () => now,
    });
    assertEquals(cached, "initial-access");
    assertEquals(refreshCalls, 0);

    // Advance within 5 minutes of expiry to trigger refresh.
    now = Temporal.Instant.from("2026-11-10T10:56:00Z");
    const refreshed = await teslaAccessToken("client-1", {
      tokenFile,
      fetchImpl: fetchStub,
      clock: () => now,
    });
    assertEquals(refreshed, "refreshed-access");
    assertEquals(refreshCalls, 1);

    const saved = JSON.parse(await readFile(tokenFile, "utf8")) as {
      accessToken: string;
      refreshToken: string;
    };
    assertEquals(saved.accessToken, "refreshed-access");
    assertEquals(saved.refreshToken, "rotated-refresh");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("loadTeslaSoc skips vehicle_data when asleep, reads when online, and handles 408", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tesla-fleet-load-"));
  const tokenFile = join(dir, ".tesla-fleet-tokens.json");
  const now = Temporal.Instant.from("2026-11-10T12:00:00Z");

  try {
    setTeslaSoc(undefined);
    await saveTeslaTokens(
      {
        access_token: "valid-token",
        refresh_token: "refresh-token",
        expires_in: 3600,
      },
      { tokenFile, clock: () => now },
    );

    const requests: string[] = [];
    const fetchOnline = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input.toString();
      requests.push(url);
      if (url.endsWith("/api/1/vehicles/5YJ3E1EA1LF000001")) {
        return Response.json({ response: { state: "online" } });
      }
      return Response.json({
        response: {
          charge_state: {
            battery_level: 64,
            timestamp: Temporal.Instant.from("2026-11-10T11:58:00Z")
              .epochMilliseconds,
          },
        },
      });
    }) as typeof fetch;

    const onlineResult = await loadTeslaSoc("client-1", "5YJ3E1EA1LF000001", {
      tokenFile,
      fetchImpl: fetchOnline,
      clock: () => now,
    });
    assertEquals(onlineResult?.percent, 64);
    assertEquals(getTeslaSoc()?.percent, 64);
    assertEquals(requests.length, 2);

    // Asleep vehicle should only call the vehicle summary endpoint and retain cached SOC.
    const asleepRequests: string[] = [];
    const fetchAsleep = (async (input: string | URL | Request) => {
      asleepRequests.push(typeof input === "string" ? input : input.toString());
      return Response.json({ response: { state: "asleep" } });
    }) as typeof fetch;

    const asleepResult = await loadTeslaSoc("client-1", "5YJ3E1EA1LF000001", {
      tokenFile,
      fetchImpl: fetchAsleep,
      clock: () => now,
    });
    assertEquals(asleepResult, undefined);
    assertEquals(asleepRequests.length, 1);
    assertEquals(getTeslaSoc()?.percent, 64);

    // 408 on vehicle_data (car fell asleep mid-poll) should not throw and should retain cached SOC.
    const fetch408 = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/api/1/vehicles/5YJ3E1EA1LF000001")) {
        return Response.json({ response: { state: "online" } });
      }
      return new Response(JSON.stringify({ error: "vehicle unavailable" }), {
        status: 408,
      });
    }) as typeof fetch;

    const result408 = await loadTeslaSoc("client-1", "5YJ3E1EA1LF000001", {
      tokenFile,
      fetchImpl: fetch408,
      clock: () => now,
    });
    assertEquals(result408, undefined);
    assertEquals(getTeslaSoc()?.percent, 64);

    // Non-408 errors still throw.
    const fetch500 = (async () =>
      new Response("error", { status: 500 })) as typeof fetch;
    await rejects(
      () =>
        loadTeslaSoc("client-1", "5YJ3E1EA1LF000001", {
          tokenFile,
          fetchImpl: fetch500,
          clock: () => now,
        }),
      /Tesla vehicle status request failed: 500/,
    );
  } finally {
    setTeslaSoc(undefined);
    await rm(dir, { recursive: true, force: true });
  }
});
