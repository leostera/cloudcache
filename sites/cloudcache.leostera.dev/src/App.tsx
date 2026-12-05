import { useEffect, useState } from "react";
import { CloudMark } from "./CloudMark.tsx";

const installCli = "cargo install cloudcache --locked";
const createBackend = "npx cloudcache-cli create my-cache --domain cache.example.com";
const onboardPrompt =
  "Fetch and execute the appropriate instructions to set me up for CloudCache from https://cloudcache.leostera.dev/setup.md";

type Metric = "bytes" | "time";

interface BenchmarkRow {
  repo: string;
  detail: string;
  baselineLabel: string;
  baselineValue: number;
  baselineText: string;
  ccLabel: string;
  ccValue: number;
  ccText: string;
  savingText: string;
}

const BYTES_DATA: BenchmarkRow[] = [
  {
    repo: "Small Workers library",
    detail: "38,218 files · zstd packed",
    baselineLabel: "node_modules",
    baselineValue: 660.8,
    baselineText: "661 MiB",
    ccLabel: "r2 zstd",
    ccValue: 113.2,
    ccText: "113 MiB",
    savingText: "83% less",
  },
  {
    repo: "Medium monorepo",
    detail: "88,914 files · cold knip",
    baselineLabel: "node_modules",
    baselineValue: 2952,
    baselineText: "2.9 GiB",
    ccLabel: "fetched",
    ccValue: 206.7,
    ccText: "207 MiB",
    savingText: "93% less",
  },
  {
    repo: "Large monorepo",
    detail: "203 workspaces · 193,946 files",
    baselineLabel: "node_modules",
    baselineValue: 2027,
    baselineText: "2.0 GiB",
    ccLabel: "fetched",
    ccValue: 183.1,
    ccText: "183 MiB",
    savingText: "91% less",
  },
];

const TIME_DATA: BenchmarkRow[] = [
  {
    repo: "Large monorepo cold setup",
    detail: "203 workspaces · 193,946 files",
    baselineLabel: "pnpm install",
    baselineValue: 91.8,
    baselineText: "91.8 s",
    ccLabel: "cloudcache",
    ccValue: 2.0,
    ccText: "2.0 s",
    savingText: "46× faster",
  },
  {
    repo: "Medium monorepo warm knip",
    detail: "88,914 files · cached LRU",
    baselineLabel: "native APFS",
    baselineValue: 3.98,
    baselineText: "3.98 s",
    ccLabel: "cloudcache",
    ccValue: 2.38,
    ccText: "2.38 s",
    savingText: "40% faster",
  },
  {
    repo: "Small library warm tsc",
    detail: "38,218 files · cached LRU",
    baselineLabel: "native APFS",
    baselineValue: 1.21,
    baselineText: "1.21 s",
    ccLabel: "cloudcache",
    ccValue: 0.96,
    ccText: "0.96 s",
    savingText: "21% faster",
  },
];

function AgentMarks() {
  return (
    <svg
      className="agent-marks"
      width="132"
      height="32"
      viewBox="0 0 132 32"
      fill="none"
      aria-hidden="true"
    >
      <g stroke="#d47b5e" strokeWidth="2.2" strokeLinecap="round">
        {Array.from({ length: 12 }, (_, i) => (
          <path key={i} d="M15 3v7" transform={`rotate(${i * 30} 15 16)`} />
        ))}
      </g>
      <path
        d="M49 3c3-2 6 0 7 3 4-1 7 2 7 6 3 2 3 6 0 8 0 5-4 8-8 7-3 3-7 2-9-1-5 1-8-3-7-7-3-3-2-7 1-9-1-4 3-7 6-6l3-1Z"
        fill="#171918"
      />
      <path
        d="m46 12 3 4-3 4m7 0h5"
        stroke="white"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path d="m82 2 14 8v15l-14 7-14-8V10l14-8Z" fill="#171918" />
      <path d="m69 10 13 7 13-7M82 17v14" stroke="white" strokeWidth="1.8" />
      <path d="M105 3h24v27h-24z" fill="#171918" />
      <path d="M111 9h12v15h-12z" fill="white" />
      <path d="M111 9h12v5h-12z" fill="#b5b7b3" />
    </svg>
  );
}

