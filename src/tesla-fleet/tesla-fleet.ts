import { chmod, readFile, rename, writeFile } from "node:fs/promises";
import { Temporal } from "../temporal.ts";
import { systemClock } from "../lisbon-clock.ts";

export const TESLA_AUTH_URL = "https://auth.tesla.com/oauth2/v3/authorize";
export const TESLA_TOKEN_URL =
  "https://fleet-auth.prd.vn.cloud.tesla.com/oauth2/v3/token";
export const TESLA_DEFAULT_API_BASE =
  "https://fleet-api.prd.eu.vn.cloud.tesla.com";
export const TESLA_TOKEN_FILE = ".tesla-fleet-tokens.json";
export const TESLA_PRIVATE_KEY_FILE = ".tesla-private-key.pem";
export const TESLA_PUBLIC_KEY_FILE = ".tesla-public-key.pem";
export const TESLA_SCOPES = "openid offline_access vehicle_device_data";

interface StoredTeslaTokens {
  accessToken: string;
  refreshToken: string;
  expiresAt: string;
}

export interface TeslaTokenResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
}

export interface TeslaSoc {
  percent: number;
  observedAt: Temporal.Instant;
}

export interface TeslaClientOptions {
  apiBase?: string;
  tokenFile?: string;
  fetchImpl?: typeof fetch;
  clock?: () => Temporal.Instant;
}

let teslaSoc: TeslaSoc | undefined;

export function getTeslaSoc(): TeslaSoc | undefined {
  return teslaSoc;
}

export function setTeslaSoc(value: TeslaSoc | undefined): void {
  teslaSoc = value;
}

export function resolveTeslaApiBase(apiBase?: string): string {
  const value = apiBase?.trim() || TESLA_DEFAULT_API_BASE;
  return value.replace(/\/+$/, "");
}

export async function saveTeslaTokens(
  response: TeslaTokenResponse,
  options: {
    fallbackRefreshToken?: string;
    tokenFile?: string;
    clock?: () => Temporal.Instant;
  } = {},
): Promise<void> {
  const accessToken = response.access_token;
  const refreshToken = response.refresh_token ?? options.fallbackRefreshToken;
  const expiresIn = response.expires_in;

  if (
    !accessToken ||
    !refreshToken ||
    typeof expiresIn !== "number" ||
    !Number.isFinite(expiresIn) ||
    expiresIn <= 0
  ) {
    throw new Error("Tesla token response is incomplete");
  }

  const clock = options.clock ?? systemClock;
  const tokenFile = options.tokenFile ?? TESLA_TOKEN_FILE;
  const tokens: StoredTeslaTokens = {
    accessToken,
    refreshToken,
    expiresAt: clock()
      .add({ seconds: Math.floor(expiresIn) })
      .toString(),
  };

  const temp = `${tokenFile}.tmp`;
  await writeFile(temp, JSON.stringify(tokens), { mode: 0o600 });
  await chmod(temp, 0o600);
  await rename(temp, tokenFile);
}

export async function teslaAccessToken(
  clientId: string,
  options: {
    tokenFile?: string;
    fetchImpl?: typeof fetch;
    clock?: () => Temporal.Instant;
  } = {},
): Promise<string> {
  const tokenFile = options.tokenFile ?? TESLA_TOKEN_FILE;
  const fetchImpl = options.fetchImpl ?? fetch;
  const clock = options.clock ?? systemClock;

  const tokens = JSON.parse(
    await readFile(tokenFile, "utf8"),
  ) as StoredTeslaTokens;

  if (
    Temporal.Instant.compare(
      Temporal.Instant.from(tokens.expiresAt),
      clock().add({ minutes: 5 }),
    ) > 0
  ) {
    return tokens.accessToken;
  }

  const response = await fetchImpl(TESLA_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      client_id: clientId,
      refresh_token: tokens.refreshToken,
    }),
    signal: AbortSignal.timeout(30000),
  });

  if (!response.ok) {
    throw new Error(`Tesla token refresh failed: ${response.status}`);
  }

  const renewed = (await response.json()) as TeslaTokenResponse;
  await saveTeslaTokens(renewed, {
    fallbackRefreshToken: tokens.refreshToken,
    tokenFile,
    clock,
  });

  if (!renewed.access_token) {
    throw new Error("Tesla token response is incomplete");
  }

  return renewed.access_token;
}

