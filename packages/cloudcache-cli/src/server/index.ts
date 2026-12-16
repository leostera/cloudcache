// The CloudCache Worker: the dashboard on `/`, the content-addressed blob and tree API on
// `/api/*` (RFD0001, RFD0003), and Bazel's HTTP remote cache on `/bazel/*` (RFD0004).

import { blake3 } from "@noble/hashes/blake3.js";
import { Hono, type Context } from "hono";
import { renderDashboardPage, uiAsset } from "../ui/page.js";
import { mapInBatches } from "./batches.js";
import { AccessKeysUnavailable, accessConfig, verifyAccessJwt } from "./access.js";
import type { RootKind } from "../stats/stats.js";
import { type BlobRef, type CloudCacheLedger, type LedgerEnv, blobKey, rootKey, stagingKey } from "./ledger.js";
import { ManifestDecodeError, manifestBlobRefs, toHex } from "./manifest.js";
import { ProtoDecodeError, actionResultRefs, treeFileRefs, type Digest } from "./reapi.js";
import type { DurableObjectStubLike, R2BucketLike, R2ObjectLike, R2UploadedPartLike } from "./types.js";

export { CloudCacheLedger } from "./ledger.js";

/** The ledger's RPC surface as seen from the Worker: every method returns a promise. */
export type LedgerRpc = {
  [K in "has" | "beginUpload" | "finishUpload" | "beginPublishRoot" | "endPublishRoot" | "cleanupRejectedRoot" | "publish" | "use" | "collect" | "ensureIndexed" | "stats" | "advanceClock"]:
    CloudCacheLedger[K] extends (...args: infer A) => infer R ? (...args: A) => Promise<Awaited<R>> : never;
};

export interface CloudCacheEnv extends LedgerEnv {
  BUCKET: R2BucketLike;
  LEDGER: DurableObjectStubLike<LedgerRpc>;
  /** Shared Bearer token set via `cf workers secrets update`. */
  CLOUDCACHE_TOKEN?: string;
  /**
   * Explicit auth mode when CLOUDCACHE_TOKEN is not set:
   * - "access": behind Cloudflare Access; every request must carry a valid Access JWT for
   *   ACCESS_AUD issued by ACCESS_TEAM_DOMAIN
   * - "none": local dev / Miniflare testing only
   * If neither is set, every route except /api/health fails closed (503).
   */
  AUTH_MODE?: string;
  /** Access mode: the Zero Trust team domain, e.g. `example.cloudflareaccess.com`. */
  ACCESS_TEAM_DOMAIN?: string;
  /** Access mode: the Access application's Application Audience (AUD) tag. */
  ACCESS_AUD?: string;
  /** Display name for the dashboard; defaults to the request's hostname. */
  INSTANCE_NAME?: string;
}

type AppContext = Context<{ Bindings: CloudCacheEnv }>;

const HEX_64 = /^[0-9a-f]{64}$/;
const NAME_SAFE = /^[a-zA-Z0-9._-]{1,128}$/;
/** Output trees of one action fetched at a time. */
const TREE_FETCH_BATCH = 20;


async function constantTimeEqual(a: string, b: string): Promise<boolean> {
  const enc = new TextEncoder();
  const [da, db] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(a)),
    crypto.subtle.digest("SHA-256", enc.encode(b)),
  ]);
  const ba = new Uint8Array(da);
  const bb = new Uint8Array(db);
  let diff = 0;
  for (let i = 0; i < ba.length; i++) diff |= (ba[i] ?? 0) ^ (bb[i] ?? 0);
  return diff === 0;
}

/** The token a request presents: `Bearer <token>`, or `Basic` with the token as the password. */
function presentedToken(header: string): string | null {
  if (header.startsWith("Bearer ")) return header.slice("Bearer ".length);
  if (header.startsWith("Basic ")) {
    try {
      const decoded = atob(header.slice("Basic ".length));
      const colon = decoded.indexOf(":");
      return colon === -1 ? null : decoded.slice(colon + 1);
    } catch {
      return null;
    }
  }
  return null;
}

