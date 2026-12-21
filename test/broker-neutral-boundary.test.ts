import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

/**
 * Nothing in src/ may import Node-only modules or any external/broker
 * package. The library must stay SES/JSC-safe and broker-neutral.
 */
const SRC = join(dirname(fileURLToPath(import.meta.url)), "../src");

const IMPORT_RE = /(?:from|import)\s+["']([^"']+)["']/g;
const REQUIRE_RE = /require\s*\(\s*["']([^"']+)["']\s*\)/g;

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      out.push(...walk(path));
      continue;
    }
    if (name.endsWith(".ts")) out.push(path);
  }
  return out;
}

function isRelative(specifier: string): boolean {
  return specifier.startsWith("./") || specifier.startsWith("../");
}

function isForbidden(specifier: string): boolean {
  if (specifier.startsWith("node:")) return true;
  if (specifier === "fs" || specifier.startsWith("fs/")) return true;
  if (specifier === "path" || specifier.startsWith("path/")) return true;
  if (specifier === "crypto" || specifier.startsWith("crypto/")) return true;
  if (!isRelative(specifier)) return true;
  return /(?:^|\/)(?:schwab|tape|desk-book|host-entry|oauth-bridge)(?:\/|$)/.test(specifier);
}

describe("broker-neutral boundary", () => {
  it("src/ imports only relative modules and never node:* or a broker package", () => {
    const files = walk(SRC);
    assert.ok(files.length > 20, "expected the broker-neutral module set");
    const leaks: string[] = [];
    for (const file of files) {
      const text = readFileSync(file, "utf8");
      for (const match of [...text.matchAll(IMPORT_RE), ...text.matchAll(REQUIRE_RE)]) {
        const specifier = match[1] ?? "";
        if (isForbidden(specifier)) leaks.push(`${relative(SRC, file)} imports ${specifier}`);
      }
    }
    assert.deepEqual(leaks, []);
  });

  it("includes the P&L modules, resolutions, digest, quote book, and settlement books", () => {
    const rels = walk(SRC).map((path) => relative(SRC, path)).sort();
    for (const needed of [
      "digest.ts",
      "quote-book.ts",
      "resolutions.ts",
      "pnl/inputs.ts",
      "pnl/pnl-report.ts",
      "pnl/session-close-book.ts",
      "pnl/lot-assignment.ts",
      "pnl/api.ts",
    ]) {
      assert.ok(rels.includes(needed), `missing broker-neutral module ${needed}`);
    }
    assert.equal(
      rels.some((rel) => /(?:^|\/)(?:schwab|tape|oauth-bridge)\//.test(rel) || rel === "desk-book.ts" || rel === "host-entry.ts"),
      false,
    );
  });
});
