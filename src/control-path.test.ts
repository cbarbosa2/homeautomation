import { test } from "node:test";
import { equal, throws } from "node:assert/strict";
import { matchesControlPath, parseControlPath } from "./control-path.ts";

test("parseControlPath returns undefined for missing or blank values", () => {
  equal(parseControlPath(undefined), undefined);
  equal(parseControlPath(""), undefined);
  equal(parseControlPath("   "), undefined);
});

test("parseControlPath normalizes valid single-segment paths", () => {
  equal(parseControlPath("secret-path_123"), "secret-path_123");
  equal(parseControlPath("  /secret-path_123/  "), "secret-path_123");
  equal(parseControlPath("/abc"), "abc");
});

test("parseControlPath rejects invalid or reserved values", () => {
  for (const invalid of [
    "/",
    "a/b",
    "has space",
    "bad?query",
    "bad#hash",
    "bad.ext",
    "api",
    "metrics",
    "health",
    ".well-known",
    "site.webmanifest",
    "favicon.png",
  ]) {
    throws(() => parseControlPath(invalid), /CONTROL_PATH/);
  }
});

test("matchesControlPath compares segments accurately", () => {
  equal(matchesControlPath("secret-42", "secret-42"), true);
  equal(matchesControlPath("secret-43", "secret-42"), false);
  equal(matchesControlPath("secret", "secret-42"), false);
  equal(matchesControlPath("", "secret-42"), false);
});
