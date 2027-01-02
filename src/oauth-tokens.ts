import { chmod, readFile, rename, writeFile } from "node:fs/promises";
import { type Clock, systemClock } from "./app-time.ts";
import { Temporal } from "./temporal.ts";

export interface StoredOAuthTokens {
  accessToken: string;
  refreshToken: string;
  expiresAt: string;
}

export interface OAuthTokenResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
}

export interface SaveOAuthTokensOptions {
  tokenFile: string;
  label: string;
  fallbackRefreshToken?: string | undefined;
  requirePositiveExpiry?: boolean;
  floorExpirySeconds?: boolean;
  clock?: Clock | undefined;
}

export interface LoadOAuthAccessTokenOptions {
  tokenFile: string;
  tokenUrl: string;
  clientId: string;
  label: string;
  fallbackToStoredRefreshToken?: boolean;
  requirePositiveExpiry?: boolean;
  floorExpirySeconds?: boolean;
  fetchImpl?: typeof fetch | undefined;
  clock?: Clock | undefined;
}

export async function saveOAuthTokens(
  response: OAuthTokenResponse,
  options: SaveOAuthTokensOptions,
): Promise<string> {
  const accessToken = response.access_token;
  const refreshToken = response.refresh_token ?? options.fallbackRefreshToken;
  const expiresIn = response.expires_in;

  if (
    !accessToken ||
    !refreshToken ||
    typeof expiresIn !== "number" ||
    !Number.isFinite(expiresIn) ||
    (options.requirePositiveExpiry && expiresIn <= 0)
  ) {
    throw new Error(`${options.label} token response is incomplete`);
  }

  const clock = options.clock ?? systemClock;
  const seconds = options.floorExpirySeconds
    ? Math.floor(expiresIn)
    : expiresIn;
  const tokens: StoredOAuthTokens = {
    accessToken,
    refreshToken,
    expiresAt: clock().add({ seconds }).toString(),
  };

  const temp = `${options.tokenFile}.tmp`;
  await writeFile(temp, JSON.stringify(tokens), { mode: 0o600 });
  await chmod(temp, 0o600);
  await rename(temp, options.tokenFile);
  return accessToken;
}

export async function loadOAuthAccessToken(
  options: LoadOAuthAccessTokenOptions,
): Promise<string> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const clock = options.clock ?? systemClock;

  const tokens = JSON.parse(
    await readFile(options.tokenFile, "utf8"),
  ) as StoredOAuthTokens;

  if (
    Temporal.Instant.compare(
      Temporal.Instant.from(tokens.expiresAt),
      clock().add({ minutes: 5 }),
    ) > 0
  ) {
    return tokens.accessToken;
  }

  const response = await fetchImpl(options.tokenUrl, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: tokens.refreshToken,
      client_id: options.clientId,
    }),
    signal: AbortSignal.timeout(30000),
  });

  if (!response.ok) {
    throw new Error(
      `${options.label} token refresh failed: ${response.status}`,
    );
  }

  const renewed = (await response.json()) as OAuthTokenResponse;
  return saveOAuthTokens(renewed, {
    tokenFile: options.tokenFile,
    label: options.label,
    fallbackRefreshToken: options.fallbackToStoredRefreshToken
      ? tokens.refreshToken
      : undefined,
    ...(options.requirePositiveExpiry ? { requirePositiveExpiry: true } : {}),
    ...(options.floorExpirySeconds ? { floorExpirySeconds: true } : {}),
    clock,
  });
}
