# cloudcache-cli

Deploy your own content-addressed lazy build & dependency cache on Cloudflare Workers + R2:

```sh
npx cloudcache-cli create my-cache
cd my-cache
bun install
bun run deploy
```

Set a Bearer token secret (personal/public instance):

```sh
TOKEN=$(openssl rand -hex 32)
cf workers secrets update CLOUDCACHE_TOKEN --worker my-cache --type secret_text --text "$TOKEN"
```

Or pass `--auth access --domain cache.internal.example.com` when creating to protect `/api/*` with Cloudflare Access for a team.

Then point each machine at your instance once:

```sh
cloudcache config set --remote https://<your-worker-url>/api --token "$TOKEN"
```

Your instance also serves:

- a dashboard on `/` with storage by tool and tree, hit rates, and collection runs;
- a Bazel HTTP remote cache on `/bazel` (`--remote_cache=https://<your-worker-url>/bazel`).

Unused trees expire after 30 days; set `retentionDays` and `maxStorageGb` in `cloudflare.config.ts`.