type Challenge = "bearer" | "basic";

/** Fail-closed authorization shared by every route except /api/health (specs/api-auth.spock). */
async function authorize(request: Request, env: CloudCacheEnv, challenge: Challenge): Promise<Response | null> {
  if (env.CLOUDCACHE_TOKEN && env.CLOUDCACHE_TOKEN.length > 0) {
    const presented = presentedToken(request.headers.get("authorization") ?? "");
    if (presented !== null && (await constantTimeEqual(presented, env.CLOUDCACHE_TOKEN))) return null;
    return new Response("unauthorized", {
      status: 401,
      headers: { "www-authenticate": challenge === "basic" ? 'Basic realm="cloudcache"' : 'Bearer realm="cloudcache"' },
    });
  }
  if (env.AUTH_MODE === "access") {
    const config = accessConfig(env);
    if (config === null) {
      return new Response("misconfigured: AUTH_MODE=access needs ACCESS_TEAM_DOMAIN and ACCESS_AUD", { status: 503 });
    }
    const token = request.headers.get("cf-access-jwt-assertion");
    try {
      if (token !== null && (await verifyAccessJwt(token, config)) !== null) return null;
    } catch (error) {
      if (error instanceof AccessKeysUnavailable) return new Response(error.message, { status: 503, headers: { "retry-after": "5" } });
      throw error;
    }
    return new Response("unauthorized: no valid Cloudflare Access token", { status: 401 });
  }
  if (env.AUTH_MODE === "none") return null;
  return new Response("misconfigured: set CLOUDCACHE_TOKEN secret or AUTH_MODE=access", { status: 503 });
}

function ledger(env: CloudCacheEnv): LedgerRpc {
  return env.LEDGER.get(env.LEDGER.idFromName("ledger"));
}


const app = new Hono<{ Bindings: CloudCacheEnv }>();

app.get("/api/health", (c) => c.text("ok\n"));

app.use("/api/*", async (c, next) => (await authorize(c.req.raw, c.env, "bearer")) ?? next());
app.use("/bazel/*", async (c, next) => (await authorize(c.req.raw, c.env, "basic")) ?? next());
app.use("/", async (c, next) => (await authorize(c.req.raw, c.env, "basic")) ?? next());

// Dashboard (RFD0003).
app.get("/", async (c) => {
  const stats = await ledger(c.env).stats();
  const instance = c.env.INSTANCE_NAME ?? new URL(c.req.url).hostname;
  return c.html(renderDashboardPage(stats, instance));
});

app.get("/_ui/:file", (c) => {
  const asset = uiAsset(c.req.param("file"));
  if (!asset) return c.notFound();
  return c.body(asset.body, 200, {
    "content-type": asset.contentType,
    "cache-control": "public, max-age=31536000, immutable",
  });
});

app.get("/api/stats", async (c) => c.json(await ledger(c.env).stats()));

// Admin actions need a custom header, so a browser cannot send them cross-site without a CORS
// preflight even though it attaches Basic credentials automatically.
app.use("/api/admin/*", async (c, next) =>
  c.req.header("x-cloudcache-request") === "1" ? next() : c.text("missing x-cloudcache-request header", 400),
);

app.post("/api/admin/collect", async (c) => {
  const l = ledger(c.env);
  await l.ensureIndexed();
  return c.json(await l.collect());
});

app.post("/api/admin/clock", async (c) => {
  if (c.env.CLOUDCACHE_TEST_CLOCK !== "1") return c.notFound();
  const { advanceMs } = await c.req.json<{ advanceMs: number }>();
  return c.json({ now: await ledger(c.env).advanceClock(advanceMs) });
});

// Batch existence check: POST /api/has  body: ["<hash>", ...] -> { "missing": [...] }
app.post("/api/has", async (c) => {
  const hashes: unknown = await c.req.json();
  if (!Array.isArray(hashes) || hashes.length > 200) {
    return c.text("expected JSON array of <= 200 hashes", 400);
  }
  const valid = hashes.filter((h): h is string => typeof h === "string" && HEX_64.test(h));
  return c.json({ missing: await ledger(c.env).has("b", valid) });
});

