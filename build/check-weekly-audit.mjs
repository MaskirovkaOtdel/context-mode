#!/usr/bin/env node
// build/check-weekly-audit.mjs: the weekly workflow's npm audit must audit a non-empty set.
// Usage: node build/check-weekly-audit.mjs  (run from the repo root; repoRoot = process.cwd()).
// This repo declares zero runtime dependencies: every package, including the ones esbuild
// bundles into the shipped server (the MCP SDK, zod, htmlparser2), is a devDependency.
// A weekly `npm audit --omit=dev` therefore audits zero packages and can never fail on a
// vulnerability in code that actually ships. This check reads package.json and every
// `npm audit` invocation in .github/workflows/weekly.yml, and fails when the audited set
// (declared packages minus the omitted classes) is empty, or when no audit step exists.
// Clean: prints "PASS check-weekly-audit ...", exit 0. Else one FAIL line per bad
// invocation, exit 1.
import { readFileSync } from "node:fs";
import path from "node:path";

const repoRoot = process.cwd();
const pkg = JSON.parse(readFileSync(path.join(repoRoot, "package.json"), "utf8"));
const runtimeCount = Object.keys(pkg.dependencies ?? {}).length;
const devCount = Object.keys(pkg.devDependencies ?? {}).length;

const weekly = readFileSync(path.join(repoRoot, ".github", "workflows", "weekly.yml"), "utf8");
const auditLines = weekly.split("\n").filter((l) => l.includes("npm audit"));

/** Omitted dependency classes in one npm audit invocation ("--omit=dev" or "--omit dev"). */
function omittedClasses(line) {
  const out = new Set();
  const tokens = line.split(/\s+/);
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].startsWith("--omit=")) out.add(tokens[i].slice("--omit=".length));
    else if (tokens[i] === "--omit" && tokens[i + 1]) out.add(tokens[i + 1]);
  }
  return out;
}

/** Declared packages an invocation actually audits: runtime unless prod omitted, dev unless dev omitted. */
function auditedCount(line) {
  const omit = omittedClasses(line);
  return (omit.has("prod") ? 0 : runtimeCount) + (omit.has("dev") ? 0 : devCount);
}

const hits = [];
if (auditLines.length === 0) {
  hits.push("FAIL check-weekly-audit: no npm audit step in .github/workflows/weekly.yml");
}
for (const line of auditLines) {
  if (auditedCount(line) === 0) {
    hits.push(
      `FAIL check-weekly-audit: "${line.trim()}" audits zero declared packages ` +
      `(package.json declares ${runtimeCount} runtime and ${devCount} dev dependencies)`,
    );
  }
}

if (hits.length) {
  console.log(hits.join("\n"));
  process.exit(1);
}
console.log(
  `PASS check-weekly-audit weekly npm audit covers ${runtimeCount + devCount} declared packages ` +
  `(${runtimeCount} runtime, ${devCount} dev)`,
);
