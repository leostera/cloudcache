// Verifies the Cloudflare Access JWT (`Cf-Access-Jwt-Assertion`) that Access adds to every request
// it lets through, for browsers and service tokens alike. Presence of the header proves nothing on
// its own: anyone who reaches the Worker another way can send it. A request is authorized only if
// the token is signed by the team's Access keys, names this application's AUD tag, comes from the
// team's issuer, and is within its validity window.

export type AccessConfig = Readonly<{
  /** The Zero Trust team domain, e.g. `example.cloudflareaccess.com`. */
  teamDomain: string;
  /** The Access application's Application Audience (AUD) tag. */
  aud: string;
}>;

/** Who Access let through: a person's email, or a service token's client ID. */
export type AccessIdentity = Readonly<{ email?: string; serviceToken?: string }>;

export type FetchLike = (url: string) => Promise<Response>;

export const TEAM_DOMAIN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.cloudflareaccess\.com$/;
export const AUD_TAG = /^[0-9a-f]{64}$/;

/** Access tokens are short-lived; allow for clock skew between the edge and the Worker. */
const CLOCK_SKEW_S = 60;
const KEYS_TTL_MS = 60 * 60 * 1000;
/** An unknown key ID refetches the keys (Access rotates them), at most this often. */
const REFETCH_MIN_MS = 30 * 1000;

type KeySet = { keys: Map<string, CryptoKey>; fetchedAt: number };
const keySets = new Map<string, KeySet>();

type JwtHeader = { alg?: unknown; kid?: unknown };
type JwtClaims = {
  aud?: unknown;
  iss?: unknown;
  exp?: unknown;
  nbf?: unknown;
  email?: unknown;
  common_name?: unknown;
};

function base64UrlBytes(part: string): Uint8Array<ArrayBuffer> {
  const padded = part.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(part.length / 4) * 4, "=");
  return Uint8Array.from(atob(padded), (ch) => ch.charCodeAt(0));
}

function base64UrlJson(part: string): unknown {
  return JSON.parse(new TextDecoder().decode(base64UrlBytes(part)));
}

async function fetchKeys(teamDomain: string, fetchFn: FetchLike, now: number): Promise<KeySet> {
  const res = await fetchFn(`https://${teamDomain}/cdn-cgi/access/certs`);
  if (!res.ok) throw new Error(`Access certs: HTTP ${res.status}`);
  const body = (await res.json()) as { keys?: (JsonWebKey & { kid?: string })[] };
  const keys = new Map<string, CryptoKey>();
  for (const jwk of body.keys ?? []) {
    if (typeof jwk.kid !== "string" || jwk.kty !== "RSA") continue;
    const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
    keys.set(jwk.kid, key);
  }
  const set = { keys, fetchedAt: now };
  keySets.set(teamDomain, set);
  return set;
}

async function keyFor(config: AccessConfig, kid: string, fetchFn: FetchLike, now: number): Promise<CryptoKey | null> {
  let set = keySets.get(config.teamDomain);
  if (set === undefined || now - set.fetchedAt > KEYS_TTL_MS) set = await fetchKeys(config.teamDomain, fetchFn, now);
  if (!set.keys.has(kid) && now - set.fetchedAt > REFETCH_MIN_MS) set = await fetchKeys(config.teamDomain, fetchFn, now);
  return set.keys.get(kid) ?? null;
}

/** The identity in a valid Access token, or null if the token must be refused. */
export async function verifyAccessJwt(
  token: string,
  config: AccessConfig,
  fetchFn: FetchLike = (url) => fetch(url),
  now: number = Date.now(),
): Promise<AccessIdentity | null> {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [headerPart, claimsPart, signaturePart] = parts as [string, string, string];
  let header: JwtHeader;
  let claims: JwtClaims;
  try {
    header = base64UrlJson(headerPart) as JwtHeader;
    claims = base64UrlJson(claimsPart) as JwtClaims;
  } catch {
    return null;
  }
  if (header.alg !== "RS256" || typeof header.kid !== "string") return null;

  const key = await keyFor(config, header.kid, fetchFn, now);
  if (key === null) return null;
  const signed = new TextEncoder().encode(`${headerPart}.${claimsPart}`);
  let signature: Uint8Array<ArrayBuffer>;
  try {
    signature = base64UrlBytes(signaturePart);
  } catch {
    return null;
  }
  if (!(await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, signature, signed))) return null;

  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!audiences.includes(config.aud)) return null;
  if (claims.iss !== `https://${config.teamDomain}`) return null;
  const nowS = now / 1000;
  if (typeof claims.exp !== "number" || claims.exp + CLOCK_SKEW_S < nowS) return null;
  if (typeof claims.nbf === "number" && claims.nbf - CLOCK_SKEW_S > nowS) return null;

  if (typeof claims.email === "string" && claims.email.length > 0) return { email: claims.email };
  if (typeof claims.common_name === "string" && claims.common_name.length > 0) return { serviceToken: claims.common_name };
  return null;
}

/** The Access settings from the Worker's environment, or null when incomplete or malformed. */
export function accessConfig(env: { ACCESS_TEAM_DOMAIN?: string; ACCESS_AUD?: string }): AccessConfig | null {
  const teamDomain = env.ACCESS_TEAM_DOMAIN ?? "";
  const aud = env.ACCESS_AUD ?? "";
  return TEAM_DOMAIN.test(teamDomain) && AUD_TAG.test(aud) ? { teamDomain, aud } : null;
}
