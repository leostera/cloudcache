// Verifies the Cloudflare Access JWT (`Cf-Access-Jwt-Assertion`) that Access adds to every request
// it lets through, for browsers and service tokens alike. Presence of the header proves nothing on
// its own: anyone who reaches the Worker another way can send it. A request is authorized only if
// the token is signed by the team's Access keys, names this application's AUD tag, comes from the
// team's issuer, and is within its validity window.

import { logWarn } from "./log.js";

export type AccessConfig = Readonly<{
  /** The Zero Trust team domain, e.g. `example.cloudflareaccess.com`. */
  teamDomain: string;
  /** The Access application's Application Audience (AUD) tag. */
  aud: string;
}>;

/** Who Access let through: a person's email, or a service token's client ID. */
export type AccessIdentity = Readonly<{ email?: string; serviceToken?: string }>;

export type FetchLike = (url: string, init?: { signal?: AbortSignal }) => Promise<Response>;

export const TEAM_DOMAIN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.cloudflareaccess\.com$/;
export const AUD_TAG = /^[0-9a-f]{64}$/;

/** Access tokens are short-lived; allow for clock skew between the edge and the Worker. */
const CLOCK_SKEW_S = 60;
const KEYS_TTL_MS = 60 * 60 * 1000;
/** An unknown key ID refetches the keys (Access rotates them), at most this often. */
const REFETCH_MIN_MS = 30 * 1000;
/** Every request waits on a key fetch, so it may not hang. */
const FETCH_TIMEOUT_MS = 5 * 1000;

type KeySet = { keys: Map<string, CryptoKey>; fetchedAt: number; lastAttemptAt: number };
const keySets = new Map<string, KeySet>();
/** One key fetch per team at a time; concurrent requests share it. */
const inFlight = new Map<string, Promise<KeySet>>();

/** The team's keys could not be fetched and none were cached: authorization cannot be decided. */
export class AccessKeysUnavailable extends Error {}

/** The fields of a JSON object; anything else (null, arrays, numbers) is not one. */
function objectFields(value: unknown): Map<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return new Map(Object.entries(value));
}

function base64UrlBytes(part: string): Uint8Array<ArrayBuffer> {
  const padded = part.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(part.length / 4) * 4, "=");
  return Uint8Array.from(atob(padded), (ch) => ch.charCodeAt(0));
}

/** A token segment's JSON object, or null when it is not base64url JSON of an object. */
function base64UrlObject(part: string): Map<string, unknown> | null {
  try {
    return objectFields(JSON.parse(new TextDecoder().decode(base64UrlBytes(part))));
  } catch {
    return null;
  }
}

/** An RSA signing key from a JWKS entry, or null for any other kind of entry. */
function rsaJwk(entry: unknown): { kid: string; jwk: JsonWebKey } | null {
  const fields = objectFields(entry);
  const kid = fields?.get("kid");
  const n = fields?.get("n");
  const e = fields?.get("e");
  if (fields?.get("kty") !== "RSA" || typeof kid !== "string" || typeof n !== "string" || typeof e !== "string") return null;
  return { kid, jwk: { kty: "RSA", n, e } };
}

async function fetchKeys(teamDomain: string, fetchFn: FetchLike, now: number): Promise<KeySet> {
  const res = await fetchFn(`https://${teamDomain}/cdn-cgi/access/certs`, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`Access certs: HTTP ${res.status}`);
  const entries = objectFields(await res.json())?.get("keys");
  const rsa = (Array.isArray(entries) ? entries : []).map(rsaJwk).filter((k) => k !== null);
  const keys = new Map<string, CryptoKey>();
  await Promise.all(
    rsa.map(async ({ kid, jwk }) => {
      keys.set(kid, await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]));
    }),
  );
  if (keys.size === 0) throw new Error("Access certs: response contained no RSA signing keys");
  const set = { keys, fetchedAt: now, lastAttemptAt: now };
  keySets.set(teamDomain, set);
  return set;
}

/**
 * Refetches the team's keys, sharing a fetch already in flight. If the fetch fails, the keys
 * already cached keep verifying (they were valid, and Access rotates keys with overlap).
 */
