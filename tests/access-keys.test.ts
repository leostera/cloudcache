// Fetching the Access team's keys: every request in Access mode waits on it, so concurrent requests
// share one fetch, a failed refresh keeps verifying with the keys already cached, and no keys at
// all is a distinct failure (503) rather than a 500 or a silent 401.

import { describe, expect, test } from "vitest";
import { AccessKeysUnavailable, verifyAccessJwt, type FetchLike } from "../packages/cloudcache-cli/src/server/access.js";
import { accessIssuer } from "./access-issuer.js";

const HOUR = 60 * 60 * 1000;

function certsServer(jwks: object) {
  let calls = 0;
  let failing = false;
  const fetchFn: FetchLike = async (_url, init) => {
    calls++;
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    if (failing) throw new Error("connect timeout");
    return Response.json(jwks);
  };
  return {
    fetchFn,
    calls: () => calls,
    fail: (on: boolean) => {
      failing = on;
    },
  };
}

describe("Access key fetching", () => {
  test("concurrent requests share one fetch of the keys", async () => {
    const issuer = accessIssuer("shared.cloudflareaccess.com");
    const certs = certsServer(issuer.jwks);
    const config = { teamDomain: issuer.teamDomain, aud: issuer.aud };
    const results = await Promise.all(Array.from({ length: 20 }, () => verifyAccessJwt(issuer.token(), config, certs.fetchFn)));
    expect(results.every((r) => r?.email === "dev@example.com")).toBe(true);
    expect(certs.calls()).toBe(1);
  });

  test("a failed refresh keeps verifying with the cached keys, and backs off", async () => {
    const issuer = accessIssuer("flaky.cloudflareaccess.com");
    const certs = certsServer(issuer.jwks);
    const config = { teamDomain: issuer.teamDomain, aud: issuer.aud };
    const start = Date.now();
    expect(await verifyAccessJwt(issuer.token(), config, certs.fetchFn, start)).not.toBeNull();

    certs.fail(true);
    const later = start + 2 * HOUR;
    const at = (ms: number) => issuer.token({ nbf: Math.floor(ms / 1000), exp: Math.floor(ms / 1000) + 600 });
    expect(await verifyAccessJwt(at(later), config, certs.fetchFn, later)).not.toBeNull();
    expect(certs.calls()).toBe(2);
    // Within the back-off, requests don't retry the fetch.
    expect(await verifyAccessJwt(at(later), config, certs.fetchFn, later + 1000)).not.toBeNull();
    expect(certs.calls()).toBe(2);
  });

  test("a token whose segments are JSON but not objects is refused, not a crash", async () => {
    const issuer = accessIssuer("garbage.cloudflareaccess.com");
    const certs = certsServer(issuer.jwks);
    const config = { teamDomain: issuer.teamDomain, aud: issuer.aud };
    const b64 = (v: string) => Buffer.from(v).toString("base64url");
    for (const segment of ["null", "42", "[]", '"x"']) {
      expect(await verifyAccessJwt(`${b64(segment)}.${b64(segment)}.AAAA`, config, certs.fetchFn)).toBeNull();
    }
  });

  test("failed refresh on unknown kid or after TTL backs off instead of hammering certs", async () => {
    const issuer = accessIssuer("backoff-storm.cloudflareaccess.com");
    const certs = certsServer(issuer.jwks);
    const config = { teamDomain: issuer.teamDomain, aud: issuer.aud };
    const start = Date.now();
    const at = (ms: number, kid?: string) => {
      const tok = issuer.token({ nbf: Math.floor(ms / 1000), exp: Math.floor(ms / 1000) + 600 });
      if (kid === undefined) return tok;
      const parts = tok.split(".");
      const hdr = Buffer.from(JSON.stringify({ alg: "RS256", kid })).toString("base64url");
      return `${hdr}.${parts[1]}.${parts[2]}`;
    };

    expect(await verifyAccessJwt(at(start), config, certs.fetchFn, start)).not.toBeNull();
    expect(certs.calls()).toBe(1);

    certs.fail(true);
    // Case A: Unknown kid after REFETCH_MIN_MS while still within KEYS_TTL_MS triggers one
    // failed fetch and must back off for REFETCH_MIN_MS on subsequent unknown-kid requests.
    const t1 = start + 35_000;
    expect(await verifyAccessJwt(at(t1, "unknown-1"), config, certs.fetchFn, t1)).toBeNull();
    expect(certs.calls()).toBe(2);
    expect(await verifyAccessJwt(at(t1 + 1000, "unknown-2"), config, certs.fetchFn, t1 + 1000)).toBeNull();
    expect(certs.calls()).toBe(2);

    // Case B: After KEYS_TTL_MS expires, an unknown kid must NOT trigger two fetches in the
    // same request or bypass backoff on the next request.
    const t2 = start + 2 * HOUR;
    expect(await verifyAccessJwt(at(t2, "unknown-3"), config, certs.fetchFn, t2)).toBeNull();
    expect(certs.calls()).toBe(3);
    expect(await verifyAccessJwt(at(t2 + 1000, "unknown-4"), config, certs.fetchFn, t2 + 1000)).toBeNull();
    expect(certs.calls()).toBe(3);
  });

  test("an empty JWKS response does not wipe valid cached keys", async () => {
    const issuer = accessIssuer("empty-jwks.cloudflareaccess.com");
    let returnEmpty = false;
    const fetchFn: FetchLike = async () => Response.json(returnEmpty ? { keys: [] } : issuer.jwks);
    const config = { teamDomain: issuer.teamDomain, aud: issuer.aud };
    const start = Date.now();
    const at = (ms: number) => issuer.token({ nbf: Math.floor(ms / 1000), exp: Math.floor(ms / 1000) + 600 });

    expect(await verifyAccessJwt(at(start), config, fetchFn, start)).not.toBeNull();
    returnEmpty = true;
    const later = start + 2 * HOUR;
    expect(await verifyAccessJwt(at(later), config, fetchFn, later)).not.toBeNull();
  });

  test("no keys at all is AccessKeysUnavailable, not an unauthorized token", async () => {
    const issuer = accessIssuer("down.cloudflareaccess.com");
    const certs = certsServer(issuer.jwks);
    certs.fail(true);
    const config = { teamDomain: issuer.teamDomain, aud: issuer.aud };
    await expect(verifyAccessJwt(issuer.token(), config, certs.fetchFn)).rejects.toBeInstanceOf(AccessKeysUnavailable);
  });
});