// Content-addressed blobs & package packs: GET/HEAD/PUT /api/b/<blake3-hex>
app.get("/api/b/:hash", async (c) => {
  const hash = c.req.param("hash");
  if (!HEX_64.test(hash)) return c.text("invalid hash", 400);
  return serveObject(c, blobKey({ ns: "b", hash }), "public, max-age=31536000, immutable");
});

app.put("/api/b/:hash", async (c) => {
  const hash = c.req.param("hash");
  if (!HEX_64.test(hash)) return c.text("invalid hash", 400);
  // content-integrity.spock: verify blake3(body) == hash before committing to R2.
  const body = new Uint8Array(await c.req.arrayBuffer());
  const actual = toHex(blake3(body));
  if (actual !== hash) return c.text(`hash mismatch: expected ${hash}, got ${actual}`, 400);
  const l = ledger(c.env);
  const uploadGen = await l.beginUpload("b", hash);
  await c.env.BUCKET.put(blobKey({ ns: "b", hash }), body);
  if (!(await l.finishUpload("b", hash, body.byteLength, uploadGen))) {
    return c.text("upload conflicted with collection; retry", 409);
  }
  return c.text("ok");
});

// Multipart upload for large standalone blobs (> 32 MiB, e.g. workerd). Parts are assembled under
// a staging key unique to the upload, then hashed as a stream; only verified bytes are copied to
// `b/<hash>`, so a blob key never holds content that does not match its name. The upload ID handed
// to the client is opaque and carries the staging nonce: `<nonce>.<r2UploadId>`.
const UPLOAD_NONCE = /^[0-9a-f-]{36}$/;

function stagedUpload(c: AppContext): { hash: string; key: string; uploadId: string } | Response {
  const hash = c.req.param("hash") ?? "";
  if (!HEX_64.test(hash)) return c.text("invalid hash", 400);
  const token = decodeURIComponent(c.req.param("uploadId") ?? "");
  const dot = token.indexOf(".");
  const nonce = token.slice(0, dot);
  if (dot < 0 || !UPLOAD_NONCE.test(nonce)) return c.text("invalid upload id", 400);
  return { hash, key: stagingKey(hash, nonce), uploadId: token.slice(dot + 1) };
}

app.post("/api/mp/:hash/start", async (c) => {
  const hash = c.req.param("hash");
  if (!HEX_64.test(hash)) return c.text("invalid hash", 400);
  await ledger(c.env).beginUpload("b", hash);
  const nonce = crypto.randomUUID();
  const upload = await c.env.BUCKET.createMultipartUpload(stagingKey(hash, nonce));
  return c.json({ uploadId: `${nonce}.${upload.uploadId}` });
});

app.put("/api/mp/:hash/:uploadId/:part", async (c) => {
  const staged = stagedUpload(c);
  if (staged instanceof Response) return staged;
  const partNumber = Number(c.req.param("part"));
  if (!Number.isInteger(partNumber) || partNumber < 1) return c.text("invalid partNumber", 400);
  const upload = c.env.BUCKET.resumeMultipartUpload(staged.key, staged.uploadId);
  const uploaded = await upload.uploadPart(partNumber, c.req.raw.body ?? new Uint8Array());
  return c.json({ partNumber: uploaded.partNumber, etag: uploaded.etag });
});

