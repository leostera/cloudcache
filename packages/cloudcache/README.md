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
