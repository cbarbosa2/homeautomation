import { timingSafeEqual } from "node:crypto";

const CONTROL_PATH_PATTERN = /^[A-Za-z0-9_-]+$/;

const RESERVED_TOP_LEVEL_SEGMENTS = new Set([
  "api",
  "metrics",
  "health",
  ".well-known",
  "favicon.png",
  "apple-touch-icon.png",
  "icon-192.png",
  "icon-512.png",
  "site.webmanifest",
]);

export function parseControlPath(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;

  const trimmed = raw.trim();
  if (trimmed === "") return undefined;

  const normalized = trimmed.replace(/^\/+|\/+$/g, "");
  if (
    !CONTROL_PATH_PATTERN.test(normalized) ||
    RESERVED_TOP_LEVEL_SEGMENTS.has(normalized)
  ) {
    throw new Error(
      "CONTROL_PATH must be a single non-reserved URL path segment using only letters, digits, hyphens, or underscores.",
    );
  }

  return normalized;
}

export function matchesControlPath(
  segment: string,
  configured: string,
): boolean {
  const candidate = Buffer.from(segment, "utf8");
  const expected = Buffer.from(configured, "utf8");
  if (candidate.length !== expected.length) return false;
  return timingSafeEqual(candidate, expected);
}
