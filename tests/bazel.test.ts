// The Bazel HTTP remote cache (RFD0004), exercised by a real Bazel client against the real Worker
// in Miniflare, plus protocol edge cases with hand-built Remote Execution API messages.

import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { startWorker, type RunningWorker } from "./worker.js";

const TOKEN = "cc_bazel_test_token";
const DAY = 24 * 60 * 60 * 1000;
const auth = { authorization: `Bearer ${TOKEN}` };
const hasBazel = spawnSync("bazel", ["--version"]).status === 0;

const sha256 = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");

// ---- a tiny protobuf encoder for hand-built ActionResults ----------------------------------

function varint(n: number): number[] {
  const out: number[] = [];
  let v = n;
  while (v >= 0x80) {
    out.push((v & 0x7f) | 0x80);
    v = Math.floor(v / 128);
  }
  out.push(v);
  return out;
}
const len = (field: number, bytes: Uint8Array | number[]) => [...varint((field << 3) | 2), ...varint(bytes.length), ...bytes];
const str = (field: number, s: string) => len(field, [...new TextEncoder().encode(s)]);
const int = (field: number, n: number) => [...varint(field << 3), ...varint(n)];
const digestMsg = (hash: string, size: number) => [...str(1, hash), ...int(2, size)];
/** ActionResult { repeated OutputFile output_files = 2; } with OutputFile { path = 1; digest = 2; } */
const actionResult = (files: { path: string; hash: string; size: number }[]) =>
  new Uint8Array(files.flatMap((f) => len(2, [...str(1, f.path), ...len(2, digestMsg(f.hash, f.size))])));

function bazel(workspace: string, outputBase: string, args: string[]): Promise<{ status: number; output: string }> {
  return new Promise((done, fail) => {
    const child = spawn("bazel", [`--output_base=${outputBase}`, ...args], { cwd: workspace, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (d) => (output += d));
    child.stderr.on("data", (d) => (output += d));
    child.on("error", fail);
    child.on("close", (code) => done({ status: code ?? -1, output }));
  });
}

describe("Bazel remote cache", () => {
  let dir: string;
  let w: RunningWorker;
  const outputBases: string[] = [];

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "cc-bazel-"));
    w = await startWorker(dir, { token: TOKEN, retentionDays: 30, testClock: { graceMs: 60 * 60 * 1000 } });
  });

  afterAll(async () => {
    for (const ob of outputBases) await bazel(dir, ob, ["shutdown"]).catch(() => {});
    await w.mf.dispose();
    await rm(dir, { recursive: true, force: true });
  });

  test("rejects CAS uploads whose content does not match the digest", async () => {
    const res = await fetch(`${w.origin}/bazel/cas/${sha256("expected")}`, { method: "PUT", headers: auth, body: "something else" });
    expect(res.status).toBe(400);
    expect((await fetch(`${w.origin}/bazel/cas/${sha256("expected")}`, { headers: auth })).status).toBe(404);
  });

  test("an action result is only served while every output it references is stored", async () => {
    const output = "compiled output\n";
    const result = actionResult([{ path: "out.o", hash: sha256(output), size: output.length }]);
    const actionKey = sha256("action-1");

    const early = await fetch(`${w.origin}/bazel/ac/${actionKey}`, { method: "PUT", headers: auth, body: result });
    expect(early.status).toBe(409);
    expect((await fetch(`${w.origin}/bazel/ac/${actionKey}`, { headers: auth })).status).toBe(404);

    expect((await fetch(`${w.origin}/bazel/cas/${sha256(output)}`, { method: "PUT", headers: auth, body: output })).status).toBe(200);
    expect((await fetch(`${w.origin}/bazel/ac/${actionKey}`, { method: "PUT", headers: auth, body: result })).status).toBe(200);
    const hit = await fetch(`${w.origin}/bazel/ac/${actionKey}`, { headers: auth });
    expect(hit.status).toBe(200);
    expect(new Uint8Array(await hit.arrayBuffer())).toEqual(result);

    expect((await fetch(`${w.origin}/bazel/ac/${sha256("garbage")}`, { method: "PUT", headers: auth, body: new Uint8Array([0xff, 0xff]) })).status).toBe(400);
    expect((await fetch(`${w.origin}/bazel/ac/${actionKey}`)).status).toBe(401);
  });

  test.skipIf(!hasBazel)(
    "a real Bazel build hits the cache from a clean output base, until retention expires it",
    async () => {
      const ws = join(dir, "ws");
      await rm(ws, { recursive: true, force: true });
      await import("node:fs/promises").then((fs) => fs.mkdir(ws, { recursive: true }));
      await writeFile(join(ws, "MODULE.bazel"), 'module(name = "cc_bazel_test")\n');
      await writeFile(
        join(ws, "BUILD.bazel"),
        `genrule(name = "gen", outs = ["a.txt"], cmd = "echo generated-$$(( 6 * 7 )) > $@")
genrule(name = "combo", srcs = [":gen"], outs = ["b.txt"], cmd = "cat $(location :gen) > $@ && echo combined >> $@")
`,
      );
      const port = new URL(w.origin).port;
      const bearer = [`--remote_cache=http://127.0.0.1:${port}/bazel`, `--remote_header=Authorization=Bearer ${TOKEN}`];
      const build = async (label: string, cache: string[] = bearer) => {
        const ob = join(dir, `ob-${label}`);
        outputBases.push(ob);
        const res = await bazel(ws, ob, ["build", "//:combo", "--noshow_progress", "--remote_download_minimal", ...cache]);
        expect(res.status, res.output).toBe(0);
        return res.output;
      };

      // Cold: both genrules execute and upload their results.
      expect(await build("cold")).not.toMatch(/remote cache hit/);
      // A fresh output base has no local state: both actions come from the remote cache. This
      // run authenticates with credentials in the URL, which Bazel sends as Basic auth.
      const warm = await build("warm", [`--remote_cache=http://bazel:${TOKEN}@127.0.0.1:${port}/bazel`]);
      expect(warm).toMatch(/2 remote cache hit/);

      const before = (await (await fetch(`${w.apiUrl}/stats`, { headers: auth })).json()) as {
        tools: { tool: string; roots: number; hits7d: number }[];
      };
      // Two hits from this build, one from the hand-built action result above (same instance).
      expect(before.tools.find((t) => t.tool === "bazel")).toMatchObject({ hits7d: 3 });

      // 31 days later every action is past retention; collection removes them and their outputs.
      const clock = await fetch(`${w.apiUrl}/admin/clock`, {
        method: "POST",
        headers: { ...auth, "x-cloudcache-request": "1" },
        body: JSON.stringify({ advanceMs: 31 * DAY }),
      });
      expect(clock.status).toBe(200);
      const run = (await (
        await fetch(`${w.apiUrl}/admin/collect`, { method: "POST", headers: { ...auth, "x-cloudcache-request": "1" } })
      ).json()) as { rootsExpired: number; blobsDeleted: number };
      expect(run.rootsExpired).toBeGreaterThanOrEqual(2);
      expect(run.blobsDeleted).toBeGreaterThanOrEqual(2);

      // The next clean build executes again instead of reading a result whose outputs are gone.
      expect(await build("expired")).not.toMatch(/remote cache hit/);
    },
    300_000,
  );
});
