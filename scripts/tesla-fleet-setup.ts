import { createPublicKey, generateKeyPairSync, randomBytes } from "node:crypto";
import { chmod, readFile, writeFile } from "node:fs/promises";
import { createInterface } from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { loadEnv } from "../src/load-env.ts";
import {
  resolveTeslaApiBase,
  saveTeslaTokens,
  TESLA_AUTH_URL,
  TESLA_PRIVATE_KEY_FILE,
  TESLA_PUBLIC_KEY_FILE,
  TESLA_SCOPES,
  TESLA_TOKEN_URL,
  teslaApi,
  type TeslaTokenResponse,
} from "../src/tesla-fleet/tesla-fleet.ts";

loadEnv();

const {
  TESLA_CLIENT_ID,
  TESLA_CLIENT_SECRET,
  TESLA_DOMAIN,
  TESLA_FLEET_API_BASE,
  TESLA_VIN,
} = process.env;

const clientId = TESLA_CLIENT_ID?.trim();
const clientSecret = TESLA_CLIENT_SECRET?.trim();
if (!clientId || !clientSecret) {
  throw new Error(
    "Set TESLA_CLIENT_ID and TESLA_CLIENT_SECRET in .env before running setup",
  );
}

const domain = (TESLA_DOMAIN?.trim() || "solar.carlosb.com")
  .replace(/^https?:\/\//, "")
  .replace(/\/+$/, "");
const apiBase = resolveTeslaApiBase(TESLA_FLEET_API_BASE);
const redirectUri = `https://${domain}/api/tesla/callback`;

async function ensureKeyPair(): Promise<string> {
  let privateKeyPem: string | undefined;
  try {
    privateKeyPem = await readFile(TESLA_PRIVATE_KEY_FILE, "utf8");
  } catch {
    privateKeyPem = undefined;
  }

  let publicKeyPem: string | undefined;
  try {
    publicKeyPem = await readFile(TESLA_PUBLIC_KEY_FILE, "utf8");
  } catch {
    publicKeyPem = undefined;
  }

  if (privateKeyPem && publicKeyPem) {
    console.log(
      `Using existing EC key pair (${TESLA_PRIVATE_KEY_FILE}, ${TESLA_PUBLIC_KEY_FILE}).`,
    );
    return publicKeyPem;
  }

  if (privateKeyPem) {
    publicKeyPem = createPublicKey(privateKeyPem)
      .export({ type: "spki", format: "pem" })
      .toString();
    await writeFile(TESLA_PUBLIC_KEY_FILE, publicKeyPem, { mode: 0o644 });
    await chmod(TESLA_PUBLIC_KEY_FILE, 0o644);
    console.log(`Derived ${TESLA_PUBLIC_KEY_FILE} from existing private key.`);
    return publicKeyPem;
  }

  const generated = generateKeyPairSync("ec", {
    namedCurve: "prime256v1",
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });

  await writeFile(TESLA_PRIVATE_KEY_FILE, generated.privateKey, {
    mode: 0o600,
  });
  await chmod(TESLA_PRIVATE_KEY_FILE, 0o600);
  await writeFile(TESLA_PUBLIC_KEY_FILE, generated.publicKey, { mode: 0o644 });
  await chmod(TESLA_PUBLIC_KEY_FILE, 0o644);
  console.log(
    `Generated new prime256v1 key pair (${TESLA_PRIVATE_KEY_FILE}, ${TESLA_PUBLIC_KEY_FILE}).`,
  );
  return generated.publicKey;
}

async function verifyPublicKeyHosted(expectedPublicKey: string): Promise<void> {
  const publicKeyUrl = `https://${domain}/.well-known/appspecific/com.tesla.3p.public-key.pem`;
  console.log(`Checking hosted public key at ${publicKeyUrl} ...`);

  let response: Response;
  try {
    response = await fetch(publicKeyUrl, {
      signal: AbortSignal.timeout(15000),
    });
  } catch (error) {
    throw new Error(
      `Could not reach ${publicKeyUrl} (${String(error)}). Ensure the updated service is running at https://${domain} and rerun setup.`,
    );
  }

  if (!response.ok) {
    throw new Error(
      `Public key endpoint returned HTTP ${response.status} at ${publicKeyUrl}. Ensure the updated service is running and serving ${TESLA_PUBLIC_KEY_FILE}, then rerun setup.`,
    );
  }

  const hostedKey = (await response.text()).trim();
  if (hostedKey !== expectedPublicKey.trim()) {
    throw new Error(
      `Hosted public key at ${publicKeyUrl} does not match local ${TESLA_PUBLIC_KEY_FILE}.`,
    );
  }

  console.log("Hosted public key verified.");
}

async function registerPartnerDomain(): Promise<void> {
  console.log(`Requesting partner token for ${apiBase} ...`);
  const tokenResponse = await fetch(TESLA_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "client_credentials",
      client_id: clientId ?? "",
      client_secret: clientSecret ?? "",
      scope: "openid vehicle_device_data",
      audience: apiBase,
    }),
    signal: AbortSignal.timeout(30000),
  });

  if (!tokenResponse.ok) {
    const body = await tokenResponse.text();
    throw new Error(
      `Tesla partner token request failed (${tokenResponse.status}): ${body}`,
    );
  }

  const partnerToken = (await tokenResponse.json()) as {
    access_token?: string;
  };
  if (!partnerToken.access_token) {
    throw new Error(
      "Tesla partner token response did not include access_token",
    );
  }

  console.log(`Registering partner domain ${domain} with Tesla Fleet API ...`);
  const registerResponse = await fetch(`${apiBase}/api/1/partner_accounts`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${partnerToken.access_token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ domain }),
    signal: AbortSignal.timeout(30000),
  });

  const registerBody = await registerResponse.text();
  if (!registerResponse.ok && registerResponse.status !== 409) {
    throw new Error(
      `Tesla partner registration failed (${registerResponse.status}): ${registerBody}`,
    );
  }

  console.log(
    registerResponse.status === 409
      ? `Partner domain ${domain} is already registered.`
      : `Partner domain ${domain} registered successfully.`,
  );
}

