// End-to-end tests of the usage ledger (RFD0003): publish checks, retention, the grace window,
// the storage budget, indexing a pre-existing bucket, and the dashboard. They drive the real
// Worker and ledger Durable Object in Miniflare and the real Rust `cloudcache` binary.

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { startWorker, type RunningWorker, type WorkerOptions } from "./worker.js";

const ROOT = resolve(import.meta.dirname, "..");
const BIN = resolve(ROOT, "target/release/cloudcache");
const TOKEN = "cc_ledger_test_token";
const DAY = 24 * 60 * 60 * 1000;
const auth = { authorization: `Bearer ${TOKEN}` };

type Stats = {
  complete: boolean;
  trees: { name: string; tool: string; blobs: number; hits: number; exclusiveBytes: number }[];
  tools: { tool: string; roots: number; hits7d: number; misses7d: number }[];
  unreferenced: { count: number };
};

function run(args: string[], env: Record<string, string> = {}): Promise<{ status: number; stdout: string; stderr: string }> {
  return new Promise((done, fail) => {
    const child = spawn(BIN, args, { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", fail);
    child.on("close", (code) => done({ status: code ?? -1, stdout, stderr }));
  });
}

async function blobHashes(store: string): Promise<Set<string>> {
  const out = new Set<string>();
  if (!existsSync(store)) return out;
  for (const a of await readdir(store)) {
    for (const b of await readdir(join(store, a))) {
      for (const f of await readdir(join(store, a, b))) if (/^[0-9a-f]{64}$/.test(f)) out.add(f);
    }
  }
  return out;
}

/** Writes a tree of packages (`name -> file contents`), ingests it, and returns its blobs. */
async function makeTree(dir: string, label: string, packages: Record<string, string | Buffer>) {
  const src = join(dir, `${label}-src`);
  for (const [pkg, contents] of Object.entries(packages)) {
    await mkdir(join(src, pkg), { recursive: true });
    await writeFile(join(src, pkg, "index.js"), contents);
  }
  const store = join(dir, `${label}-store`);
  const manifest = join(dir, `${label}.ccfs`);
  const ingest = await run(["ingest", src, "--store", store, "--manifest", manifest]);
  expect(ingest.status, ingest.stderr).toBe(0);
  return { store, manifest, blobs: await blobHashes(store) };
}

async function push(w: RunningWorker, tree: { store: string; manifest: string }, name: string) {
  const res = await run(["push", "--manifest", tree.manifest, "--store", tree.store, "--remote", w.apiUrl, "--name", name], {
    CLOUDCACHE_TOKEN: TOKEN,
  });
  expect(res.status, res.stderr).toBe(0);
}

async function stats(w: RunningWorker): Promise<Stats> {
  const res = await fetch(`${w.apiUrl}/stats`, { headers: auth });
  expect(res.status).toBe(200);
  return (await res.json()) as Stats;
}

async function collect(w: RunningWorker) {
  const res = await fetch(`${w.apiUrl}/admin/collect`, { method: "POST", headers: { ...auth, "x-cloudcache-request": "1" } });
  expect(res.status, await res.clone().text()).toBe(200);
  return (await res.json()) as { rootsExpired: number; blobsDeleted: number; bytesFreed: number };
}

async function advance(w: RunningWorker, ms: number) {
  const res = await fetch(`${w.apiUrl}/admin/clock`, {
    method: "POST",
    headers: { ...auth, "x-cloudcache-request": "1", "content-type": "application/json" },
    body: JSON.stringify({ advanceMs: ms }),
  });
  expect(res.status).toBe(200);
}

const status = async (url: string, init: RequestInit = {}) => (await fetch(url, { headers: auth, ...init })).status;

let cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const f of cleanup.reverse()) await f();
  cleanup = [];
});

