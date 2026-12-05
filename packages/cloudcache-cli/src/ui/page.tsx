// Server side of the dashboard: renders the HTML document and serves the hydration bundle and
// stylesheet, which are built into the package (assets.generated.ts) so an instance needs no
// static-assets binding.

import { renderToString } from "react-dom/server";
import type { LedgerStats } from "../server/ledger.js";
import { CLIENT_CSS, CLIENT_CSS_FILE, CLIENT_JS, CLIENT_JS_FILE } from "./assets.generated.js";
import { Dashboard, type DashboardProps } from "./Dashboard.js";

/** JSON safe to embed in a `<script>` element. */
function embedJson(value: unknown): string {
  return JSON.stringify(value).replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

export function renderDashboardPage(stats: LedgerStats, instance: string): string {
  const props: DashboardProps = { stats, instance };
  const body = renderToString(<Dashboard {...props} />);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(instance)} · CloudCache</title>
<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16'%3E%3Ccircle cx='8' cy='8' r='7' fill='%23f38020'/%3E%3C/svg%3E">
<link rel="stylesheet" href="/_ui/${CLIENT_CSS_FILE}">
</head>
<body>
<div id="cloudcache">${body}</div>
<script id="cloudcache-props" type="application/json">${embedJson(props)}</script>
<script type="module" src="/_ui/${CLIENT_JS_FILE}"></script>
</body>
</html>`;
}

export function uiAsset(file: string): { body: string; contentType: string } | null {
  if (file === CLIENT_JS_FILE) return { body: CLIENT_JS, contentType: "text/javascript; charset=utf-8" };
  if (file === CLIENT_CSS_FILE) return { body: CLIENT_CSS, contentType: "text/css; charset=utf-8" };
  return null;
}
