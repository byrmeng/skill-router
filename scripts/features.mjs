// skill-router: what the plugin can do, for people who just installed or updated it. Zero dependencies. Node 18+.
import fs from "node:fs";
const json = (rel) => JSON.parse(fs.readFileSync(new URL(rel, import.meta.url), "utf8"));
export const FEATURES = json("./features.json");
export const VERSION = json("../.claude-plugin/plugin.json").version;

const number = (v) => String(v).split(".").map((n) => Number(n) || 0);
const compare = (a, b) => {
  const [x, y] = [number(a), number(b)];
  return x[0] - y[0] || (x[1] || 0) - (y[1] || 0) || (x[2] || 0) - (y[2] || 0);
};

// Features that came after `seen`, up to this version. An unreadable version counts as 0.
export const newFeatures = (features, seen, version) => features.filter((f) => compare(f.since, seen) > 0 && compare(f.since, version) <= 0);
export const isNewer = (a, b) => compare(a, b) > 0;
