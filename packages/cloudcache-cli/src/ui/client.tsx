// Browser entry: hydrates the server-rendered dashboard with the same props.

import { hydrateRoot } from "react-dom/client";
import { isLedgerStats } from "../stats/stats.js";
import { Dashboard } from "./Dashboard.js";

const root = document.getElementById("cloudcache");
const data = document.getElementById("cloudcache-props");
const props: unknown = data?.textContent ? JSON.parse(data.textContent) : null;
// The server embeds { stats, instance }; anything else leaves the server-rendered page as it is.
if (root && typeof props === "object" && props !== null && "stats" in props && "instance" in props) {
  const { stats, instance } = props;
  if (isLedgerStats(stats) && typeof instance === "string") hydrateRoot(root, <Dashboard stats={stats} instance={instance} />);
}