function extractAuthorizationCode(
  rawInput: string,
  expectedState: string,
): string {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    throw new Error("No callback URL or authorization code provided");
  }

  if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) {
    const parsed = new URL(trimmed);
    const error = parsed.searchParams.get("error");
    if (error) {
      throw new Error(`Tesla authorization returned error: ${error}`);
    }
    const returnedState = parsed.searchParams.get("state");
    if (returnedState !== expectedState) {
      throw new Error("OAuth state mismatch; rerun setup and try again");
    }
    const code = parsed.searchParams.get("code")?.trim();
    if (!code) {
      throw new Error("Callback URL did not include a code parameter");
    }
    return code;
  }

  return trimmed;
}

const publicKeyPem = await ensureKeyPair();
await verifyPublicKeyHosted(publicKeyPem);
await registerPartnerDomain();

const state = randomBytes(24).toString("base64url");
const authorizeUrl = new URL(TESLA_AUTH_URL);
authorizeUrl.searchParams.set("response_type", "code");
authorizeUrl.searchParams.set("client_id", clientId);
authorizeUrl.searchParams.set("redirect_uri", redirectUri);
authorizeUrl.searchParams.set("scope", TESLA_SCOPES);
authorizeUrl.searchParams.set("state", state);
authorizeUrl.searchParams.set("prompt_missing_scopes", "true");

console.log("\nOpen this URL in your browser to authorize your Tesla account:");
console.log(authorizeUrl.toString());
console.log(
  `\nAfter approving, Tesla will redirect to ${redirectUri} and display the authorization code.`,
);

const rl = createInterface({ input, output });
let pasted: string;
try {
  pasted = await rl.question(
    "\nPaste the full callback URL (or just the authorization code): ",
  );
} finally {
  rl.close();
}

const code = extractAuthorizationCode(pasted, state);

console.log("Exchanging authorization code for tokens ...");
const tokenResponse = await fetch(TESLA_TOKEN_URL, {
  method: "POST",
  headers: { "Content-Type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams({
    grant_type: "authorization_code",
    client_id: clientId,
    client_secret: clientSecret,
    code,
    redirect_uri: redirectUri,
    audience: apiBase,
  }),
  signal: AbortSignal.timeout(30000),
});

if (!tokenResponse.ok) {
  const body = await tokenResponse.text();
  throw new Error(
    `Tesla token exchange failed (${tokenResponse.status}): ${body}`,
  );
}

const tokens = (await tokenResponse.json()) as TeslaTokenResponse;
await saveTeslaTokens(tokens);

const vehiclesResponse = await teslaApi(
  clientId,
  "/api/1/vehicles",
  {},
  { apiBase },
);
if (vehiclesResponse.status < 200 || vehiclesResponse.status >= 300) {
  throw new Error(`Failed to list Tesla vehicles (${vehiclesResponse.status})`);
}

const vehicles = (
  (
    vehiclesResponse.data as {
      response?: { vin?: string; display_name?: string }[];
    }
  )?.response ?? []
).filter((item): item is { vin: string; display_name?: string } =>
  Boolean(item?.vin),
);

const configuredVin = TESLA_VIN?.trim();
const selectedVin =
  configuredVin || (vehicles.length === 1 ? vehicles[0]?.vin : undefined);

if (!selectedVin || !vehicles.some((item) => item.vin === selectedVin)) {
  const found = vehicles
    .map(
      (item) =>
        `${item.vin}${item.display_name ? ` (${item.display_name})` : ""}`,
    )
    .join(", ");
  throw new Error(
    `Could not select a Tesla vehicle. Found: ${found || "none"}. Set TESLA_VIN in .env and rerun setup.`,
  );
}

let env = await readFile(".env", "utf8");
for (const [key, value] of Object.entries({
  TESLA_VIN: selectedVin,
  TESLA_DOMAIN: domain,
  TESLA_FLEET_API_BASE: apiBase,
})) {
  const lines = env.split("\n").filter((line) => !line.startsWith(`${key}=`));
  env = `${lines.join("\n").trimEnd()}\n${key}=${value}\n`;
}
await writeFile(".env", env, { mode: 0o600 });
await chmod(".env", 0o600);

console.log(
  `Tesla Fleet API setup complete for VIN ${selectedVin}. Restart the home automation service.`,
);
