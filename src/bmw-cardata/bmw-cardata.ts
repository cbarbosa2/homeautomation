import { loadOAuthAccessToken, saveOAuthTokens } from "../oauth-tokens.ts";
import { Temporal } from "../temporal.ts";

export const BMW_SOC_DESCRIPTORS = [
  "vehicle.drivetrain.electricEngine.charging.level",
  "vehicle.powertrain.electric.battery.stateOfCharge.displayed",
  "vehicle.drivetrain.batteryManagement.header",
] as const;
export const BMW_API_BASE = "https://api-cardata.bmwgroup.com";

export const BMW_TOKEN_URL = "https://customer.bmwgroup.com/gcdm/oauth/token";
export const BMW_TOKEN_FILE = ".bmw-cardata-tokens.json";

export interface VehicleSoc {
  percent: number;
  observedAt: Temporal.Instant;
  source: string;
}

let vehicleSoc: VehicleSoc | undefined;

export function getVehicleSoc(): VehicleSoc | undefined {
  return vehicleSoc;
}

export function setVehicleSoc(value: VehicleSoc): void {
  vehicleSoc = value;
}

export async function saveBmwTokens(response: {
  access_token: string;
  refresh_token: string;
  expires_in: number;
}): Promise<void> {
  await saveOAuthTokens(response, {
    tokenFile: BMW_TOKEN_FILE,
    label: "BMW",
  });
}

export function bmwAccessToken(clientId: string): Promise<string> {
  return loadOAuthAccessToken({
    tokenFile: BMW_TOKEN_FILE,
    tokenUrl: BMW_TOKEN_URL,
    clientId,
    label: "BMW",
  });
}

export async function bmwApi(
  clientId: string,
  path: string,
  init: RequestInit = {},
): Promise<unknown> {
  const headers = new Headers(init.headers);
  headers.set("Authorization", `Bearer ${await bmwAccessToken(clientId)}`);
  headers.set("x-version", "v1");
  headers.set("Accept", "application/json");
  const response = await fetch(`${BMW_API_BASE}${path}`, {
    ...init,
    headers,
    signal: AbortSignal.timeout(30000),
  });
  if (!response.ok) {
    throw new Error(`BMW CarData request failed: ${response.status}`);
  }
  const body = await response.text();
  return body ? JSON.parse(body) : undefined;
}

export function parseVehicleSoc(payload: unknown): VehicleSoc | undefined {
  if (
    !payload ||
    typeof payload !== "object" ||
    !("telematicData" in payload)
  ) {
    throw new Error("BMW CarData response has no telematicData");
  }
  const data = payload.telematicData;
  if (!data || typeof data !== "object") return undefined;
  let newest: VehicleSoc | undefined;
  for (const source of BMW_SOC_DESCRIPTORS) {
    const entry = (data as Record<string, unknown>)[source];
    if (!entry || typeof entry !== "object") continue;
    const { value, timestamp } = entry as Record<string, unknown>;
    if (value == null || typeof timestamp !== "string") {
      continue;
    }
    const percent = Number(value);
    if (!Number.isFinite(percent) || percent < 0 || percent > 100) continue;
    let observedAt: Temporal.Instant;
    try {
      observedAt = Temporal.Instant.from(timestamp);
    } catch {
      continue;
    }
    if (
      !newest ||
      Temporal.Instant.compare(observedAt, newest.observedAt) > 0
    ) {
      newest = { percent, observedAt, source };
    }
  }
  return newest;
}

export async function loadVehicleSoc(
  clientId: string,
  vin: string,
  containerId: string,
): Promise<VehicleSoc | undefined> {
  const path = `/customers/vehicles/${encodeURIComponent(
    vin,
  )}/telematicData?containerId=${encodeURIComponent(containerId)}`;
  const value = parseVehicleSoc(await bmwApi(clientId, path));
  if (value) setVehicleSoc(value);
  return value;
}