async function refreshKeys(teamDomain: string, fetchFn: FetchLike, now: number): Promise<KeySet> {
  let pending = inFlight.get(teamDomain);
  if (pending === undefined) {
    pending = fetchKeys(teamDomain, fetchFn, now).finally(() => inFlight.delete(teamDomain));
    inFlight.set(teamDomain, pending);
  }
  try {
    return await pending;
  } catch (error) {
    const cached = keySets.get(teamDomain);
    if (cached === undefined) throw new AccessKeysUnavailable(`cannot fetch Access keys for ${teamDomain}: ${String(error)}`);
    logWarn({ message: "Access key refresh failed; using cached keys", teamDomain, error: String(error) });
    // Back off: the next attempt (TTL or unknown key ID) waits at least REFETCH_MIN_MS.
    cached.lastAttemptAt = Math.max(cached.lastAttemptAt, now);
    cached.fetchedAt = Math.max(cached.fetchedAt, now - KEYS_TTL_MS + REFETCH_MIN_MS);
    return cached;
  }
}

async function keyFor(config: AccessConfig, kid: string, fetchFn: FetchLike, now: number): Promise<CryptoKey | null> {
  let set = keySets.get(config.teamDomain);
  if (set === undefined || now - set.fetchedAt > KEYS_TTL_MS) set = await refreshKeys(config.teamDomain, fetchFn, now);
  if (!set.keys.has(kid) && now - set.lastAttemptAt > REFETCH_MIN_MS) set = await refreshKeys(config.teamDomain, fetchFn, now);
  return set.keys.get(kid) ?? null;
}

/** The identity in a valid Access token, or null if the token must be refused. */
export async function verifyAccessJwt(
  token: string,
  config: AccessConfig,
  fetchFn: FetchLike = (url, init) => fetch(url, init),
  now: number = Date.now(),
): Promise<AccessIdentity | null> {
  const parts = token.split(".");
  const [headerPart, claimsPart, signaturePart] = parts;
  if (parts.length !== 3 || headerPart === undefined || claimsPart === undefined || signaturePart === undefined) return null;
  const header = base64UrlObject(headerPart);
  const claims = base64UrlObject(claimsPart);
  if (header === null || claims === null) return null;
  const kid = header.get("kid");
  if (header.get("alg") !== "RS256" || typeof kid !== "string") return null;

  const key = await keyFor(config, kid, fetchFn, now);
  if (key === null) return null;
  const signed = new TextEncoder().encode(`${headerPart}.${claimsPart}`);
  let signature: Uint8Array<ArrayBuffer>;
  try {
    signature = base64UrlBytes(signaturePart);
  } catch {
    return null;
  }
  if (!(await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, signature, signed))) return null;

  const aud = claims.get("aud");
  const audiences: unknown[] = Array.isArray(aud) ? aud : [aud];
  if (!audiences.includes(config.aud)) return null;
  if (claims.get("iss") !== `https://${config.teamDomain}`) return null;
  const nowS = now / 1000;
  const exp = claims.get("exp");
  const nbf = claims.get("nbf");
  if (typeof exp !== "number" || exp + CLOCK_SKEW_S < nowS) return null;
  if (typeof nbf === "number" && nbf - CLOCK_SKEW_S > nowS) return null;

  const email = claims.get("email");
  const commonName = claims.get("common_name");
  if (typeof email === "string" && email.length > 0) return { email };
  if (typeof commonName === "string" && commonName.length > 0) return { serviceToken: commonName };
  return null;
}

/** The Access settings from the Worker's environment, or null when incomplete or malformed. */
export function accessConfig(env: { ACCESS_TEAM_DOMAIN?: string; ACCESS_AUD?: string }): AccessConfig | null {
  const teamDomain = env.ACCESS_TEAM_DOMAIN ?? "";
  const aud = env.ACCESS_AUD ?? "";
  return TEAM_DOMAIN.test(teamDomain) && AUD_TAG.test(aud) ? { teamDomain, aud } : null;
}
