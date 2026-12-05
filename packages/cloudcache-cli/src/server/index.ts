import { blake3 } from "@noble/hashes/blake3.js";
import { bytesToHex } from "@noble/hashes/utils.js";

export interface R2UploadedPartLike {
  partNumber: number;
  etag: string;
}

export interface R2MultipartUploadLike {
  readonly uploadId: string;
  uploadPart(
    partNumber: number,
    value: ReadableStream<Uint8Array> | ArrayBuffer | ArrayBufferView | string | Blob,
  ): Promise<R2UploadedPartLike>;
  complete(uploadedParts: R2UploadedPartLike[]): Promise<unknown>;
}

export interface R2ObjectLike {
  readonly size: number;
}

export interface R2ObjectBodyLike extends R2ObjectLike {
  readonly body: ReadableStream<Uint8Array>;
}

export interface R2BucketLike {
  head(key: string): Promise<R2ObjectLike | null>;
  get(key: string): Promise<R2ObjectBodyLike | null>;
  put(
    key: string,
    value: ReadableStream<Uint8Array> | ArrayBuffer | ArrayBufferView | string | Blob | null,
  ): Promise<unknown>;
  createMultipartUpload(key: string): Promise<R2MultipartUploadLike>;
  resumeMultipartUpload(key: string, uploadId: string): R2MultipartUploadLike;
}

export interface CloudCacheEnv {
  BUCKET: R2BucketLike;
  /** Shared Bearer token set via `cf workers secrets update`. */
  CLOUDCACHE_TOKEN?: string;
  /**
   * Optional explicit auth mode when CLOUDCACHE_TOKEN is not set:
   * - "access": behind Cloudflare Access (requires cf-access-jwt-assertion header)
   * - "none": local dev / Miniflare testing only
   * If neither CLOUDCACHE_TOKEN nor AUTH_MODE is set, all /api/* routes fail closed (503).
   */
  AUTH_MODE?: string;
}

const HEX_64 = /^[0-9a-f]{64}$/;
const NAME_SAFE = /^[a-zA-Z0-9._-]{1,128}$/;

async function constantTimeEqual(a: string, b: string): Promise<boolean> {
  const enc = new TextEncoder();
  const [da, db] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(a)),
    crypto.subtle.digest("SHA-256", enc.encode(b)),
  ]);
  const ba = new Uint8Array(da);
  const bb = new Uint8Array(db);
  let diff = 0;
  for (let i = 0; i < ba.length; i++) {
    diff |= (ba[i] ?? 0) ^ (bb[i] ?? 0);
  }
  return diff === 0;
}

async function authorize(request: Request, env: CloudCacheEnv): Promise<Response | null> {
  if (env.CLOUDCACHE_TOKEN && env.CLOUDCACHE_TOKEN.length > 0) {
    const header = request.headers.get("authorization") ?? "";
    if (!header.startsWith("Bearer ")) {
      return new Response("unauthorized", {
        status: 401,
        headers: { "www-authenticate": 'Bearer realm="cloudcache"' },
      });
    }
    const presented = header.slice("Bearer ".length);
    if (!(await constantTimeEqual(presented, env.CLOUDCACHE_TOKEN))) {
      return new Response("unauthorized", {
        status: 401,
        headers: { "www-authenticate": 'Bearer realm="cloudcache"' },
      });
    }
    return null;
  }

  if (env.AUTH_MODE === "access") {
    const hasAccessJwt = Boolean(
      request.headers.get("cf-access-jwt-assertion") ||
        request.headers.get("cf-access-authenticated-user-email"),
    );
    if (!hasAccessJwt) {
      return new Response("unauthorized: missing Cloudflare Access identity", { status: 401 });
    }
    return null;
  }

  if (env.AUTH_MODE === "none") {
    return null;
  }

  // Fail closed if deployed without configuring auth.
  return new Response(
    "misconfigured: set CLOUDCACHE_TOKEN secret or AUTH_MODE=access",
    { status: 503 },
  );
}

