// Browser entry: hydrates the server-rendered dashboard with the same props.

import { hydrateRoot } from "react-dom/client";
import { Dashboard, type DashboardProps } from "./Dashboard.js";

const root = document.getElementById("cloudcache");
const data = document.getElementById("cloudcache-props");
if (root && data?.textContent) {
  hydrateRoot(root, <Dashboard {...(JSON.parse(data.textContent) as DashboardProps)} />);
}
