import { blake3 } from "@noble/hashes/blake3.js";
import { bytesToHex } from "@noble/hashes/utils.js";

interface Env {
  BUCKET: R2Bucket;
  CLOUDCACHE_TOKEN?: string;
}

const HEX_64 = /^[0-9a-f]{64}$/;
const NAME_SAFE = /^[a-zA-Z0-9._-]{1,128}$/;

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (env.CLOUDCACHE_TOKEN) {
      const auth = request.headers.get("authorization");
      if (auth !== `Bearer ${env.CLOUDCACHE_TOKEN}`) {
        return new Response("unauthorized", { status: 401 });
      }
    }

    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;

    if (method === "GET" && path === "/health") {
      return new Response("ok\n", { status: 200 });
    }

    // Batch existence check: POST /has  body: ["<hash>", ...]  -> { "missing": [...] }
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

    // Content-addressed blobs & package packs: GET/HEAD/PUT /b/<blake3-hex>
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
        const uploadId = decodeURIComponent(parts[1]);
        const partNumber = Number(parts[2]);
        if (!Number.isInteger(partNumber) || partNumber < 1) {
          return new Response("invalid partNumber", { status: 400 });
        }
        const upload = env.BUCKET.resumeMultipartUpload(key, uploadId);
        const uploaded = await upload.uploadPart(partNumber, request.body ?? new Uint8Array());
        return Response.json({ partNumber: uploaded.partNumber, etag: uploaded.etag });
      }
      if (method === "POST" && parts.length === 3 && parts[2] === "complete") {
        const uploadId = decodeURIComponent(parts[1]);
        const body = (await request.json()) as { parts: R2UploadedPart[] };
        const upload = env.BUCKET.resumeMultipartUpload(key, uploadId);
        await upload.complete(body.parts);
        return new Response("ok", { status: 200 });
      }
      return new Response("bad multipart route", { status: 400 });
    }

    // Named tree manifests: GET/PUT /m/<name>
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
      if (method === "PUT") {
        await env.BUCKET.put(key, request.body);
        return new Response("ok", { status: 200 });
      }
      return new Response("method not allowed", { status: 405 });
    }

    return new Response("not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
