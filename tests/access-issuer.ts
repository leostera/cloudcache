// A stand-in Cloudflare Access issuer: an RSA key, the JWKS a team domain serves at
// /cdn-cgi/access/certs, and RS256 tokens shaped like the ones Access adds to requests.

import { generateKeyPairSync, sign } from "node:crypto";

export type AccessIssuer = {
  teamDomain: string;
  aud: string;
  jwks: { keys: object[] };
  /** A token for `email`, with any claim overridden. */
  token(claims?: Record<string, unknown>, header?: Record<string, unknown>): string;
};

const b64url = (data: string | Buffer) => Buffer.from(data).toString("base64url");

export function accessIssuer(teamDomain = "example.cloudflareaccess.com", kid = "test-key-1"): AccessIssuer {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const aud = "0123456789abcdef".repeat(4);
  const jwk = { ...publicKey.export({ format: "jwk" }), kid, alg: "RS256", use: "sig" };
  return {
    teamDomain,
    aud,
    jwks: { keys: [jwk] },
    token(claims = {}, header = {}) {
      const now = Math.floor(Date.now() / 1000);
      const head = b64url(JSON.stringify({ alg: "RS256", kid, typ: "JWT", ...header }));
      const body = b64url(
        JSON.stringify({ aud: [aud], iss: `https://${teamDomain}`, email: "dev@example.com", iat: now, nbf: now, exp: now + 600, ...claims }),
      );
      return `${head}.${body}.${b64url(sign("sha256", Buffer.from(`${head}.${body}`), privateKey))}`;
    },
  };
}
