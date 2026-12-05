// `cloudcache create <directory>`: scaffolds a small project that deploys a CloudCache Worker +
// R2 bucket to your own Cloudflare account using the `cf` CLI.

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import type { CloudCacheAuth } from "./cloudflare.js";

/** Tooling versions this release is tested with. */
const TOOLING = {
  "@cloudflare/vite-plugin": "2.0.0-rc.9",
  cf: "^1.0.0-rc.7",
  vite: "^8.4.1",
} as const;

const WORKER_NAME = /^[a-z0-9](?:[a-z0-9-]{0,55}[a-z0-9])?$/; // leaves room for "-blobs"
const HOSTNAME = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/i;

export type CreateOptions = Readonly<{
  directory: string;
  name?: string;
  domain?: string;
  auth?: CloudCacheAuth;
}>;

export type Created = Readonly<{
  directory: string;
  name: string;
  auth: CloudCacheAuth;
  domain?: string;
  files: readonly string[];
}>;

export function packageVersion(): string {
  const raw: unknown = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  if (typeof raw !== "object" || raw === null || !("version" in raw) || typeof raw.version !== "string") {
    throw new Error("package.json is missing a string version");
  }
  return raw.version;
}

/** A Worker name from a directory name: `my_cache` -> `my-cache`. */
export function workerNameFor(directory: string): string {
  return basename(resolve(directory)).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

export function createInstance(options: CreateOptions): Created {
  const directory = resolve(options.directory);
  const name = options.name ?? workerNameFor(directory);
  const auth: CloudCacheAuth = options.auth ?? "token";
  if (!WORKER_NAME.test(name)) {
    throw new RangeError(
      `${JSON.stringify(name)} is not a usable Worker name: use 1 to 57 lowercase letters, digits and hyphens (--name)`,
    );
  }
  if (options.domain !== undefined && !HOSTNAME.test(options.domain)) {
    throw new RangeError(
      `${JSON.stringify(options.domain)} is not a valid hostname (e.g. cloudcache.example.com)`,
    );
  }
  if (auth !== "token" && auth !== "access") {
    throw new RangeError(`--auth must be "token" or "access", got ${JSON.stringify(auth)}`);
  }
  if (existsSync(directory) && (!statSync(directory).isDirectory() || readdirSync(directory).length > 0)) {
    throw new RangeError(`${directory} already exists and is not an empty directory`);
  }

  const files = templates({ name, version: packageVersion(), auth, ...(options.domain === undefined ? {} : { domain: options.domain }) });
  mkdirSync(directory, { recursive: true });
  for (const [file, contents] of Object.entries(files)) {
    writeFileSync(join(directory, file), contents);
  }
  return {
    directory,
    name,
    auth,
    ...(options.domain === undefined ? {} : { domain: options.domain }),
    files: Object.keys(files),
  };
}

export function templates(input: Readonly<{
  name: string;
  version: string;
  auth: CloudCacheAuth;
  domain?: string;
}>): Readonly<Record<string, string>> {
  const { name, version, auth, domain } = input;
  const domainLine = domain === undefined
    ? `    // Optional custom domain on one of your Cloudflare zones (defaults to workers.dev when omitted):\n    // domain: "cloudcache.example.com",`
    : `    domain: ${JSON.stringify(domain)},`;
  const remoteBase = domain === undefined ? `https://${name}.<your-subdomain>.workers.dev` : `https://${domain}`;
  const authSteps = auth === "token"
    ? `### 1. Set your API token secret

\`\`\`sh
# Generate a secret token and store it on the Worker
TOKEN=$(openssl rand -hex 32)
cf workers secrets update CLOUDCACHE_TOKEN --worker ${name} --type secret_text --text "$TOKEN"
\`\`\`

### 2. Point this machine at your CloudCache instance

\`\`\`sh
cloudcache config set \\
  --remote ${remoteBase}/api \\
  --token "$TOKEN" \\
  --max-cache-mb 51200
\`\`\``
    : `### 1. Protect the hostname with Cloudflare Access

Attach a Cloudflare Access application to \`${domain ?? `${name}.<your-subdomain>.workers.dev`}\`
allowing your team. The Worker rejects any \`/api/*\` request without a Cloudflare Access identity header.

### 2. Point this machine at your CloudCache instance

\`\`\`sh
cloudcache config set \\
  --remote ${remoteBase}/api \\
  --access-app ${remoteBase} \\
  --max-cache-mb 51200
\`\`\``;

  return {
    "package.json": `${JSON.stringify({
      name,
      private: true,
      type: "module",
      scripts: {
        dev: "cf dev",
        build: "cf build",
        deploy: "cf deploy",
        types: "cf workers types",
      },
      dependencies: {
        "cloudcache-cli": `^${version}`,
      },
      devDependencies: TOOLING,
    }, null, 2)}\n`,

    "index.ts": `// This Worker is your CloudCache instance: the dashboard on /, the content-addressed R2 blob &
// tree API on /api/*, the Bazel remote cache on /bazel/*, and the usage ledger Durable Object
// that runs retention. All of it comes from the \`cloudcache-cli\` package, so upgrading is just a
// version bump and \`cf deploy\`.
export { default, CloudCacheLedger } from "cloudcache-cli/server";
`,

    "cloudflare.config.ts": `import { defineConfig } from "cf/config";
import { cloudcache } from "cloudcache-cli/cloudflare";
import * as entrypoint from "./index.ts" with { type: "cf-worker" };

export default defineConfig({
  worker: cloudcache({
    // Worker name and default R2 bucket (\`${name}-blobs\`). Never change once there is data.
    name: ${JSON.stringify(name)},
    entrypoint,
${domainLine}
    // Authentication for /api/*:
    // - "token":  Bearer token via \`cf workers secrets update\` (CLOUDCACHE_TOKEN)
    // - "access": Cloudflare Access identity header (for team/internal deployments)
    auth: ${JSON.stringify(auth)},
    // Trees and Bazel actions unused for this many days are collected (default 30).
    // retentionDays: 30,
    // Optional storage budget: least recently used trees are collected first when exceeded.
    // maxStorageGb: 500,
  }),
});
`,

    "vite.config.ts": `import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";

// \`cf dev\` and \`cf build\` run through Vite.
export default defineConfig({ plugins: [cloudflare()] });
`,

    "tsconfig.json": `${JSON.stringify({
      compilerOptions: {
        target: "ES2024",
        module: "ESNext",
        moduleResolution: "Bundler",
        allowImportingTsExtensions: true,
        strict: true,
        noEmit: true,
        skipLibCheck: true,
        types: [],
      },
      include: ["*.ts", ".cloudflare/types/**/*.d.ts"],
    }, null, 2)}\n`,

    ".gitignore": "node_modules/\n.cloudflare/\ndist/\n",

    "README.md": `# ${name}

A [CloudCache](https://github.com/leostera/cloudcache) instance running in your own Cloudflare account
(Workers + R2).

## Deploy

\`\`\`sh
bun install
bun run deploy
\`\`\`

The first \`cf deploy\` creates the Worker \`${name}\` and R2 bucket \`${name}-blobs\`.
\`/api/*\` fails closed (\`503\`) until auth is configured.

${authSteps}

## Dashboard

Open ${remoteBase}/ to see storage by tool and tree, hit rates, and collection runs.${auth === "token" ? " Your browser asks for a password: use the token (any username)." : ""}

## Bazel remote cache

\`\`\`sh
# .bazelrc
build --remote_cache=${remoteBase}/bazel
${auth === "token" ? "build --remote_header=Authorization=Bearer <token>" : "build --remote_header=CF-Access-Client-Id=<id> --remote_header=CF-Access-Client-Secret=<secret>"}
build --remote_download_minimal
\`\`\`

## Upgrade

\`\`\`sh
bun add cloudcache-cli@latest
bun run deploy
\`\`\`
`,
  };
}

const USAGE = `Usage: cloudcache-cli create <directory> [--name <worker-name>] [--domain <hostname>] [--auth token|access]

Creates a small project that deploys a CloudCache Worker + R2 bucket to your Cloudflare account
using the \`cf\` CLI. The Worker name defaults to the directory name.`;

export function main(argv: readonly string[], userAgent = process.env["npm_config_user_agent"] ?? ""): number {
  const [command, ...rest] = argv;
  if (command === undefined || command === "-h" || command === "--help") {
    process.stdout.write(`${USAGE}\n`);
    return command === undefined ? 2 : 0;
  }
  if (command === "-v" || command === "--version") {
    process.stdout.write(`${packageVersion()}\n`);
    return 0;
  }
  if (command !== "create") {
    console.error(`Unknown command ${JSON.stringify(command)}.\n\n${USAGE}`);
    return 2;
  }

  let directory: string | undefined;
  let name: string | undefined;
  let domain: string | undefined;
  let auth: CloudCacheAuth | undefined;

  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === undefined) break;
    if (arg === "--name") name = rest[++i];
    else if (arg.startsWith("--name=")) name = arg.slice("--name=".length);
    else if (arg === "--domain") domain = rest[++i];
    else if (arg.startsWith("--domain=")) domain = arg.slice("--domain=".length);
    else if (arg === "--auth") auth = rest[++i] as CloudCacheAuth;
    else if (arg.startsWith("--auth=")) auth = arg.slice("--auth=".length) as CloudCacheAuth;
    else if (!arg.startsWith("-") && directory === undefined) directory = arg;
    else {
      console.error(`Unexpected argument ${JSON.stringify(arg)}.\n\n${USAGE}`);
      return 2;
    }
  }
  if (directory === undefined) {
    console.error(USAGE);
    return 2;
  }

  let created: Created;
  try {
    created = createInstance({
      directory,
      ...(name === undefined ? {} : { name }),
      ...(domain === undefined ? {} : { domain }),
      ...(auth === undefined ? {} : { auth }),
    });
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    console.error(`cloudcache: ${error.message}`);
    return 1;
  }

  const run = userAgent.startsWith("bun")
    ? "bun"
    : userAgent.startsWith("pnpm")
      ? "pnpm"
      : userAgent.startsWith("yarn")
        ? "yarn"
        : "npm";
  const where = relative(process.cwd(), created.directory) || ".";
  const nextAuth = created.auth === "token"
    ? `  cf workers secrets update CLOUDCACHE_TOKEN --worker ${created.name} --type secret_text --text "$(openssl rand -hex 32)"`
    : `  # Attach a Cloudflare Access app to your domain, then run \`cloudcache config set --access-app ...\``;

  process.stdout.write(`Created ${where}: the CloudCache instance "${created.name}" (auth: ${created.auth}).

  cd ${where}
  ${run} install
  ${run} run deploy
${nextAuth}

See ${where}/README.md for machine setup with \`cloudcache config set\`.\n`);
  return 0;
}
