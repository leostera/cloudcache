// The CloudCache dashboard (RFD0003): what an instance stores, on which tools and trees, how
// often it hits, and what collection freed. Rendered on the server and hydrated in the browser.

import { Button } from "@ui-sdk/react/button";
import { Input, InputClear, InputGroup } from "@ui-sdk/react/input";
import { Meter, MeterIndicator, MeterLabel, MeterTrack, MeterValue } from "@ui-sdk/react/meter";
import { SegmentedControl, SegmentedControlIndicator, SegmentedControlItem } from "@ui-sdk/react/segmented-control";
import { Tabs, TabsList, TabsPanel, TabsTab } from "@ui-sdk/react/tabs";
import { useMemo, useState, type ReactNode } from "react";
import { type LedgerStats, isLedgerStats, parseCollectionRun } from "../stats/stats.js";
import { formatBytes, formatPercent, formatRelative } from "./format.js";

/** A collection deletes at most a few thousand objects; past this it is reported as failed. */
const COLLECT_TIMEOUT_MS = 60_000;
const STATS_TIMEOUT_MS = 15_000;

export type DashboardProps = Readonly<{ stats: LedgerStats; instance: string }>;

const ALL_TOOLS = "all";

export function Dashboard(props: DashboardProps): ReactNode {
  const [stats, setStats] = useState(props.stats);
  const [status, setStatus] = useState<string | null>(null);

  const collect = async (): Promise<void> => {
    setStatus("Collecting…");
    try {
      const response = await fetch("/api/admin/collect", {
        method: "POST",
        headers: { "x-cloudcache-request": "1" },
        signal: AbortSignal.timeout(COLLECT_TIMEOUT_MS),
      });
      if (!response.ok) {
        setStatus(`Collection failed: ${response.status} ${await response.text()}`);
        return;
      }
      const body: unknown = await response.json();
      const run = parseCollectionRun(body);
      setStatus(
        body === null
          ? "Still indexing existing objects."
          : run === null
          ? "Collection finished, but its report could not be read."
          : `Freed ${formatBytes(run.bytesFreed)}: ${run.rootsExpired} roots expired, ${run.blobsDeleted} blobs deleted.`,
      );
      const refreshed = await fetch("/api/stats", { signal: AbortSignal.timeout(STATS_TIMEOUT_MS) });
      const next: unknown = refreshed.ok ? await refreshed.json() : null;
      if (isLedgerStats(next)) setStats(next);
    } catch (error) {
      setStatus(`Collection failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const { now } = stats;
  const packs = stats.blobs.find((b) => b.ns === "b") ?? { count: 0, bytes: 0 };
  const cas = stats.blobs.find((b) => b.ns === "cas") ?? { count: 0, bytes: 0 };
  const trees = stats.roots.find((r) => r.kind === "tree") ?? { count: 0, bytes: 0, hits: 0 };
  const actions = stats.roots.find((r) => r.kind === "action") ?? { count: 0, bytes: 0, hits: 0 };
  const stored = packs.bytes + cas.bytes + trees.bytes + actions.bytes;
  const lastRun = stats.runs[0];
  const retentionDays = Math.round(stats.policy.retentionMs / 86_400_000);

  return (
    <main className="cc">
      <header className="cc-header">
        <div>
          <h1>{props.instance}</h1>
          <p className="cc-muted">
            Trees expire after {retentionDays} days unused
            {stats.policy.maxStorageBytes === null ? "" : `, or sooner past ${formatBytes(stats.policy.maxStorageBytes)}`}.
            {" "}Next collection {stats.nextCollectionAt === null ? "not scheduled" : formatRelative(stats.nextCollectionAt, now)}.
          </p>
        </div>
        <Button onClick={collect} pendingAnnouncement="Collecting">
          Collect now
        </Button>
      </header>

      {status === null ? null : <p className="cc-status" role="status">{status}</p>}
      {stats.complete ? null : (
        <p className="cc-status">Indexing existing objects. Collection starts when indexing finishes.</p>
      )}

      {stats.policy.maxStorageBytes === null ? null : (
        <Meter className="cc-meter" value={stored} max={stats.policy.maxStorageBytes} format={(v: number) => `${formatBytes(v)} of ${formatBytes(stats.policy.maxStorageBytes ?? 0)}`}>
          <MeterLabel>Storage budget</MeterLabel>
          <MeterValue />
          <MeterTrack>
            <MeterIndicator />
          </MeterTrack>
        </Meter>
      )}

      <section className="cc-cards" aria-label="Summary">
        <Card label="Stored" value={formatBytes(stored)} detail={`${packs.count + cas.count} blobs`} />
        <Card label="Trees" value={String(trees.count)} detail={`${formatBytes(packs.bytes)} in packs`} />
        <Card label="Bazel actions" value={String(actions.count)} detail={`${formatBytes(cas.bytes)} in CAS`} />
        <Card
          label="Unreferenced"
          value={formatBytes(stats.unreferenced.bytes)}
          detail={`${stats.unreferenced.count} blobs, deleted once a day old`}
        />
        <Card
          label="Last collection"
          value={lastRun ? formatBytes(lastRun.bytesFreed) : "—"}
          detail={lastRun ? `freed ${formatRelative(lastRun.startedAt, now)}` : "not run yet"}
        />
      </section>

      <Tabs defaultValue="tools" className="cc-tabs">
        <TabsList aria-label="Usage">
          <TabsTab value="tools">Tools</TabsTab>
          <TabsTab value="trees">
            Trees <span className="cc-count">{trees.count}</span>
          </TabsTab>
          <TabsTab value="collections">Collections</TabsTab>
        </TabsList>
        <TabsPanel value="tools">
          <ToolsTable stats={stats} />
        </TabsPanel>
        <TabsPanel value="trees">
          <TreesTable stats={stats} />
        </TabsPanel>
        <TabsPanel value="collections">
          <RunsTable stats={stats} />
        </TabsPanel>
      </Tabs>
    </main>
  );
}

function Card(props: { label: string; value: string; detail: string }): ReactNode {
  return (
    <div className="cc-card">
      <div className="cc-muted">{props.label}</div>
      <div className="cc-card-value">{props.value}</div>
      <div className="cc-muted">{props.detail}</div>
    </div>
  );
}

function Empty(props: { columns: number; children: ReactNode }): ReactNode {
  return (
    <tr>
      <td colSpan={props.columns} className="cc-empty">
        {props.children}
      </td>
    </tr>
  );
}

function ToolsTable({ stats }: { stats: LedgerStats }): ReactNode {
  return (
    <table className="cc-table">
      <thead>
        <tr>
          <th>Tool</th>
          <th className="n">Roots</th>
          <th className="n">Stored</th>
          <th className="n">Hits 7d</th>
          <th className="n">Misses 7d</th>
          <th className="n">Hit rate</th>
          <th className="n">Last used</th>
        </tr>
      </thead>
      <tbody>
        {stats.tools.length === 0 ? (
          <Empty columns={7}>Nothing cached yet.</Empty>
        ) : (
          stats.tools.map((t) => (
            <tr key={t.tool}>
              <td>{t.tool}</td>
              <td className="n">{t.roots}</td>
              <td className="n">{formatBytes(t.bytes)}</td>
              <td className="n">{t.hits7d}</td>
              <td className="n">{t.misses7d}</td>
              <td className="n">{formatPercent(t.hits7d, t.hits7d + t.misses7d)}</td>
              <td className="n">{t.lastUsedAt === null ? "—" : formatRelative(t.lastUsedAt, stats.now)}</td>
            </tr>
          ))
        )}
      </tbody>
    </table>
  );
}

function TreesTable({ stats }: { stats: LedgerStats }): ReactNode {
  const [query, setQuery] = useState("");
  const [tool, setTool] = useState<string | null>(ALL_TOOLS);
  const tools = useMemo(() => [...new Set(stats.trees.map((t) => t.tool))].sort((a, b) => a.localeCompare(b)), [stats.trees]);
  const visible = stats.trees.filter(
    (t) => (tool === ALL_TOOLS || tool === null || t.tool === tool) && t.name.includes(query.trim()),
  );

  return (
    <>
      <div className="cc-toolbar">
        <InputGroup>
          <Input
            type="search"
            aria-label="Filter trees"
            placeholder="Filter trees"
            value={query}
            onChange={(e) => setQuery(e.currentTarget.value)}
          />
          <InputClear aria-label="Clear filter" onClick={() => setQuery("")} />
        </InputGroup>
        {tools.length > 1 ? (
          <SegmentedControl aria-label="Tool" value={tool} onValueChange={setTool}>
            <SegmentedControlIndicator />
            <SegmentedControlItem value={ALL_TOOLS}>All</SegmentedControlItem>
            {tools.map((t) => (
              <SegmentedControlItem key={t} value={t}>
                {t}
              </SegmentedControlItem>
            ))}
          </SegmentedControl>
        ) : null}
      </div>
      <table className="cc-table">
        <thead>
          <tr>
            <th>Tree</th>
            <th className="n">Size</th>
            <th className="n" title="Bytes no other tree references: what expiring this tree frees">
              Only here
            </th>
            <th className="n">Blobs</th>
            <th className="n">Hits</th>
            <th className="n">Last used</th>
            <th className="n">Expires</th>
          </tr>
        </thead>
        <tbody>
          {visible.length === 0 ? (
            <Empty columns={7}>
              {stats.trees.length === 0 ? "No trees yet. Run an install through the CloudCache shims." : "No trees match."}
            </Empty>
          ) : (
            visible.map((t) => (
              <tr key={t.name}>
                <td className="mono" title={t.name}>
                  {t.name}
                </td>
                <td className="n">{formatBytes(t.bytes + t.manifestBytes)}</td>
                <td className="n">{formatBytes(t.exclusiveBytes)}</td>
                <td className="n">{t.blobs}</td>
                <td className="n">{t.hits}</td>
                <td className="n">{formatRelative(t.lastUsedAt, stats.now)}</td>
                <td className="n">{formatRelative(t.expiresAt, stats.now)}</td>
              </tr>
            ))
          )}
        </tbody>
      </table>
    </>
  );
}

function RunsTable({ stats }: { stats: LedgerStats }): ReactNode {
  return (
    <table className="cc-table">
      <thead>
        <tr>
          <th>When</th>
          <th className="n">Roots expired</th>
          <th className="n">Blobs deleted</th>
          <th className="n">Freed</th>
          <th className="n">Took</th>
        </tr>
      </thead>
      <tbody>
        {stats.runs.length === 0 ? (
          <Empty columns={5}>No collection has run yet.</Empty>
        ) : (
          stats.runs.map((r) => (
            <tr key={r.startedAt}>
              <td>{formatRelative(r.startedAt, stats.now)}</td>
              <td className="n">{r.rootsExpired}</td>
              <td className="n">{r.blobsDeleted}</td>
              <td className="n">{formatBytes(r.bytesFreed)}</td>
              <td className="n">{r.finishedAt - r.startedAt} ms</td>
            </tr>
          ))
        )}
      </tbody>
    </table>
  );
}