const worker = {
  async fetch(request: Request, env: CloudCacheEnv): Promise<Response> {
    const url = new URL(request.url);
    const fullPath = url.pathname;
    const method = request.method;

    // Website / root landing route (non-API).
    if (fullPath === "/" && method === "GET") {
      return new Response(
        "cloudcache — content-addressed lazy build cache on Cloudflare R2\nAPI: /api/health\n",
        { status: 200, headers: { "content-type": "text/plain; charset=utf-8" } },
      );
    }

    if (!fullPath.startsWith("/api/")) {
      return new Response("not found", { status: 404 });
    }

    const path = fullPath.slice("/api".length);

    if (method === "GET" && path === "/health") {
      return new Response("ok\n", { status: 200 });
    }

    // Enforce authorization on every /api/* endpoint other than /api/health.
    const authErr = await authorize(request, env);
    if (authErr) return authErr;

    // Batch existence check: POST /api/has  body: ["<hash>", ...] -> { "missing": [...] }
    if (method === "POST" && path === "/has") {
      const hashes = (await request.json()) as unknown;
      if (!Array.isArray(hashes) || hashes.length > 200) {
        return new Response("expected JSON array of <= 200 hashes", { status: 400 });
      }
      const missing: string[] = [];
      for (let i = 0; i < hashes.length; i += 6) {
        const chunk = hashes.slice(i, i + 6);
        const results = await Promise.all(
          chunk.map(async (h) => {
            if (typeof h !== "string" || !HEX_64.test(h)) return null;
            const head = await env.BUCKET.head(`b/${h}`);
            return head ? null : h;
          }),
        );
        for (const m of results) {
          if (m) missing.push(m);
        }
      }
      return Response.json({ missing });
    }

    // Content-addressed blobs & package packs: GET/HEAD/PUT /api/b/<blake3-hex>
    if (path.startsWith("/b/")) {
      const hash = path.slice(3);
      if (!HEX_64.test(hash)) {
        return new Response("invalid hash", { status: 400 });
      }
      const key = `b/${hash}`;
      if (method === "GET") {
        const obj = await env.BUCKET.get(key);
        if (!obj) return new Response("not found", { status: 404 });
        const headers = new Headers();
        headers.set("content-type", "application/octet-stream");
        headers.set("content-length", String(obj.size));
        headers.set("cache-control", "public, max-age=31536000, immutable");
        return new Response(obj.body, { status: 200, headers });
      }
      if (method === "HEAD") {
        const head = await env.BUCKET.head(key);
        if (!head) return new Response(null, { status: 404 });
        return new Response(null, {
          status: 200,
          headers: { "content-length": String(head.size) },
        });
      }
      if (method === "PUT") {
        // Enforce content-integrity.spock: verify blake3(body) == hash before committing to R2.
        const body = new Uint8Array(await request.arrayBuffer());
        const actual = bytesToHex(blake3(body));
        if (actual !== hash) {
          return new Response(`hash mismatch: expected ${hash}, got ${actual}`, { status: 400 });
        }
        await env.BUCKET.put(key, body);
        return new Response("ok", { status: 200 });
      }
      return new Response("method not allowed", { status: 405 });
    }

    // Multipart upload for large standalone blobs (> 32 MiB, e.g. workerd).
    if (path.startsWith("/mp/")) {
      const parts = path.slice(4).split("/");
      const hash = parts[0];
      if (!hash || !HEX_64.test(hash)) {
        return new Response("invalid hash", { status: 400 });
      }
      const key = `b/${hash}`;
      if (method === "POST" && parts.length === 2 && parts[1] === "start") {
        const upload = await env.BUCKET.createMultipartUpload(key);
        return Response.json({ uploadId: upload.uploadId });
      }
      if (method === "PUT" && parts.length === 3) {
        const rawUploadId = parts[1];
        const rawPartNumber = parts[2];
        if (!rawUploadId || !rawPartNumber) {
          return new Response("bad multipart route", { status: 400 });
        }
        const uploadId = decodeURIComponent(rawUploadId);
        const partNumber = Number(rawPartNumber);
        if (!Number.isInteger(partNumber) || partNumber < 1) {
          return new Response("invalid partNumber", { status: 400 });
        }
        const upload = env.BUCKET.resumeMultipartUpload(key, uploadId);
        const uploaded = await upload.uploadPart(partNumber, request.body ?? new Uint8Array());
        return Response.json({ partNumber: uploaded.partNumber, etag: uploaded.etag });
      }
      if (method === "POST" && parts.length === 3 && parts[2] === "complete") {
        const rawUploadId = parts[1];
        if (!rawUploadId) {
          return new Response("bad multipart route", { status: 400 });
        }
        const uploadId = decodeURIComponent(rawUploadId);
        const body = (await request.json()) as { parts: R2UploadedPartLike[] };
        const upload = env.BUCKET.resumeMultipartUpload(key, uploadId);
        await upload.complete(body.parts);
        return new Response("ok", { status: 200 });
      }
      return new Response("bad multipart route", { status: 400 });
    }

    // Named tree manifests: GET/PUT /api/m/<name>
    if (path.startsWith("/m/")) {
      const name = path.slice(3);
      if (!NAME_SAFE.test(name)) {
        return new Response("invalid manifest name", { status: 400 });
      }
      const key = `m/${name}`;
      if (method === "GET") {
        const obj = await env.BUCKET.get(key);
        if (!obj) return new Response("not found", { status: 404 });
        return new Response(obj.body, {
          status: 200,
          headers: {
            "content-type": "application/octet-stream",
            "content-length": String(obj.size),
          },
        });
      }
      if (method === "HEAD") {
        const head = await env.BUCKET.head(key);
        if (!head) return new Response(null, { status: 404 });
        return new Response(null, {
          status: 200,
          headers: { "content-length": String(head.size) },
        });
      }
      if (method === "PUT") {
        await env.BUCKET.put(key, request.body);
        return new Response("ok", { status: 200 });
      }
      return new Response("method not allowed", { status: 405 });
    }

    return new Response("not found", { status: 404 });
  },
};

export default worker;
