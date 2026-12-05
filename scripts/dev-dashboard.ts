// Starts the real Worker in Miniflare with a few seeded trees and Bazel actions, for working on
// the dashboard: `node scripts/dev-dashboard.ts`, then open the printed URL (token: dev).

import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { startWorker } from "../tests/worker.ts";

const ROOT = resolve(import.meta.dirname, "..");
const BIN = resolve(ROOT, "target/release/cloudcache");
const TOKEN = "dev";
const dir = mkdtempSync(join(tmpdir(), "cc-dev-"));
const w = await startWorker(dir, { token: TOKEN, maxStorageGb: 0.001 });
const auth = { authorization: `Bearer ${TOKEN}` };

const trees: [string, number][] = [
  ["pnpm-macos-aarch64-3f2a9c1d0b7e4a51", 6],
  ["pnpm-macos-aarch64-81c0e5f2aa93d7c4", 4],
  ["bun-linux-x86_64-0c9d1e2f3a4b5c6d", 3],
  ["uv-macos-aarch64-5e6f7a8b9c0d1e2f", 2],
];
const shared = "export const shared = 'react@19.2.0';\n".repeat(200);
for (const [name, packages] of trees) {
  const src = join(dir, name);
  mkdirSync(join(src, "react"), { recursive: true });
  writeFileSync(join(src, "react", "index.js"), shared);
  for (let i = 0; i < packages; i++) {
    mkdirSync(join(src, `pkg-${i}`), { recursive: true });
    writeFileSync(join(src, `pkg-${i}`, "index.js"), randomBytes(20_000 * (i + 1)));
  }
  execFileSync(BIN, ["ingest", src, "--store", join(dir, "store"), "--manifest", join(dir, `${name}.ccfs`)], { stdio: "ignore" });
  execFileSync(BIN, ["push", "--manifest", join(dir, `${name}.ccfs`), "--store", join(dir, "store"), "--remote", w.apiUrl, "--name", name], {
    stdio: "ignore",
    env: { ...process.env, CLOUDCACHE_TOKEN: TOKEN },
  });
}
for (const [name] of trees.slice(0, 3)) await fetch(`${w.apiUrl}/m/${name}`, { method: "HEAD", headers: auth });
await fetch(`${w.apiUrl}/m/npm-macos-aarch64-ffffffffffffffff`, { method: "HEAD", headers: auth });

for (let i = 0; i < 5; i++) {
  const out = randomBytes(4096);
  const hash = createHash("sha256").update(out).digest("hex");
  await fetch(`${w.origin}/bazel/cas/${hash}`, { method: "PUT", headers: auth, body: out });
}

console.log(`dashboard: ${w.origin}/  (any username, password "${TOKEN}")`);