export async function teslaApi(
  clientId: string,
  path: string,
  init: RequestInit = {},
  options: TeslaClientOptions = {},
): Promise<{ status: number; data: unknown }> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const apiBase = resolveTeslaApiBase(options.apiBase);
  const accessToken = await teslaAccessToken(clientId, {
    ...(options.tokenFile !== undefined
      ? { tokenFile: options.tokenFile }
      : {}),
    fetchImpl,
    ...(options.clock !== undefined ? { clock: options.clock } : {}),
  });

  const headers = new Headers(init.headers);
  headers.set("Authorization", `Bearer ${accessToken}`);
  headers.set("Accept", "application/json");

  const response = await fetchImpl(`${apiBase}${path}`, {
    ...init,
    headers,
    signal: AbortSignal.timeout(30000),
  });

  const body = await response.text();
  let data: unknown;
  if (body) {
    try {
      data = JSON.parse(body);
    } catch {
      data = body;
    }
  }

  return { status: response.status, data };
}

export function parseTeslaVehicleState(payload: unknown): string | undefined {
  if (!payload || typeof payload !== "object" || !("response" in payload)) {
    return undefined;
  }

  const inner = (payload as { response?: unknown }).response;
  if (!inner || typeof inner !== "object" || !("state" in inner)) {
    return undefined;
  }

  const state = (inner as { state?: unknown }).state;
  return typeof state === "string" && state.trim() ? state.trim() : undefined;
}

export function parseTeslaSoc(
  payload: unknown,
  fallbackAt: Temporal.Instant = systemClock(),
): TeslaSoc | undefined {
  if (!payload || typeof payload !== "object" || !("response" in payload)) {
    return undefined;
  }

  const inner = (payload as { response?: unknown }).response;
  if (!inner || typeof inner !== "object" || !("charge_state" in inner)) {
    return undefined;
  }

  const chargeState = (inner as { charge_state?: unknown }).charge_state;
  if (!chargeState || typeof chargeState !== "object") {
    return undefined;
  }

  const { battery_level, timestamp } = chargeState as Record<string, unknown>;
  if (typeof battery_level !== "number" || !Number.isFinite(battery_level)) {
    return undefined;
  }

  if (battery_level < 0 || battery_level > 100) {
    return undefined;
  }

  let observedAt = fallbackAt;
  if (
    typeof timestamp === "number" &&
    Number.isFinite(timestamp) &&
    timestamp > 0
  ) {
    try {
      observedAt = Temporal.Instant.fromEpochMilliseconds(
        Math.trunc(timestamp),
      );
    } catch {
      observedAt = fallbackAt;
    }
  }

  return { percent: battery_level, observedAt };
}

export async function loadTeslaSoc(
  clientId: string,
  vin: string,
  options: TeslaClientOptions = {},
): Promise<TeslaSoc | undefined> {
  const encodedVin = encodeURIComponent(vin);
  const summary = await teslaApi(
    clientId,
    `/api/1/vehicles/${encodedVin}`,
    {},
    options,
  );

  if (summary.status < 200 || summary.status >= 300) {
    throw new Error(`Tesla vehicle status request failed: ${summary.status}`);
  }

  const state = parseTeslaVehicleState(summary.data);
  if (state !== "online") {
    return undefined;
  }

  const vehicleData = await teslaApi(
    clientId,
    `/api/1/vehicles/${encodedVin}/vehicle_data?endpoints=charge_state`,
    {},
    options,
  );

  if (vehicleData.status === 408) {
    return undefined;
  }

  if (vehicleData.status < 200 || vehicleData.status >= 300) {
    throw new Error(`Tesla vehicle data request failed: ${vehicleData.status}`);
  }

  const clock = options.clock ?? systemClock;
  const value = parseTeslaSoc(vehicleData.data, clock());
  if (value) {
    setTeslaSoc(value);
  }

  return value;
}