app.post("/api/mp/:hash/:uploadId/complete", async (c) => {
  const staged = stagedUpload(c);
  if (staged instanceof Response) return staged;
  const { parts } = await c.req.json<{ parts: R2UploadedPartLike[] }>();
  await c.env.BUCKET.resumeMultipartUpload(staged.key, staged.uploadId).complete(parts);
  try {
    const actual = await hashObject(c.env, staged.key);
    if (actual !== staged.hash) return c.text(`hash mismatch: expected ${staged.hash}, got ${actual}`, 400);
    const object = await c.env.BUCKET.get(staged.key);
    if (object === null) return c.text("upload vanished", 409);
    const l = ledger(c.env);
    const uploadGen = await l.beginUpload("b", staged.hash);
    // R2 needs a stream of known length; the copy is server-side within the Worker.
    const sized = new FixedLengthStream(object.size);
    await Promise.all([
      object.body.pipeTo(sized.writable),
      c.env.BUCKET.put(blobKey({ ns: "b", hash: staged.hash }), sized.readable),
    ]);
    if (!(await l.finishUpload("b", staged.hash, object.size, uploadGen))) {
      return c.text("upload conflicted with collection; retry", 409);
    }
    return c.text("ok");
  } finally {
    await c.env.BUCKET.delete(staged.key);
  }
});

/** BLAKE3 of an R2 object, read as a stream. */
async function hashObject(env: CloudCacheEnv, key: string): Promise<string | null> {
  const object = await env.BUCKET.get(key);
  if (object === null) return null;
  const hasher = blake3.create();
  for await (const chunk of object.body) hasher.update(chunk);
  return toHex(hasher.digest());
}

// Named tree manifests: GET/HEAD/PUT /api/m/<name>
app.get("/api/m/:name", async (c) => {
  const name = c.req.param("name");
  if (!NAME_SAFE.test(name)) return c.text("invalid manifest name", 400);
  return serveRoot(c, "tree", name);
});

app.put("/api/m/:name", async (c) => {
  const name = c.req.param("name");
  if (!NAME_SAFE.test(name)) return c.text("invalid manifest name", 400);
  const body = new Uint8Array(await c.req.arrayBuffer());
  let refs: BlobRef[];
  try {
    refs = manifestBlobRefs(body).map((hash) => ({ ns: "b" as const, hash }));
  } catch (error) {
    if (error instanceof ManifestDecodeError) return c.text(error.message, 400);
    throw error;
  }
  return publishRoot(c, "tree", name, body, refs);
});

// Bazel's HTTP remote cache (RFD0004): content-addressed blobs and action results.

app.get("/bazel/cas/:hash", async (c) => {
  const hash = c.req.param("hash");
  if (!HEX_64.test(hash)) return c.text("invalid hash", 400);
  return serveObject(c, blobKey({ ns: "cas", hash }), "private, max-age=31536000, immutable");
});

app.put("/bazel/cas/:hash", async (c) => {
  const hash = c.req.param("hash");
  if (!HEX_64.test(hash)) return c.text("invalid hash", 400);
  const l = ledger(c.env);
  const uploadGen = await l.beginUpload("cas", hash);
  let stored: R2ObjectLike | null;
  try {
    // R2 verifies the SHA-256 while streaming and stores nothing on mismatch.
    stored = await c.env.BUCKET.put(blobKey({ ns: "cas", hash }), c.req.raw.body ?? new Uint8Array(), { sha256: hash });
  } catch (error) {
    return c.text(`rejected: ${String(error)}`, 400);
  }
  const size = stored?.size ?? Number(c.req.header("content-length") ?? "0");
  if (!(await l.finishUpload("cas", hash, size, uploadGen))) {
    return c.text("upload conflicted with collection; retry", 409);
  }
  return c.body(null, 200);
});

app.get("/bazel/ac/:hash", async (c) => {
  const hash = c.req.param("hash");
  if (!HEX_64.test(hash)) return c.text("invalid hash", 400);
  return serveRoot(c, "action", hash);
});