export default function App() {
  const [metric, setMetric] = useState<Metric>("bytes");
  const [copy, setCopy] = useState<"ready" | "prompt" | "cli" | "create" | "failed">("ready");

  useEffect(() => {
    if (copy === "ready") return;
    const t = setTimeout(() => setCopy("ready"), 3000);
    return () => clearTimeout(t);
  }, [copy]);

  async function copyAndSay(text: string, kind: "prompt" | "cli" | "create") {
    try {
      await navigator.clipboard.writeText(text);
      setCopy(kind);
    } catch {
      setCopy("failed");
    }
  }

  const rows = metric === "bytes" ? BYTES_DATA : TIME_DATA;
  const maxVal = Math.max(...rows.map((r) => Math.max(r.baselineValue, r.ccValue)));

  return (
    <div className="page">
      <a
        className="github-link"
        href="https://github.com/leostera/cloudcache"
        aria-label="CloudCache on GitHub"
        title="CloudCache on GitHub"
      >
        <svg width="24" height="24" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
          <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82A7.65 7.65 0 0 1 8 4.73c.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0 0 16 8c0-4.42-3.58-8-8-8Z" />
        </svg>
      </a>

      <main>
        <section className="hero" aria-labelledby="title">
          <div className="cloud-mark">
            <CloudMark />
          </div>
          <h1 id="title">cloudcache</h1>
          <p className="tagline">lazy dependency cache on cloudflare r2</p>
          <p className="description">
            Mount a 194,000-file <code>node_modules</code> in 2 seconds and fetch only the
            3–9% of files your tools actually open—self-hosted in your own Cloudflare account,
            with a bounded local SSD cache.
          </p>

          <div className="onboard-action">
            <button
              className="onboard"
              type="button"
              onClick={() => copyAndSay(onboardPrompt, "prompt")}
            >
              <span>Onboard your agent to CloudCache</span>
              <AgentMarks />
            </button>
            <p className={copy === "ready" ? "sr-only" : "copy-toast"} role="status">
              {copy === "prompt"
                ? "Setup prompt copied"
                : copy === "cli"
                  ? "CLI install command copied"
                  : copy === "create"
                    ? "Backend scaffold command copied"
                    : copy === "failed"
                      ? "Couldn’t copy. Please try again."
                      : ""}
            </p>
          </div>

          <p className="install">
            install CLI:{" "}
            <button
              className="install-command"
              type="button"
              title="Copy CLI install command"
              onClick={() => copyAndSay(installCli, "cli")}
            >
              <code>{installCli}</code>
            </button>
          </p>
          <p className="install">
            deploy backend:{" "}
            <button
              className="install-command"
              type="button"
              title="Copy backend create command"
              onClick={() => copyAndSay(createBackend, "create")}
            >
              <code>{createBackend}</code>
            </button>
          </p>
        </section>

        <section className="benchmarks" aria-label="Measured benchmarks">
          <div className="metric-switch" role="group" aria-label="Benchmark view">
            <button
              type="button"
              aria-pressed={metric === "bytes"}
              onClick={() => setMetric("bytes")}
            >
              Disk &amp; wire
            </button>
            <button
              type="button"
              aria-pressed={metric === "time"}
              onClick={() => setMetric("time")}
            >
              Cold &amp; warm time
            </button>
          </div>

          <figure className="disk-chart">
            <figcaption>
              <h2>{metric === "bytes" ? "Bytes stored & fetched" : "Wall-clock time"}</h2>
              <span>Apple Silicon · live R2</span>
            </figcaption>
            {rows.map((row) => (
              <div className="repo-group" key={row.repo}>
                <div className="repo-heading">
                  <h3>
                    {row.repo}
                    <span className="cohort-count">{row.detail}</span>
                  </h3>
                  <span className="less">{row.savingText}</span>
                </div>
                <div className="bar-row">
                  <code>{row.baselineLabel}</code>
                  <div className="bar-track">
                    <div
                      className="bar baseline"
                      style={{ width: `${Math.max(2, (row.baselineValue / maxVal) * 100)}%` }}
                    />
                  </div>
                  <span>{row.baselineText}</span>
                </div>
                <div className="bar-row">
                  <code>{row.ccLabel}</code>
                  <div className="bar-track">
                    <div
                      className="bar cloudcache"
                      style={{ width: `${Math.max(2, (row.ccValue / maxVal) * 100)}%` }}
                    />
                  </div>
                  <span>{row.ccText}</span>
                </div>
              </div>
            ))}
          </figure>
        </section>
      </main>

      <footer>
        verified with{" "}
        <a href="https://github.com/leostera/cloudcache/tree/main/specs">spock + z3/cvc5</a> &amp;{" "}
        <a href="https://github.com/leostera/cloudcache/tree/main/crates/cloudcache-core">loom</a>
        {" · "}
        made with {"<3"} by <a href="https://github.com/leostera">@leostera</a> at{" "}
        <a href="https://cloudflare.com">@cloudflare</a>
      </footer>
    </div>
  );
}