async function setup(opts: Omit<WorkerOptions, "token"> = {}) {
  const dir = await mkdtemp(join(tmpdir(), "cc-ledger-"));
  const w = await startWorker(dir, { token: TOKEN, testClock: { graceMs: 60 * 60 * 1000 }, ...opts });
  cleanup.push(async () => {
    await w.mf.dispose();
    await rm(dir, { recursive: true, force: true });
  });
  return { dir, w };
}

describe("usage ledger", () => {
  test("publish is rejected while a referenced blob is missing, and the tree stays a miss", async () => {
    const { dir, w } = await setup();
    const tree = await makeTree(dir, "t", { left: "export const left = 1;\n", right: "export const right = 2;\n" });
    const [first] = [...tree.blobs];
    const body = await readFile(join(tree.store, first!.slice(0, 2), first!.slice(2, 4), first!));
    expect(await status(`${w.apiUrl}/b/${first}`, { method: "PUT", body })).toBe(200);

    const publish = await fetch(`${w.apiUrl}/m/pnpm-partial`, { method: "PUT", headers: auth, body: await readFile(tree.manifest) });
    expect(publish.status).toBe(409);
    const { missing } = (await publish.json()) as { missing: string[] };
    expect(missing).toEqual([...tree.blobs].filter((h) => h !== first));
    // The ledger never committed the tree, and the rejected object does not linger in R2.
    expect(await status(`${w.apiUrl}/m/pnpm-partial`, { method: "HEAD" })).toBe(404);
    expect(await (await w.mf.getR2Bucket("BUCKET")).head("m/pnpm-partial")).toBeNull();

    expect(await status(`${w.apiUrl}/m/pnpm-garbage`, { method: "PUT", body: "not a manifest" })).toBe(400);
  });

  test("an unused tree expires, its exclusive blobs are deleted, and shared blobs keep serving", async () => {
    const { dir, w } = await setup({ retentionDays: 30 });
    const shared = "export const shared = 'kept';\n";
    const a = await makeTree(dir, "a", { shared, aonly: "export const a = 'only in a';\n" });
    const b = await makeTree(dir, "b", { shared, bonly: "export const b = 'only in b';\n" });
    const aOnly = [...a.blobs].filter((h) => !b.blobs.has(h));
    const sharedBlobs = [...a.blobs].filter((h) => b.blobs.has(h));
    expect(aOnly).toHaveLength(1);
    expect(sharedBlobs).toHaveLength(1);

    await push(w, a, "pnpm-tree-a");
    await push(w, b, "pnpm-tree-b");
    expect((await stats(w)).trees.map((t) => t.name).sort((a, b) => a.localeCompare(b))).toEqual(["pnpm-tree-a", "pnpm-tree-b"]);

    // B is used on day 20; A is never used again. On day 35 only A is past 30 days.
    await advance(w, 20 * DAY);
    expect(await status(`${w.apiUrl}/m/pnpm-tree-b`, { method: "HEAD" })).toBe(200);
    await advance(w, 15 * DAY);

    const runResult = await collect(w);
    expect(runResult.rootsExpired).toBe(1);
    expect(runResult.blobsDeleted).toBe(1);

    expect(await status(`${w.apiUrl}/m/pnpm-tree-a`, { method: "HEAD" })).toBe(404);
    expect(await status(`${w.apiUrl}/b/${aOnly[0]}`, { method: "HEAD" })).toBe(404);
    expect(await status(`${w.apiUrl}/b/${sharedBlobs[0]}`, { method: "HEAD" })).toBe(200);

    // B still mounts and reads end to end from a cold cache.
    const mnt = join(dir, "mnt");
    const read = await run(
      ["run", "--manifest-name", "pnpm-tree-b", "--cache", join(dir, "cold"), "--remote", w.apiUrl, "--mount", mnt, "--", "cat", join(mnt, "shared/index.js")],
      { CLOUDCACHE_TOKEN: TOKEN },
    );
    expect(read.status, read.stderr).toBe(0);
    expect(read.stdout).toBe(shared);

    // /has now reports A's exclusive blob missing, so pushing A again re-uploads it.
    const has = await fetch(`${w.apiUrl}/has`, { method: "POST", headers: auth, body: JSON.stringify(aOnly) });
    expect(((await has.json()) as { missing: string[] }).missing).toEqual(aOnly);
    await push(w, a, "pnpm-tree-a");
    expect(await status(`${w.apiUrl}/m/pnpm-tree-a`, { method: "HEAD" })).toBe(200);
    expect(await status(`${w.apiUrl}/b/${aOnly[0]}`, { method: "HEAD" })).toBe(200);
  });

  test("unreferenced blobs survive the grace window, then are collected", async () => {
    const { dir, w } = await setup();
    const tree = await makeTree(dir, "g", { lonely: "export const lonely = true;\n" });
    const [hash] = [...tree.blobs];
    const body = await readFile(join(tree.store, hash!.slice(0, 2), hash!.slice(2, 4), hash!));
    expect(await status(`${w.apiUrl}/b/${hash}`, { method: "PUT", body })).toBe(200);

    expect((await collect(w)).blobsDeleted).toBe(0);
    expect(await status(`${w.apiUrl}/b/${hash}`, { method: "HEAD" })).toBe(200);

    await advance(w, 2 * 60 * 60 * 1000);
    expect((await collect(w)).blobsDeleted).toBe(1);
    expect(await status(`${w.apiUrl}/b/${hash}`, { method: "HEAD" })).toBe(404);
    expect((await stats(w)).unreferenced.count).toBe(0);
  });

  test("the storage budget expires least recently used trees until the bucket fits", async () => {
    // Two trees of 64 KiB of incompressible data each; the budget fits one.
    const { dir, w } = await setup({ maxStorageGb: (96 * 1024) / 1024 ** 3 });
    const old = await makeTree(dir, "old", { data: randomBytes(64 * 1024) });
    const recent = await makeTree(dir, "recent", { data: randomBytes(64 * 1024) });
    await push(w, old, "pnpm-old");
    await advance(w, 60 * 1000);
    await push(w, recent, "pnpm-recent");
    await advance(w, 2 * DAY);

    const result = await collect(w);
    expect(result.rootsExpired).toBe(1);
    expect(await status(`${w.apiUrl}/m/pnpm-old`, { method: "HEAD" })).toBe(404);
    expect(await status(`${w.apiUrl}/m/pnpm-recent`, { method: "HEAD" })).toBe(200);
  });

  test("the storage budget never expires a tree used within the last day, such as a mounted one", async () => {
    // specs/mount-retention.spock: a daemon's heartbeat keeps its tree inside the protection window.
    const { dir, w } = await setup({ maxStorageGb: (96 * 1024) / 1024 ** 3 });
    const mounted = await makeTree(dir, "mounted", { data: randomBytes(64 * 1024) });
    const idle = await makeTree(dir, "idle", { data: randomBytes(64 * 1024) });
    await push(w, mounted, "pnpm-mounted");
    await push(w, idle, "pnpm-idle");
    await advance(w, 2 * DAY);
    // The heartbeat: the older tree is now the most recently used.
    expect(await status(`${w.apiUrl}/m/pnpm-mounted`, { method: "HEAD" })).toBe(200);
    await advance(w, 6 * 60 * 60 * 1000);

    expect((await collect(w)).rootsExpired).toBe(1);
    expect(await status(`${w.apiUrl}/m/pnpm-idle`, { method: "HEAD" })).toBe(404);

    // Over budget with only protected trees left: nothing more expires.
    const again = await makeTree(dir, "again", { data: randomBytes(64 * 1024) });
    await push(w, again, "pnpm-again");
    expect((await collect(w)).rootsExpired).toBe(0);
    expect(await status(`${w.apiUrl}/m/pnpm-mounted`, { method: "HEAD" })).toBe(200);
    expect(await status(`${w.apiUrl}/m/pnpm-again`, { method: "HEAD" })).toBe(200);
  });

  test("a root is served only as the object its references were parsed from", async () => {
    // specs/root-publish-race.spock: another publisher's put lands after this commit, and its own
    // commit has not happened (or was rejected). Its manifest must not be served under our refs.
    const { dir, w } = await setup();
    const ours = await makeTree(dir, "ours", { ours: "export const ours = 1;\n" });
    const theirs = await makeTree(dir, "theirs", { theirs: "export const theirs = 2;\n" });
    await push(w, ours, "pnpm-raced");
    expect(await status(`${w.apiUrl}/m/pnpm-raced`, { method: "HEAD" })).toBe(200);

    const bucket = await w.mf.getR2Bucket("BUCKET");
    await bucket.put("m/pnpm-raced", await readFile(theirs.manifest));
    expect(await status(`${w.apiUrl}/m/pnpm-raced`, { method: "HEAD" })).toBe(404);
    expect(await status(`${w.apiUrl}/m/pnpm-raced`)).toBe(404);

    // The next publish binds the root to its own object again.
    await push(w, ours, "pnpm-raced");
    expect(await status(`${w.apiUrl}/m/pnpm-raced`)).toBe(200);
  });

  test("a bucket that predates the ledger is indexed, and serves meanwhile", async () => {
    const { dir, w } = await setup();
    const tree = await makeTree(dir, "pre", { legacy: "export const legacy = 1;\n", other: "export const other = 2;\n" });
    // Write objects straight to R2, as an instance deployed before the ledger existed would have.
    const bucket = await w.mf.getR2Bucket("BUCKET");
    for (const hash of tree.blobs) {
      await bucket.put(`b/${hash}`, await readFile(join(tree.store, hash.slice(0, 2), hash.slice(2, 4), hash)));
    }
    await bucket.put("m/pnpm-legacy", await readFile(tree.manifest));

    expect(await status(`${w.apiUrl}/m/pnpm-legacy`, { method: "HEAD" })).toBe(200);
    await collect(w); // finishes indexing first
    const s = await stats(w);
    expect(s.complete).toBe(true);
    expect(s.trees).toEqual([expect.objectContaining({ name: "pnpm-legacy", tool: "pnpm", blobs: tree.blobs.size })]);
  });

  test("the dashboard renders usage behind auth and serves its bundle", async () => {
    const { dir, w } = await setup();
    const tree = await makeTree(dir, "d", { dash: "export const dash = 1;\n" });
    await push(w, tree, "bun-macos-aarch64-0123456789abcdef");
    expect(await status(`${w.apiUrl}/m/bun-macos-aarch64-0123456789abcdef`, { method: "HEAD" })).toBe(200);
    expect(await status(`${w.apiUrl}/m/bun-macos-aarch64-ffffffffffffffff`, { method: "HEAD" })).toBe(404);

    const anonymous = await fetch(`${w.origin}/`);
    expect(anonymous.status).toBe(401);
    expect(anonymous.headers.get("www-authenticate")).toBe('Basic realm="cloudcache"');

    const page = await fetch(`${w.origin}/`, { headers: { authorization: `Basic ${btoa(`anyone:${TOKEN}`)}` } });
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain("bun-macos-aarch64-0123456789abcdef");
    expect(html).toContain('data-slot="tabs-list"');
    for (const asset of html.matchAll(/\/_ui\/app-[0-9a-f]{12}\.(js|css)/g)) {
      const res = await fetch(`${w.origin}${asset[0]}`);
      expect(res.status).toBe(200);
      expect((await res.text()).length).toBeGreaterThan(1000);
    }

    const s = await stats(w);
    expect(s.tools).toEqual([expect.objectContaining({ tool: "bun", roots: 1, hits7d: 1, misses7d: 1 })]);
  });
});
