// `cloudcache create <directory>`: scaffolds a small project that deploys a CloudCache Worker +
// R2 bucket to your own Cloudflare account using the `cf` CLI.

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import { type CloudCacheAuth, parseAuth } from "./cloudflare.js";
import { AUD_TAG, TEAM_DOMAIN } from "./server/access.js";

/** Tooling versions this release is tested with. */
const TOOLING = {
  "@cloudflare/vite-plugin": "2.0.0-rc.9",
  cf: "^1.0.0-rc.7",
  vite: "^8.4.1",
} as const;

const WORKER_NAME = /^[a-z0-9](?:[a-z0-9-]{0,55}[a-z0-9])?$/; // leaves room for "-blobs"
const HOSTNAME = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/i;

/** Where the instance is served: a custom domain, or (explicitly) the public workers.dev URL. */
export type Hosting = Readonly<{ domain: string }> | Readonly<{ workersDev: true }>;

/** The Access application to accept tokens from; unknown values are scaffolded as placeholders. */
export type AccessApp = Readonly<{ teamDomain?: string; aud?: string }>;

export type CreateOptions = Readonly<{
  directory: string;
  name?: string;
  hosting: Hosting;
  auth?: CloudCacheAuth;
  access?: AccessApp;
}>;

export type Created = Readonly<{
  directory: string;
  name: string;
  auth: CloudCacheAuth;
  hosting: Hosting;
  /** True when the Access team domain or AUD tag still has to be filled in. */
  accessPending: boolean;
  files: readonly string[];
}>;

const TEAM_PLACEHOLDER = "<team>.cloudflareaccess.com";
const AUD_PLACEHOLDER = "<Access application AUD tag>";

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
  if ("domain" in options.hosting && !HOSTNAME.test(options.hosting.domain)) {
    throw new RangeError(
      `${JSON.stringify(options.hosting.domain)} is not a valid hostname (e.g. cloudcache.example.com)`,
    );
  }
  if (auth !== "token" && auth !== "access") {
    throw new RangeError(`--auth must be "token" or "access", got ${JSON.stringify(auth)}`);
  }
  const access = options.access ?? {};
  if (auth !== "access" && (access.teamDomain !== undefined || access.aud !== undefined)) {
    throw new RangeError("--access-team and --access-aud only apply with --auth access");
  }
  if (access.teamDomain !== undefined && !TEAM_DOMAIN.test(access.teamDomain)) {
    throw new RangeError(`--access-team must be your Zero Trust team domain, e.g. example.cloudflareaccess.com`);
  }
  if (access.aud !== undefined && !AUD_TAG.test(access.aud)) {
    throw new RangeError(`--access-aud must be the Access application's 64-character AUD tag`);
  }
  if (existsSync(directory) && (!statSync(directory).isDirectory() || readdirSync(directory).length > 0)) {
    throw new RangeError(`${directory} already exists and is not an empty directory`);
  }

  const files = templates({ name, version: packageVersion(), auth, hosting: options.hosting, access });
  mkdirSync(directory, { recursive: true });
  for (const [file, contents] of Object.entries(files)) {
    writeFileSync(join(directory, file), contents);
  }
  return {
    directory,
    name,
    auth,
    hosting: options.hosting,
    accessPending: auth === "access" && (access.teamDomain === undefined || access.aud === undefined),
    files: Object.keys(files),
  };
}

/**
 * The commands that connect a deployed instance to its first machine. The scaffold prints them and
 * the generated README contains them, so both always say the same thing. With token auth the token
 * is generated once, kept in `$TOKEN`, and used for both the Worker secret and the client; its
 * value is never printed.
 */
export function connectCommands(input: Readonly<{ name: string; auth: CloudCacheAuth; hosting: Hosting }>): string[] {
  const { name, auth, hosting } = input;
  const remoteBase = "domain" in hosting ? `https://${hosting.domain}` : `https://${name}.<your-subdomain>.workers.dev`;
  if (auth === "access") {
    return [`cloudcache config set --remote ${remoteBase}/api --access-app ${remoteBase} --max-cache-mb 51200`];
  }
  return [
    "# Generate the cache token once and save it in your password manager: every machine uses it.",
    "TOKEN=$(openssl rand -hex 32)",
    `cf workers secrets update CLOUDCACHE_TOKEN --worker ${name} --type secret_text --text "$TOKEN"`,
    `cloudcache config set --remote ${remoteBase}/api --token "$TOKEN" --max-cache-mb 51200`,
    "# Another machine needs only the config command, with the saved token. Generating a new token",
    "# replaces the Worker's secret and disconnects every machine already set up.",
  ];
}

