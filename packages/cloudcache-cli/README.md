# cloudcache-cli

Deploy your own content-addressed lazy build & dependency cache on Cloudflare Workers + R2:

```sh
npx cloudcache-cli create my-cache --domain cache.example.com
cd my-cache
bun install
bun run deploy
```

Set a Bearer token secret (personal/public instance):

```sh
TOKEN=$(openssl rand -hex 32)
cf workers secrets update CLOUDCACHE_TOKEN --worker my-cache --type secret_text --text "$TOKEN"
```

For a team, put the domain behind a Cloudflare Access application and pass `--auth access --access-team <team>.cloudflareaccess.com --access-aud <AUD tag>`; the Worker verifies the Access token on every request.

The Worker is served only on your custom domain. To use the public `workers.dev` URL instead, pass `--workers-dev`.

Then point each machine at your instance once:

```sh
cloudcache config set --remote https://cache.example.com/api --token "$TOKEN"
```

Your instance also serves:

- a dashboard on `/` with storage by tool and tree, hit rates, and collection runs;
- a Bazel HTTP remote cache on `/bazel` (`--remote_cache=https://cache.example.com/bazel`).

Unused trees expire after 30 days; set `retentionDays` and `maxStorageGb` in `cloudflare.config.ts`.
