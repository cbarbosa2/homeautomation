import {
  loadOAuthAccessToken,
  type OAuthTokenResponse,
  saveOAuthTokens,
} from "../oauth-tokens.ts";
import { Temporal } from "../temporal.ts";
import { type Clock, systemClock } from "../app-time.ts";
import { finite } from "../utils/index.ts";

export const TESLA_AUTH_URL = "https://auth.tesla.com/oauth2/v3/authorize";
export const TESLA_TOKEN_URL =
  "https://fleet-auth.prd.vn.cloud.tesla.com/oauth2/v3/token";
export const TESLA_DEFAULT_API_BASE =
  "https://fleet-api.prd.eu.vn.cloud.tesla.com";
export const TESLA_TOKEN_FILE = ".tesla-fleet-tokens.json";
export const TESLA_PRIVATE_KEY_FILE = ".tesla-private-key.pem";
export const TESLA_PUBLIC_KEY_FILE = ".tesla-public-key.pem";
export const TESLA_SCOPES = "openid offline_access vehicle_device_data";

export type TeslaTokenResponse = OAuthTokenResponse;

export interface TeslaSoc {
  percent: number;
  observedAt: Temporal.Instant;
}

export interface TeslaClientOptions {
  apiBase?: string;
  tokenFile?: string;
  fetchImpl?: typeof fetch;
  clock?: Clock;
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
    clock?: Clock;
  } = {},
): Promise<void> {
  await saveOAuthTokens(response, {
    tokenFile: options.tokenFile ?? TESLA_TOKEN_FILE,
    label: "Tesla",
    fallbackRefreshToken: options.fallbackRefreshToken,
    requirePositiveExpiry: true,
    floorExpirySeconds: true,
    clock: options.clock,
  });
}

export function teslaAccessToken(
  clientId: string,
  options: {
    tokenFile?: string;
    fetchImpl?: typeof fetch;
    clock?: Clock;
  } = {},
): Promise<string> {
  return loadOAuthAccessToken({
    tokenFile: options.tokenFile ?? TESLA_TOKEN_FILE,
    tokenUrl: TESLA_TOKEN_URL,
    clientId,
    label: "Tesla",
    fallbackToStoredRefreshToken: true,
    requirePositiveExpiry: true,
    floorExpirySeconds: true,
    fetchImpl: options.fetchImpl,
    clock: options.clock,
  });
}

export async function teslaApi(
  clientId: string,
  path: string,
  init: RequestInit = {},
  options: TeslaClientOptions = {},
): Promise<{ ok: boolean; status: number; data: unknown }> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const apiBase = resolveTeslaApiBase(options.apiBase);
  const accessToken = await teslaAccessToken(clientId, options);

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

  return { ok: response.ok, status: response.status, data };
}

function extractResponseObject(
  payload: unknown,
): Record<string, unknown> | undefined {
  if (!payload || typeof payload !== "object" || !("response" in payload)) {
    return undefined;
  }

  const inner = (payload as { response?: unknown }).response;
  return inner && typeof inner === "object"
    ? (inner as Record<string, unknown>)
    : undefined;
}

export function parseTeslaVehicleState(payload: unknown): string | undefined {
  const inner = extractResponseObject(payload);
  if (!inner || !("state" in inner)) {
    return undefined;
  }

  const { state } = inner;
  return typeof state === "string" && state.trim() ? state.trim() : undefined;
}

export function parseTeslaSoc(
  payload: unknown,
  fallbackAt: Temporal.Instant = systemClock(),
): TeslaSoc | undefined {
  const inner = extractResponseObject(payload);
  if (!inner || !("charge_state" in inner)) {
    return undefined;
  }

  const { charge_state: chargeState } = inner;
  if (!chargeState || typeof chargeState !== "object") {
    return undefined;
  }

  const { battery_level, timestamp } = chargeState as Record<string, unknown>;
  if (!finite(battery_level) || battery_level < 0 || battery_level > 100) {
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

  if (!summary.ok) {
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

  if (!vehicleData.ok) {
    throw new Error(`Tesla vehicle data request failed: ${vehicleData.status}`);
  }

  const clock = options.clock ?? systemClock;
  const value = parseTeslaSoc(vehicleData.data, clock());
  if (value) {
    setTeslaSoc(value);
  }

  return value;
}