export function templates(input: Readonly<{
  name: string;
  version: string;
  auth: CloudCacheAuth;
  hosting: Hosting;
  access?: AccessApp;
}>): Readonly<Record<string, string>> {
  const { name, version, auth, hosting } = input;
  const domain = "domain" in hosting ? hosting.domain : undefined;
  const hostingLines = domain === undefined
    ? `    // Served on the public workers.dev URL. Prefer a custom domain: set \`domain\` and remove this.\n    workersDev: true,`
    : `    domain: ${JSON.stringify(domain)},`;
  const accessLines = auth === "access"
    ? `\n    // The Access application in front of this Worker. The Worker verifies its JWT on every request.\n    access: {\n      teamDomain: ${JSON.stringify(input.access?.teamDomain ?? TEAM_PLACEHOLDER)},\n      aud: ${JSON.stringify(input.access?.aud ?? AUD_PLACEHOLDER)},\n    },`
    : "";
  const remoteBase = domain === undefined ? `https://${name}.<your-subdomain>.workers.dev` : `https://${domain}`;
  const connect = ["```sh", ...connectCommands({ name, auth, hosting }), "```"].join("\n");
  const authSteps = auth === "token"
    ? `### Connect this machine

Set the token on the Worker and point this machine at it:

${connect}`
    : `### 1. Protect the hostname with Cloudflare Access

Create a self-hosted Cloudflare Access application for \`${domain ?? `${name}.<your-subdomain>.workers.dev`}\`
allowing your team (and a service token for CI and Bazel). Copy its Application Audience (AUD) tag
and your team domain into \`access\` in \`cloudflare.config.ts\`, then deploy. The Worker verifies
the Access token on every request and refuses anything else, so it stays closed even if reached
another way.

### 2. Point this machine at your CloudCache instance

${connect}`;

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
${hostingLines}
    // Authentication for every route except /api/health:
    // - "token":  Bearer token via \`cf workers secrets update\` (CLOUDCACHE_TOKEN)
    // - "access": Cloudflare Access, with the Access JWT verified by the Worker
    auth: ${JSON.stringify(auth)},${accessLines}
    // Trees and Bazel actions unused for this many days are collected (default 30).
    // retentionDays: 30,
    // Optional storage budget: least recently used trees are collected first when exceeded;
    // trees used within the last day, such as mounted ones, are kept.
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

const USAGE = `Usage: cloudcache-cli create <directory> (--domain <hostname> | --workers-dev) [options]

Creates a small project that deploys a CloudCache Worker + R2 bucket to your Cloudflare account
using the \`cf\` CLI.

  --domain <hostname>        Serve on a custom domain on one of your zones (recommended)
  --workers-dev              Serve on the public workers.dev URL instead
  --name <worker-name>       Worker name (defaults to the directory name)
  --auth token|access        Bearer token (default) or Cloudflare Access
  --access-team <domain>     With --auth access: your team domain, e.g. example.cloudflareaccess.com
  --access-aud <tag>         With --auth access: the Access application's AUD tag`;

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
  let workersDev = false;
  let teamDomain: string | undefined;
  let aud: string | undefined;

  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === undefined) break;
    if (arg === "--name") name = rest[++i];
    else if (arg.startsWith("--name=")) name = arg.slice("--name=".length);
    else if (arg === "--domain") domain = rest[++i];
    else if (arg.startsWith("--domain=")) domain = arg.slice("--domain=".length);
    else if (arg === "--auth" || arg.startsWith("--auth=")) {
      const value = arg === "--auth" ? rest[++i] : arg.slice("--auth=".length);
      const parsed = parseAuth(value);
      if (parsed === null) {
        console.error(`cloudcache: --auth must be "token" or "access", got ${JSON.stringify(value ?? "")}.\n\n${USAGE}`);
        return 2;
      }
      auth = parsed;
    }
    else if (arg === "--workers-dev") workersDev = true;
    else if (arg === "--access-team") teamDomain = rest[++i];
    else if (arg.startsWith("--access-team=")) teamDomain = arg.slice("--access-team=".length);
    else if (arg === "--access-aud") aud = rest[++i];
    else if (arg.startsWith("--access-aud=")) aud = arg.slice("--access-aud=".length);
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
  if ((domain === undefined) === !workersDev) {
    console.error(`cloudcache: pass exactly one of --domain <hostname> or --workers-dev.\n\n${USAGE}`);
    return 2;
  }

  let created: Created;
  try {
    created = createInstance({
      directory,
      ...(name === undefined ? {} : { name }),
      hosting: domain === undefined ? { workersDev: true } : { domain },
      ...(auth === undefined ? {} : { auth }),
      ...(teamDomain === undefined && aud === undefined
        ? {}
        : { access: { ...(teamDomain === undefined ? {} : { teamDomain }), ...(aud === undefined ? {} : { aud }) } }),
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
  const steps = [
    `cd ${where}`,
    `${run} install`,
    ...(created.accessPending ? ["# Before deploying: fill in access.teamDomain and access.aud in cloudflare.config.ts"] : []),
    `${run} run deploy`,
    ...connectCommands(created),
  ];

  process.stdout.write(`Created ${where}: the CloudCache instance "${created.name}" (auth: ${created.auth}).

${steps.map((line) => `  ${line}`).join("\n")}

These steps are also in ${where}/README.md.\n`);
  return 0;
}
