// Cloudflare Access mode: the Worker verifies the Access JWT itself, so reaching it without going
// through Access (or with a token for another application) gets nothing.

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { accessIssuer } from "./access-issuer.js";
import { startWorker, type RunningWorker } from "./worker.js";

const issuer = accessIssuer();
let w: RunningWorker;
let dir: string;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "cc-access-"));
  w = await startWorker(dir, { access: issuer });
});

afterAll(async () => {
  await w.mf.dispose();
  await rm(dir, { recursive: true, force: true });
});

const has = (headers: Record<string, string>) =>
  fetch(`${w.apiUrl}/has`, { method: "POST", headers, body: JSON.stringify(["a".repeat(64)]) });
const withToken = (token: string) => has({ "cf-access-jwt-assertion": token });

describe("Cloudflare Access mode", () => {
  test("accepts a signed token for this application, from a person or a service token", async () => {
    expect((await withToken(issuer.token())).status).toBe(200);
    expect((await withToken(issuer.token({ email: undefined, common_name: "ci.access" }))).status).toBe(200);
    // The dashboard and the Bazel cache use the same check.
    expect((await fetch(`${w.origin}/`, { headers: { "cf-access-jwt-assertion": issuer.token() } })).status).toBe(200);
    expect((await fetch(`${w.origin}/bazel/ac/${"b".repeat(64)}`, { headers: { "cf-access-jwt-assertion": issuer.token() } })).status).toBe(404);
  });

  test("refuses requests that did not come through Access", async () => {
    expect((await has({})).status).toBe(401);
    // Identity headers alone are trivially forged.
    expect((await has({ "cf-access-authenticated-user-email": "dev@example.com" })).status).toBe(401);
    expect((await withToken("eyJ.mock.jwt")).status).toBe(401);
    expect((await fetch(`${w.origin}/`)).status).toBe(401);
    expect((await fetch(`${w.origin}/bazel/ac/${"b".repeat(64)}`)).status).toBe(401);
  });

  test("refuses tokens with the wrong signer, audience, issuer, or validity window", async () => {
    const now = Math.floor(Date.now() / 1000);
    const other = accessIssuer();
    expect((await withToken(other.token())).status).toBe(401); // same claims, different key
    expect((await withToken(accessIssuer(issuer.teamDomain, "rotated").token())).status).toBe(401); // unknown kid
    expect((await withToken(issuer.token({ aud: ["f".repeat(64)] }))).status).toBe(401);
    expect((await withToken(issuer.token({ iss: "https://evil.cloudflareaccess.com" }))).status).toBe(401);
    expect((await withToken(issuer.token({ exp: now - 3600 }))).status).toBe(401);
    expect((await withToken(issuer.token({ nbf: now + 3600 }))).status).toBe(401);
    expect((await withToken(issuer.token({}, { alg: "none" }))).status).toBe(401);
    const [head = "", body = "", signature = ""] = issuer.token().split(".");
    const claims: unknown = JSON.parse(Buffer.from(body, "base64url").toString());
    const tampered = Buffer.from(JSON.stringify({ ...Object(claims), email: "root@example.com" })).toString("base64url");
    expect((await withToken(`${head}.${tampered}.${signature}`)).status).toBe(401);
  });

  test("fails closed when Access mode is missing its settings", async () => {
    const bare = await startWorker(dir, { authMode: "access" });
    try {
      const res = await fetch(`${bare.apiUrl}/has`, { method: "POST", headers: { "cf-access-jwt-assertion": issuer.token() }, body: "[]" });
      expect(res.status).toBe(503);
      expect((await fetch(`${bare.apiUrl}/health`)).status).toBe(200);
    } finally {
      await bare.mf.dispose();
    }
  });
});
