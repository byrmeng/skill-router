// State, class table, capability list and model ladder for the Gemini sub-agent.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const DEFAULTS = JSON.parse(fs.readFileSync(new URL("./defaults.json", import.meta.url), "utf8"));

const readJson = (f, fallback) => {
  try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return fallback; }
};
const writeJson = (f, data) => {
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const tmp = `${f}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n");
  fs.renameSync(tmp, f);
};

export function geminiFile() {
  const claude = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");
  const dir = process.env.SKILL_ROUTER_HOME || path.join(claude, "skill-router");
  return path.join(dir, "gemini.json");
}

export function loadState() {
  const base = { agy: {}, quota: null, classes: {}, learned: [], always: [], install: {} };
  const saved = readJson(geminiFile(), {});
  return { ...base, ...(saved && typeof saved === "object" ? saved : {}) };
}

export function saveState(state) {
  writeJson(geminiFile(), state);
}

export function classConfig(name, state) {
  const base = DEFAULTS.classes[name];
  if (!base) throw new Error(`unknown class: ${name}`);
  return structuredClone({ ...base, ...(state?.classes?.[name] || {}) });
}

const key = (job) => String(job).toLowerCase();

export function capabilities(state) {
  const learned = new Map((state?.learned || []).map((c) => [key(c.job), c]));
  const out = DEFAULTS.capabilities.map((c) => structuredClone(learned.get(key(c.job)) || c));
  const seen = new Set(out.map((c) => key(c.job)));
  for (const c of learned.values()) if (!seen.has(key(c.job))) out.push(structuredClone(c));
  return out;
}

export function learn(state, { job, cls, result, note }) {
  const now = new Date().toISOString();
  const status = result === "ok" ? "verified" : "failed";
  state.learned ||= [];
  let entry = state.learned.find((c) => key(c.job) === key(job));
  if (!entry) {
    const def = DEFAULTS.capabilities.find((c) => key(c.job) === key(job));
    entry = def
      ? { ...structuredClone(def), source: "learned", firstSeen: now }
      : { job, class: cls, source: "learned", firstSeen: now };
    state.learned.push(entry);
  }
  entry.status = status;
  entry.lastSeen = now;
  if (note !== undefined) entry.note = note;
  return entry;
}

export function nextModel(model) {
  const m = /^(gemini-4-)(hydrogen|neon|carbon)-(low|medium|high|xhigh)$/.exec(String(model));
  if (!m) return null;
  const [, pre, tier, effort] = m;
  if (effort === "low") return `${pre}${tier}-medium`;
  if (effort === "medium") return `${pre}${tier}-high`;
  const next = { hydrogen: "neon", neon: "carbon" }[tier];
  return next ? `${pre}${next}-high` : null;
}
