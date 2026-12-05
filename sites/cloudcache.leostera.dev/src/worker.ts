import cloudcacheServer, { type CloudCacheEnv } from "cloudcache/server";

interface SiteEnv extends CloudCacheEnv {
  ASSETS: { fetch(request: Request): Promise<Response> };
}

export const LLMS_TXT = `# CloudCache — lazy dependency cache on Cloudflare R2

CloudCache is a cross-platform (macOS and Linux) content-addressed lazy filesystem backed by
Cloudflare Workers and R2. It mounts dependency trees (such as \`node_modules\`) over rootless
NFSv3 on macOS or FUSE on Linux, downloading only the 3–9% of files your tools actually open
while keeping local SSD usage under a hard LRU cap.

## 1. Deploy your own backend (Cloudflare Workers + R2)

CloudCache uses the \`cf\` CLI (never wrangler).

Personal / public instance (Bearer token auth):

\`\`\`sh
npx cloudcache create my-cache --domain cloudcache.example.com
cd my-cache
bun install
bun run deploy

TOKEN=$(openssl rand -hex 32)
cf workers secrets update CLOUDCACHE_TOKEN --worker my-cache --type secret_text --text "$TOKEN"
\`\`\`

Team / internal instance behind Cloudflare Access:

\`\`\`sh
npx cloudcache create team-cache --domain cloudcache.internal.example.com --auth access
cd team-cache
bun install
bun run deploy
\`\`\`

## 2. Install the CLI

\`\`\`sh
cargo install cloudcache --locked
cloudcache --version
\`\`\`

## 3. Configure this machine once

Personal / Bearer token:

\`\`\`sh
cloudcache config set \\
  --remote https://cloudcache.example.com/api \\
  --token "$TOKEN" \\
  --max-cache-mb 51200
\`\`\`

Team / Cloudflare Access:

\`\`\`sh
cloudcache config set \\
  --remote https://cloudcache.internal.example.com/api \\
  --access-app https://cloudcache.internal.example.com \\
  --max-cache-mb 51200
\`\`\`

## 4. Install transparent shims

\`\`\`sh
cloudcache shim install
export PATH="$HOME/.cloudcache/shims:$PATH"
\`\`\`

Now \`pnpm install\` and \`bun install\` check \`HEAD /api/m/<tool>-<os>-<arch>-<lockhash>\`:
- Hit: mounts \`./node_modules\` lazily via the shared background daemon in <2s.
- Miss: runs the real install once, packs + zstd-compresses \`node_modules\`, and pushes to R2.

Check status with \`cloudcache status\`, or clean stale mounts with \`cloudcache doctor --fix\`.
`;

export default {
  async fetch(request: Request, env: SiteEnv): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/llms.txt" && request.method === "GET") {
      return new Response(LLMS_TXT, {
        status: 200,
        headers: {
          "content-type": "text/plain; charset=utf-8",
          "cache-control": "public, max-age=300",
          "x-content-type-options": "nosniff",
        },
      });
    }
    if (url.pathname.startsWith("/api/")) {
      return cloudcacheServer.fetch(request, env);
    }
    return env.ASSETS.fetch(request);
  },
};