app.put("/bazel/ac/:hash", async (c) => {
  const hash = c.req.param("hash");
  if (!HEX_64.test(hash)) return c.text("invalid hash", 400);
  const body = new Uint8Array(await c.req.arrayBuffer());
  let digests: Digest[];
  try {
    const { blobs, trees } = actionResultRefs(body);
    digests = [...blobs, ...trees];
    // Bazel never uploads empty (0-byte) CAS blobs, including empty OutputDirectory Trees.
    const nonEmptyTrees = trees.filter((t) => t.sizeBytes > 0);
    const treeBodies = await mapInBatches(nonEmptyTrees, TREE_FETCH_BATCH, async (tree) => {
      const object = await c.env.BUCKET.get(blobKey({ ns: "cas", hash: tree.hash }));
      return { hash: tree.hash, body: object === null ? null : new Uint8Array(await object.arrayBuffer()) };
    });
    for (const { hash, body } of treeBodies) {
      if (body === null) return c.text(`missing output tree ${hash}`, 409);
      digests.push(...treeFileRefs(body));
    }
  } catch (error) {
    if (error instanceof ProtoDecodeError) return c.text(`invalid ActionResult: ${error.message}`, 400);
    throw error;
  }
  // Bazel never uploads empty blobs; they are implicitly present.
  const refs = [...new Set(digests.filter((d) => d.sizeBytes > 0).map((d) => d.hash))].map((h) => ({ ns: "cas" as const, hash: h }));
  return publishRoot(c, "action", hash, body, refs);
});


/** Serves an R2 object; with `etag`, only that version of it (any other is a miss). */
async function serveObject(c: AppContext, key: string, cacheControl: string, etag: string | null = null): Promise<Response> {
  const wanted = (o: { etag?: string } | null): boolean => o !== null && (etag === null || o.etag === etag);
  if (c.req.raw.method === "HEAD") {
    const head = await c.env.BUCKET.head(key);
    if (!wanted(head)) return c.body(null, 404);
    return c.body(null, 200, { "content-length": String(head?.size ?? 0) });
  }
  const object = await c.env.BUCKET.get(key);
  if (object === null || !wanted(object)) return c.text("not found", 404);
  return c.body(object.body, 200, {
    "content-type": "application/octet-stream",
    "content-length": String(object.size),
    "cache-control": cacheControl,
  });
}

/**
 * Serves a root only when the ledger says it is live, and only the object its references were
 * parsed from: another publisher's object at the same key is a miss. The lookup refreshes it.
 */
async function serveRoot(c: AppContext, kind: RootKind, name: string): Promise<Response> {
  const key = rootKey(kind, name);
  if (c.req.raw.method === "HEAD") {
    const head = await c.env.BUCKET.head(key);
    const lookup = await ledger(c.env).use(kind, name, head === null ? null : head.etag);
    if (!lookup.live || head === null) return c.body(null, 404);
    return c.body(null, 200, { "content-length": String(head.size) });
  }
  const object = await c.env.BUCKET.get(key);
  const lookup = await ledger(c.env).use(kind, name, object === null ? null : object.etag);
  if (!lookup.live || object === null) {
    await object?.body.cancel().catch(() => {});
    return c.text("not found", 404);
  }
  return c.body(object.body, 200, {
    "content-type": "application/octet-stream",
    "content-length": String(object.size),
    "cache-control": "no-store",
  });
}

/**
 * Stores a root's object, then commits it in the ledger, which checks every reference. Waits for
 * any in-flight GC deletion of the same root key before writing to R2, and cleans up a rejected
 * object only when no concurrent publish has superseded it.
 */
async function publishRoot(c: AppContext, kind: RootKind, name: string, body: Uint8Array, refs: BlobRef[]): Promise<Response> {
  const l = ledger(c.env);
  await l.beginPublishRoot(kind, name);
  let stored: R2ObjectLike | null = null;
  let result: { ok: true } | { ok: false; missing: string[] };
  try {
    stored = await c.env.BUCKET.put(rootKey(kind, name), body);
    result = await l.publish(kind, name, body.byteLength, refs, stored?.etag ?? null);
  } finally {
    await l.endPublishRoot(kind, name);
  }
  if (!result.ok) {
    await l.cleanupRejectedRoot(kind, name, stored?.etag ?? null);
    return c.json({ error: "references missing blobs", missing: result.missing.slice(0, 100), count: result.missing.length }, 409);
  }
  return c.text("ok");
}

app.notFound((c) => c.text("not found", 404));

export default app;
