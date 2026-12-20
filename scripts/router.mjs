#!/usr/bin/env node
// skill-router: inventory installed Claude Code skills, keep a categorized
// catalog, and scope skills per project through skillOverrides/enabledPlugins.
// Zero dependencies. Node 18+.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { findAgy } from "./gemini/agy.mjs";
import { loadState, saveState } from "./gemini/store.mjs";
import { FEATURES, VERSION, isNewer, newFeatures } from "./features.mjs";

const HOME = os.homedir();
const CLAUDE_DIR = process.env.CLAUDE_CONFIG_DIR || path.join(HOME, ".claude");
const DATA_DIR = process.env.SKILL_ROUTER_HOME || path.join(CLAUDE_DIR, "skill-router");
const CATALOG = path.join(DATA_DIR, "catalog.json");
const CONFIG = path.join(DATA_DIR, "config.json");
const PROFILE_NAME = "skill-router.json";
const SELF_PLUGIN = "skill-router";

const DEFAULT_CONFIG = {
  // Always visible in every project, whatever the profile says.
  core: ["skill-router"],
  // Plugins that are never turned off (id without or with @marketplace).
  corePlugins: ["skill-router"],
  // How hidden user skills are hidden: "user-invocable-only" keeps /name working,
  // "off" removes them from the / menu too.
  hideMode: "user-invocable-only",
  // Suggest a profile when a session starts in a project that has none.
  suggestOnNewProject: true,
  // Projects where the suggestion is muted.
  ignoredProjects: [],
  // When a profiled project grows new languages/frameworks, or skills are
  // installed after its profile: "ask" (Claude offers), "auto" (add matching
  // skills automatically and report), or "off".
  growth: "ask",
  // In a profiled project, tell Claude at session start which kept skill to
  // invoke for which kind of task, so the user never has to name skills.
  playbook: true,
};

// ---------- small utils ----------
const readJson = (f, fallback) => {
  try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return fallback; }
};
const writeJson = (f, data) => {
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const tmp = `${f}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n");
  fs.renameSync(tmp, f);
};
const sha = (s) => crypto.createHash("sha256").update(s).digest("hex").slice(0, 16);
const loadConfig = () => ({ ...DEFAULT_CONFIG, ...readJson(CONFIG, {}) });
const norm = (p) => path.resolve(p).replace(/\\/g, "/").toLowerCase();
// "p@m" matches "p@m" and "p": plugins can be named with or without @marketplace.
const unitIn = (unit, list) => [...list].some((x) => x === unit || unit.split("@")[0] === x);

// Minimal frontmatter reader: top-level scalar keys, quoted strings, and
// folded/literal block scalars (>, >-, |, |-). Enough for SKILL.md headers.
export function parseFrontmatter(text) {
  const m = /^﻿?---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (!m) return {};
  const lines = m[1].split(/\r?\n/);
  const out = {};
  for (let i = 0; i < lines.length; i++) {
    const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(lines[i]);
    if (!kv) continue;
    const [, key, raw] = kv;
    let val = raw.trim();
    if (/^[>|][-+]?$/.test(val)) {
      const folded = val.startsWith(">");
      const block = [];
      while (i + 1 < lines.length && (/^\s+\S/.test(lines[i + 1]) || lines[i + 1].trim() === "")) {
        block.push(lines[++i].trim());
      }
      val = folded ? block.join(" ").replace(/\s+/g, " ").trim() : block.join("\n").trim();
    } else if (/^".*"$/.test(val) || /^'.*'$/.test(val)) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

function readSkill(dir) {
  const file = path.join(dir, "SKILL.md");
  if (!fs.existsSync(file)) return null;
  const fm = parseFrontmatter(fs.readFileSync(file, "utf8"));
  const description = [fm.description || "", fm.when_to_use || ""].join(" ").trim();
  return {
    name: fm.name || path.basename(dir),
    description,
    modelInvocable: String(fm["disable-model-invocation"]).toLowerCase() !== "true",
    descChars: description.length,
    path: dir,
  };
}

// ---------- inventory ----------
function scanUserSkills() {
  const root = path.join(CLAUDE_DIR, "skills");
  if (!fs.existsSync(root)) return [];
  const out = [];
  for (const d of fs.readdirSync(root, { withFileTypes: true })) {
    if (!d.isDirectory() && !d.isSymbolicLink()) continue;
    const s = readSkill(path.join(root, d.name));
    if (!s) continue; // e.g. account-synced container folders
    out.push({ id: `user:${d.name}`, key: d.name, source: "user", ...s });
  }
  return out;
}

function pluginSkillDirs(installPath) {
  const manifest = readJson(path.join(installPath, ".claude-plugin", "plugin.json"), {});
  let entries = manifest.skills ?? "./skills/";
  if (!Array.isArray(entries)) entries = [entries];
  const dirs = [];
  for (const e of entries) {
    const p = path.resolve(installPath, e);
    if (fs.existsSync(path.join(p, "SKILL.md"))) { dirs.push(p); continue; }
    if (!fs.existsSync(p)) continue;
    for (const d of fs.readdirSync(p, { withFileTypes: true })) {
      if (d.isDirectory() && fs.existsSync(path.join(p, d.name, "SKILL.md"))) dirs.push(path.join(p, d.name));
    }
  }
  return dirs;
}

function scanPlugins() {
  const installed = readJson(path.join(CLAUDE_DIR, "plugins", "installed_plugins.json"), { plugins: {} });
  const enabled = readJson(path.join(CLAUDE_DIR, "settings.json"), {}).enabledPlugins || {};
  const plugins = [];
  const skills = [];
  for (const [pid, installs] of Object.entries(installed.plugins || {})) {
    const inst = installs.find((x) => x.scope === "user") || installs[0];
    if (!inst) continue;
    const pSkills = pluginSkillDirs(inst.installPath).map(readSkill).filter(Boolean);
    // Globally disabled plugins are cataloged too, so a project can turn one on.
    plugins.push({ id: `plugin:${pid}`, key: pid, version: inst.version, skillCount: pSkills.length,
      descChars: pSkills.reduce((a, s) => a + (s.modelInvocable ? s.descChars : 0), 0),
      ...(enabled[pid] === false ? { globallyDisabled: true } : {}) });
    for (const s of pSkills) skills.push({ id: `plugin:${pid}:${path.basename(s.path)}`, key: pid, source: "plugin", plugin: pid, ...s });
  }
  return { plugins, skills };
}

export function inventory() {
  const user = scanUserSkills();
  const { plugins, skills } = scanPlugins();
  const items = [...user, ...skills].map((s) => ({ ...s, hash: sha(`${s.name}\n${s.description}`) }));
  return { items, plugins };
}

// Merge a fresh inventory into the catalog, keeping categories whose hash still matches.
function refreshCatalog() {
  const old = readJson(CATALOG, { items: {} });
  const { items, plugins } = inventory();
  const agy = findAgy();
  const next = { updatedAt: new Date().toISOString(), plugins, externalTools: { agy: { installed: !!agy, path: agy } }, items: {} };
  for (const it of items) {
    const prev = old.items?.[it.id];
    const keep = prev && prev.categorizedHash === it.hash
      ? { category: prev.category, tags: prev.tags, summary: prev.summary, categorizedHash: prev.categorizedHash, categorizedAt: prev.categorizedAt }
      : {};
    next.items[it.id] = { ...it, ...keep };
  }
  const removed = Object.keys(old.items || {}).filter((id) => !next.items[id]);
  const same = JSON.stringify({ ...old, updatedAt: 0 }) === JSON.stringify({ ...next, updatedAt: 0 });
  if (same) return { catalog: old, removed };
  writeJson(CATALOG, next);
  return { catalog: next, removed };
}

const pending = (cat) => Object.values(cat.items).filter((it) => it.categorizedHash !== it.hash);

// ---------- project helpers ----------
export function projectRoot(start) {
  let dir = path.resolve(start);
  for (;;) {
    if (fs.existsSync(path.join(dir, ".git"))) return dir;
    const up = path.dirname(dir);
    if (up === dir) return path.resolve(start);
    dir = up;
  }
}

const EXT_LANG = {
  ".ts": "typescript", ".tsx": "typescript", ".js": "javascript", ".jsx": "javascript", ".mjs": "javascript", ".cjs": "javascript",
  ".py": "python", ".go": "go", ".rs": "rust", ".java": "java", ".kt": "kotlin", ".swift": "swift", ".dart": "dart",
  ".cpp": "cpp", ".cc": "cpp", ".c": "c", ".h": "c/cpp", ".hpp": "cpp", ".ino": "arduino", ".cs": "csharp",
  ".rb": "ruby", ".php": "php", ".vue": "vue", ".svelte": "svelte", ".html": "html", ".css": "css", ".scss": "css",
  ".md": "markdown", ".mdx": "markdown", ".sql": "sql", ".sh": "shell", ".ps1": "powershell",
};
const MARKERS = {
  "package.json": "node", "pyproject.toml": "python", "requirements.txt": "python", "go.mod": "go", "Cargo.toml": "rust",
  "platformio.ini": "platformio", "library.properties": "arduino-library", "pubspec.yaml": "flutter", "Package.swift": "swift",
  "build.gradle": "gradle", "build.gradle.kts": "gradle", "pom.xml": "maven", "Dockerfile": "docker", "docker-compose.yml": "docker",
  "next.config.js": "nextjs", "next.config.mjs": "nextjs", "vite.config.ts": "vite", "vite.config.js": "vite", "astro.config.mjs": "astro",
  "tailwind.config.js": "tailwind", "tailwind.config.ts": "tailwind", "CMakeLists.txt": "cmake", "mkdocs.yml": "docs-site",
  "docusaurus.config.js": "docs-site", "mint.json": "docs-site", "docs.json": "docs-site", "electron-builder.yml": "electron",
  "app.json": "expo-or-rn", "Gemfile": "ruby", "composer.json": "php", ".github/workflows": "github-actions",
};
const SKIP = new Set(["node_modules", ".git", "dist", "build", "out", ".next", "venv", ".venv", "__pycache__", "target", ".pio", "vendor"]);

export function detect(dir) {
  const root = projectRoot(dir);
  const langs = {};
  let files = 0;
  const walk = (d, depth) => {
    if (depth > 4 || files > 5000) return;
    let ents = [];
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      if (e.isDirectory()) { if (!SKIP.has(e.name) && !e.name.startsWith(".")) walk(path.join(d, e.name), depth + 1); continue; }
      files++;
      const l = EXT_LANG[path.extname(e.name).toLowerCase()];
      if (l) langs[l] = (langs[l] || 0) + 1;
    }
  };
  walk(root, 0);
  const markers = Object.entries(MARKERS).filter(([f]) => fs.existsSync(path.join(root, f))).map(([, v]) => v);
  const pkg = readJson(path.join(root, "package.json"), null);
  const deps = pkg ? Object.keys({ ...pkg.dependencies, ...pkg.devDependencies }) : [];
  const readme = ["README.md", "readme.md", "README.MD"].map((f) => path.join(root, f)).find((f) => fs.existsSync(f));
  return {
    root, files,
    languages: Object.fromEntries(Object.entries(langs).sort((a, b) => b[1] - a[1]).slice(0, 10)),
    markers: [...new Set(markers)],
    dependencies: deps.slice(0, 60),
    readmeExcerpt: readme ? fs.readFileSync(readme, "utf8").slice(0, 800) : null,
    hasProfile: fs.existsSync(path.join(root, ".claude", PROFILE_NAME)),
  };
}

// ---------- signals: map detect() output onto the catalog's tag vocabulary ----------
const LANG_NORM = { "c/cpp": ["cpp"], c: ["c", "cpp"], arduino: ["cpp", "arduino"], markdown: [], shell: [], powershell: [] };
const DEP_FRAMEWORK = {
  react: "react", "react-dom": "react", next: "nextjs", vue: "vue", nuxt: "nuxt", svelte: "svelte", "@sveltejs/kit": "svelte",
  astro: "astro", "@angular/core": "angular", electron: "electron", "react-native": "react-native", expo: "expo",
  "react-native-reanimated": "reanimated", tailwindcss: "tailwind", "@playwright/test": "playwright", playwright: "playwright",
  motion: "motion", "framer-motion": "motion", gsap: "gsap", sonner: "sonner", express: "express", fastify: "fastify",
  "@nestjs/core": "nestjs", "three": "threejs", "monaco-editor": "monaco", serialport: "serialport", jest: "jest", vitest: "vitest",
  "@radix-ui/react-dialog": "radix", "shadcn": "shadcn",
};
const MARKER_FRAMEWORK = { nextjs: "nextjs", vite: "vite", astro: "astro", tailwind: "tailwind", electron: "electron",
  flutter: "flutter", "expo-or-rn": "react-native", platformio: "platformio", "arduino-library": "arduino", docker: "docker" };

export function signals(det) {
  const counted = Object.values(det.languages).reduce((a, b) => a + b, 0) || 1;
  const languages = new Set();
  for (const [l, n] of Object.entries(det.languages)) {
    if (n < 3 && n / counted < 0.05) continue; // ignore stray files
    for (const x of LANG_NORM[l] ?? [l]) languages.add(x);
  }
  const frameworks = new Set();
  for (const d of det.dependencies) if (DEP_FRAMEWORK[d]) frameworks.add(DEP_FRAMEWORK[d]);
  for (const m of det.markers) if (MARKER_FRAMEWORK[m]) frameworks.add(MARKER_FRAMEWORK[m]);
  const projectTypes = new Set();
  const ui = ["react", "vue", "svelte", "nextjs", "nuxt", "astro", "angular", "vite", "tailwind"].some((f) => frameworks.has(f))
    || (languages.has("html") && languages.has("css"));
  if (frameworks.has("electron")) projectTypes.add("desktop-app").add("electron");
  if (ui) projectTypes.add("web-app");
  if (["react-native", "expo", "flutter"].some((f) => frameworks.has(f))) projectTypes.add("mobile-app");
  if (languages.has("swift")) projectTypes.add("ios");
  if (["express", "fastify", "nestjs"].some((f) => frameworks.has(f))) projectTypes.add("api").add("backend");
  if (frameworks.has("platformio") || frameworks.has("arduino") || languages.has("arduino")) projectTypes.add("embedded").add("arduino");
  if (det.markers.includes("arduino-library")) projectTypes.add("library");
  if (det.markers.includes("docs-site")) projectTypes.add("docs-site");
  return { languages: [...languages].sort(), frameworks: [...frameworks].sort(), projectTypes: [...projectTypes].sort() };
}

const diffSignals = (cur, old) => Object.fromEntries(
  ["languages", "frameworks", "projectTypes"].map((k) => [k, cur[k].filter((v) => !(old?.[k] || []).includes(v))]));

function matches(item, sig) {
  const t = item.tags || {};
  if (t.scope === "on-demand" || !item.modelInvocable) return false;
  const hit = (a, b) => (a || []).some((v) => v !== "any" && b.includes(String(v).toLowerCase()));
  return hit(t.languages, sig.languages) || hit(t.frameworks, sig.frameworks) || hit(t.projectTypes, sig.projectTypes);
}

// What changed since the profile was applied, and which installed skills fit.
export function suggest(root) {
  const prof = readJson(path.join(root, ".claude", PROFILE_NAME), null);
  if (!prof) return { root, profile: false };
  const cat = readJson(CATALOG, null) || refreshCatalog().catalog;
  const cur = signals(detect(root));
  // Profiles written before snapshots existed: treat today's state as the baseline.
  const grown = diffSignals(cur, prof.signals || cur);
  const declined = prof.declined || [];
  const keep = new Set(prof.keep);
  // Values the user set by hand in the settings file: theirs, never suggested or reported.
  const settings = readJson(path.join(root, ".claude", prof.settingsFile), {});
  const manualUser = Object.keys(settings.skillOverrides || {}).filter((k) => !(k in (prof.wrote.skillOverrides || {})));
  const manualPlugins = Object.keys(settings.enabledPlugins || {}).filter((k) => !(k in (prof.wrote.enabledPlugins || {})));
  const hiddenUser = new Set(Object.keys(prof.wrote.skillOverrides || {}));
  const globallyOff = (cat.plugins || []).filter((p) => p.globallyDisabled).map((p) => p.key);
  const knownPlugins = new Set([...Object.keys(prof.wrote.enabledPlugins || {}), ...globallyOff]);
  const appliedAt = Date.parse(prof.appliedAt);

  const candidates = [], plugins = new Map(), unscoped = [];
  for (const it of Object.values(cat.items)) {
    const unit = it.source === "user" ? it.key : it.plugin;
    if (unitIn(unit, declined) || keep.has(unit) || unitIn(unit, prof.plugins)) continue;
    if (it.source === "user" ? manualUser.includes(unit) : manualPlugins.includes(unit)) continue;
    const isNew = it.source === "user" ? !hiddenUser.has(it.key) : !unitIn(it.plugin, knownPlugins);
    const newlyCategorized = it.categorizedAt && Date.parse(it.categorizedAt) > appliedAt;
    const reason = matches(it, grown) ? "project-grew" : (isNew || newlyCategorized) && matches(it, cur) ? "new-skill-fits" : null;
    if (isNew && !reason) { if (it.source === "user") unscoped.push(it.key); else unscoped.push(`plugin:${it.plugin}`); continue; }
    if (!reason) continue;
    if (it.source === "user") candidates.push({ key: it.key, category: it.category, reason });
    else plugins.set(it.plugin, [...(plugins.get(it.plugin) || []), it.name]);
  }
  return {
    root, grown, current: cur, candidates,
    plugins: [...plugins].map(([id, skills]) => ({ id, skills })),
    unscoped: [...new Set(unscoped)],
  };
}

// ---------- apply / reset ----------
function settingsFile(root, shared) {
  return path.join(root, ".claude", shared ? "settings.json" : "settings.local.json");
}

export function reset(root) {
  const profFile = path.join(root, ".claude", PROFILE_NAME);
  const prof = readJson(profFile, null);
  if (!prof) return { changed: false };
  const f = path.join(root, ".claude", prof.settingsFile);
  const exists = fs.existsSync(f);
  const s = readJson(f, {});
  for (const [k, v] of Object.entries(prof.wrote.skillOverrides || {})) {
    if (s.skillOverrides?.[k] === v) delete s.skillOverrides[k];
  }
  for (const [k, v] of Object.entries(prof.wrote.enabledPlugins || {})) {
    if (s.enabledPlugins?.[k] === v) delete s.enabledPlugins[k];
  }
  for (const k of ["skillOverrides", "enabledPlugins"]) if (s[k] && !Object.keys(s[k]).length) delete s[k];
  if (exists) writeJson(f, s);
  fs.rmSync(profFile);
  return { changed: true, settingsFile: f };
}

export function apply(root, { keep = [], plugins = [], shared = false, mode, declined } = {}) {
  const cfg = loadConfig();
  const hideMode = mode || cfg.hideMode;
  const cat = readJson(CATALOG, null) || refreshCatalog().catalog;
  const previous = readJson(path.join(root, ".claude", PROFILE_NAME), null);
  reset(root); // re-apply cleanly
  const keepSet = new Set([...keep, ...cfg.core]);
  const keepPlugins = [...plugins, ...cfg.corePlugins];

  const wrote = { skillOverrides: {}, enabledPlugins: {} };
  const userItems = Object.values(cat.items).filter((i) => i.source === "user");
  for (const it of userItems) {
    if (keepSet.has(it.key) || keepSet.has(it.name)) continue;
    wrote.skillOverrides[it.key] = hideMode;
  }
  for (const p of cat.plugins) {
    const kept = unitIn(p.key, keepPlugins) || p.key.split("@")[0] === SELF_PLUGIN;
    // Kept + globally off: turn it on here. Dropped + globally off: already off, nothing to write.
    if (kept === !p.globallyDisabled) continue;
    wrote.enabledPlugins[p.key] = kept;
  }

  const rel = shared ? "settings.json" : "settings.local.json";
  const f = settingsFile(root, shared);
  const s = readJson(f, {});
  // Never override a value the user set by hand.
  for (const [k, v] of Object.entries(wrote.skillOverrides)) {
    if (s.skillOverrides && k in s.skillOverrides) { delete wrote.skillOverrides[k]; continue; }
    (s.skillOverrides ||= {})[k] = v;
  }
  for (const [k, v] of Object.entries(wrote.enabledPlugins)) {
    if (s.enabledPlugins && k in s.enabledPlugins) { delete wrote.enabledPlugins[k]; continue; }
    (s.enabledPlugins ||= {})[k] = v;
  }
  writeJson(f, s);

  const offGlobally = new Set(cat.plugins.filter((p) => p.globallyDisabled).map((p) => p.key));
  const pluginOn = (pid, w) => (pid in w ? w[pid] : !offGlobally.has(pid));
  const visible = Object.values(cat.items).filter((i) =>
    i.modelInvocable && (i.source === "user" ? !(i.key in wrote.skillOverrides) : pluginOn(i.plugin, wrote.enabledPlugins)));
  const allInvocable = Object.values(cat.items).filter((i) => i.modelInvocable && (i.source === "user" || pluginOn(i.plugin, {})));
  const chars = (xs) => xs.reduce((a, i) => a + Math.min(i.descChars, 1536) + i.name.length, 0);
  const profile = {
    version: 1, appliedAt: new Date().toISOString(), settingsFile: rel,
    keep: [...keepSet], plugins: [...new Set(keepPlugins)], hideMode, wrote,
    signals: signals(detect(root)),
    declined: [...new Set([...(previous?.declined || []), ...(declined || [])])].filter((d) => !keepSet.has(d) && !unitIn(d, keepPlugins) && !keepPlugins.some((p) => unitIn(p, [d]))),
    estimate: { listingCharsBefore: chars(allInvocable), listingCharsAfter: chars(visible) },
  };
  writeJson(path.join(root, ".claude", PROFILE_NAME), profile);
  return profile;
}

// Re-apply an existing profile with extra skills/plugins (or none: refresh,
// which also hides skills installed after the profile was written).
export function extend(root, { keep = [], plugins = [], declined = [] } = {}) {
  const prof = readJson(path.join(root, ".claude", PROFILE_NAME), null);
  if (!prof) throw new Error(`no profile in ${root}; run apply first`);
  return apply(root, {
    keep: [...prof.keep, ...keep], plugins: [...prof.plugins, ...plugins],
    shared: prof.settingsFile === "settings.json", mode: prof.hideMode, declined,
  });
}

// ---------- playbook: tell Claude which kept skill to invoke for which task ----------
const WHEN = [
  ["principles", "every code change"],
  ["workflow", "new features or multi-step changes"],
  ["debugging", "bugs, errors, failing tests"],
  ["language", "writing or reviewing code in this project's languages"],
  ["framework", "framework-specific code"],
  ["frontend-design", "UI, layout, styling or visual changes"],
  ["animation", "adding or changing motion and transitions"],
  ["mobile", "mobile-specific UI"],
  ["testing-qa", "tests, QA passes, edge-case checks"],
  ["security", "security-sensitive code (user input, auth, secrets, IPC, network) and before installing a skill"],
  ["architecture", "architecture questions or changes that span many files"],
  ["code-review", "reviewing a change before it is merged"],
  ["docs-writing", "writing docs or READMEs"],
  ["data-viz", "charts and dashboards"],
  ["devops-release", "shipping, CI, releases"],
  ["office-docs", "producing .docx/.xlsx/.pptx/.pdf files"],
  ["media", "images and brand assets"],
  ["browser-automation", "driving a real browser"],
  ["research", "researching or learning a topic"],
  ["planning-product", "product or plan reviews"],
  ["agent-tooling", "configuring agents, skills or Claude Code"],
  ["productivity", "session utilities"],
  ["domain", "domain-specific tasks"],
];

export function playbook(root) {
  const prof = readJson(path.join(root, ".claude", PROFILE_NAME), null);
  if (!prof) return null;
  const cat = readJson(CATALOG, null) || refreshCatalog().catalog;
  const core = new Set(loadConfig().core);
  const keptPlugin = (pid) => unitIn(pid, prof.plugins);
  const groups = new Map();
  for (const it of Object.values(cat.items)) {
    const kept = it.source === "user" ? prof.keep.includes(it.key) : keptPlugin(it.plugin);
    if (!kept || !it.modelInvocable || (it.tags?.scope === "on-demand" && !core.has(it.key))) continue;
    if (it.key === SELF_PLUGIN || it.plugin?.split("@")[0] === SELF_PLUGIN) continue;
    const name = it.source === "user" ? it.key : `${it.plugin.split("@")[0]}:${it.name}`;
    const c = it.category || "uncategorized";
    groups.set(c, [...(groups.get(c) || []), name]);
  }
  if (!groups.size) return null;
  const known = new Set(WHEN.map(([c]) => c));
  const lines = [...WHEN.filter(([c]) => groups.has(c)), ...[...groups.keys()].filter((c) => !known.has(c)).map((c) => [c, c])]
    .map(([c, when]) => `- ${when}: ${groups.get(c).sort().join(", ")}`);
  return `<skill-router-playbook project="${path.basename(root)}">\n` +
    "REQUIRED for this project: before you start any task (including planning, reviewing or answering how to do something), " +
    "check the list below. If a line matches the task, your FIRST action is a Skill tool call for the fitting skill, " +
    "before reading or editing files. Do this on your own; the user will not name skills. " +
    "Where several skills fit, follow the user's routing rules (CLAUDE.md) and invoke the most specific one first. " +
    "If a task needs a skill hidden in this project (see `skill-router status`), say so and offer to add it.\n" +
    lines.join("\n") + "\n</skill-router-playbook>";
}

// Record the current signals without changing the profile's skills.
export function ack(root) {
  const f = path.join(root, ".claude", PROFILE_NAME);
  const prof = readJson(f, null);
  if (!prof) return null;
  prof.signals = signals(detect(root));
  writeJson(f, prof);
  return prof.signals;
}

const fmtGrown = (g) => Object.entries(g).filter(([, v]) => v.length).map(([k, v]) => `${k}: ${v.join(", ")}`).join("; ");

function growthMessages(root, mode) {
  const s = suggest(root);
  const units = [...s.candidates.map((c) => c.key), ...s.plugins.map((p) => p.id)];
  const out = [];
  if (units.length && mode === "auto") {
    extend(root, { keep: s.candidates.map((c) => c.key), plugins: s.plugins.map((p) => p.id) });
    out.push(`skill-router: added ${units.join(", ")} to this project's profile` +
      (fmtGrown(s.grown) ? ` (project now has ${fmtGrown(s.grown)})` : " (newly installed skills that fit)") +
      ". They load from the next session; tell the user in one line and mention they can say no to remove them.");
  } else if (units.length) {
    out.push(`skill-router: installed skills that are hidden here now fit this project: ${units.join(", ")}` +
      (fmtGrown(s.grown) ? ` (new in the project: ${fmtGrown(s.grown)})` : "") +
      ". At a natural point, offer once to add them (skill-router add) or decline them (skill-router decline).");
  } else if (s.unscoped.length) {
    if (mode === "auto") extend(root);
    else out.push(`skill-router: ${s.unscoped.length} skill(s) installed after this project's profile are loaded here but do not match it ` +
      `(${s.unscoped.slice(0, 8).join(", ")}). Offer once to refresh the profile (skill-router refresh) to hide them.`);
  } else if (fmtGrown(s.grown)) {
    ack(root); // project changed, nothing to add: remember it so we don't re-check
  }
  return out;
}

// ---------- session hook ----------
// One line about agy (Gemini CLI): a pointer when installed, a one-time install offer when not.
function geminiMessage(catalog) {
  if (catalog.externalTools?.agy?.installed) {
    return "skill-router: agy (Gemini CLI) is installed. For web research, reading PDFs/images/video, generating images or documents, " +
      "or a second opinion on code, consider the gemini skill: ask the user first, one line.";
  }
  const state = loadState();
  if (state.install?.answer || state.install?.offeredAt) return null;
  try {
    saveState({ ...state, install: { ...state.install, offeredAt: new Date().toISOString() } });
  } catch { return null; } // could not remember the offer: stay quiet rather than repeat it every session
  return "skill-router: once, at a natural point, offer to install agy (Google's Antigravity CLI) so Claude can hand research, media and image jobs " +
    "to the user's Gemini subscription; see the gemini skill. Record the answer with the gemini install-answer command.";
}

// The feature list with what is missing on this machine. Uses the stored login state; never starts agy.
function features() {
  const agyMissing = !findAgy() ? "agy not installed" : loadState().agy?.loggedIn === false ? "agy not logged in" : null;
  return { version: VERSION, features: FEATURES.map((f) => {
    const missing = f.needs === "agy" ? agyMissing : null;
    return { ...f, ready: !missing, missing };
  }) };
}

// Once after installing, and once after an update that brings features: tell the user what the plugin can do.
// hadCatalog: the plugin was used before it kept this record, so this is an update from 0.4.1 or older.
function featuresMessage(hadCatalog) {
  const file = path.join(DATA_DIR, "features-seen.json");
  let seen = null;
  try { seen = String(JSON.parse(fs.readFileSync(file, "utf8")).version); } catch {}
  if (!seen && hadCatalog) seen = "0.4.1";
  if (seen && !isNewer(VERSION, seen)) return null;
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ version: VERSION }) + "\n");
  } catch { return null; } // could not remember it: stay quiet rather than repeat it every session
  const how = "At the end of your first reply, in the user's language and in 2-3 short lines,";
  const more = "Say that /skill-router:features shows the whole list. Do not repeat this later.";
  if (!seen) {
    const say = ["profiles", "categorize", "gemini-review"].map((id) => `"${FEATURES.find((f) => f.id === id).say}"`).join(", ");
    return { welcome: true, text: `skill-router: the plugin was just installed. ${how} tell the user what it does: it loads only the skills each project needs, and ` +
      `with a Gemini subscription Claude can hand jobs to Gemini (research, media, images, video scenes, code review). Give these example sentences, translated: ${say}. ${more}` };
  }
  const fresh = newFeatures(FEATURES, seen, VERSION);
  if (!fresh.length) return null;
  return { welcome: false, text: `skill-router: the plugin was updated to ${VERSION}. ${how} name what is new: ` +
    `${fresh.map((f) => `${f.name} (say "${f.say}")`).join("; ")}. ${more}` };
}

function hook() {
  let input = {};
  try { input = JSON.parse(fs.readFileSync(0, "utf8") || "{}"); } catch {}
  const cfg = loadConfig();
  const hadCatalog = fs.existsSync(CATALOG);
  const { catalog } = refreshCatalog();
  const msgs = [];
  let intro = null;
  try { intro = featuresMessage(hadCatalog); } catch {}
  if (intro) msgs.push(intro.text);
  const p = pending(catalog);
  if (p.length) {
    const names = p.slice(0, 12).map((i) => i.name).join(", ");
    msgs.push(`skill-router: ${p.length} skill(s) not yet categorized (${names}${p.length > 12 ? ", ..." : ""}). ` +
      "When convenient, offer to run the skill-router categorize workflow.");
  }
  const cwd = input.cwd || process.cwd();
  const root = projectRoot(cwd);
  const isProject = norm(root) !== norm(HOME) && fs.existsSync(path.join(root, ".git"));
  const ignored = cfg.ignoredProjects.map(norm).includes(norm(root));
  const hasProfile = fs.existsSync(path.join(root, ".claude", PROFILE_NAME));
  if (cfg.suggestOnNewProject && isProject && !ignored && !hasProfile) {
    msgs.push("skill-router: this project has no skill profile yet, so every installed skill is loaded. " +
      "Before starting substantial work here, offer once to set one up with the skill-router setup workflow.");
  }
  if (hasProfile && cfg.growth !== "off") msgs.push(...growthMessages(root, cfg.growth));
  if (hasProfile && cfg.playbook !== false) { const pb = playbook(root); if (pb) msgs.push(pb); }
  try {
    const agyThere = catalog.externalTools?.agy?.installed;
    const g = intro?.welcome && !agyThere ? null : geminiMessage(catalog); // a new user gets the install offer next time
    if (g) msgs.push(g);
  } catch {}
  if (!msgs.length) return;
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: msgs.join("\n") } }));
}

// ---------- CLI ----------
function arg(name, args) {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
}
const list = (v) => (v ? v.split(",").map((s) => s.trim()).filter(Boolean) : []);
const out = (x) => process.stdout.write(JSON.stringify(x, null, 2) + "\n");

const USAGE = `skill-router <command>
  scan                         refresh the catalog; print counts and uncategorized skills
  pending                      list skills that need (re)categorizing, with descriptions
  categorize --file <json>     store categories: [{"id","category","tags":{...},"summary"}]
  catalog [--compact]          print the categorized catalog
  detect [dir]                 print project signals (languages, markers, deps, README)
  apply [dir] --keep a,b --plugins x,y [--shared] [--mode off|user-invocable-only]
  reset [dir]                  remove exactly what apply wrote
  suggest [dir]                what changed since the profile and which hidden skills now fit
  add [dir] --skills a,b [--plugins x]       add skills/plugins to the profile
  decline [dir] --skills a,b [--plugins x]   never suggest these here again
  refresh [dir]                re-apply the profile (hides skills installed after it)
  playbook [dir]               the task → skill guide the hook gives Claude in this project
  status [dir]                 show the project's profile
  ignore [dir]                 stop suggesting a profile for this project
  features                     what the plugin can do, and what is missing to use it
  config                       print the config path and values
  hook                         SessionStart hook entry point`;

export function main(argv) {
  const [cmd, ...args] = argv;
  const dirArg = args[0] && !args[0].startsWith("--") ? args[0] : process.cwd();
  switch (cmd) {
    case "scan": {
      const { catalog, removed } = refreshCatalog();
      const items = Object.values(catalog.items);
      return out({ catalog: CATALOG, skills: items.length, plugins: catalog.plugins.length,
        userSkills: items.filter((i) => i.source === "user").length,
        uncategorized: pending(catalog).map((i) => i.id), removed });
    }
    case "pending": {
      const { catalog } = refreshCatalog();
      return out(pending(catalog).map(({ id, name, source, plugin, modelInvocable, description }) =>
        ({ id, name, source, plugin, modelInvocable, description: description.slice(0, 700) })));
    }
    case "categorize": {
      const f = arg("file", args);
      if (!f) throw new Error("--file required");
      const updates = readJson(f, null);
      if (!Array.isArray(updates)) throw new Error("file must hold a JSON array");
      const cat = readJson(CATALOG, null) || refreshCatalog().catalog;
      const missing = [];
      for (const u of updates) {
        const it = cat.items[u.id];
        if (!it) { missing.push(u.id); continue; }
        Object.assign(it, { category: u.category, tags: u.tags || {}, summary: u.summary || "", categorizedHash: it.hash,
          categorizedAt: new Date().toISOString() });
      }
      writeJson(CATALOG, cat);
      return out({ updated: updates.length - missing.length, missing, stillPending: pending(cat).length });
    }
    case "catalog": {
      const cat = readJson(CATALOG, null) || refreshCatalog().catalog;
      if (!args.includes("--compact")) return out(cat);
      const rows = Object.values(cat.items).map((i) => ({ id: i.id, key: i.key, category: i.category || null,
        tags: i.tags || {}, summary: i.summary || i.description.slice(0, 160), modelInvocable: i.modelInvocable }));
      return out({ plugins: cat.plugins, items: rows });
    }
    case "detect": return out(detect(dirArg));
    case "apply": {
      const root = projectRoot(dirArg);
      const prof = apply(root, { keep: list(arg("keep", args)), plugins: list(arg("plugins", args)),
        shared: args.includes("--shared"), mode: arg("mode", args) });
      return out({ root, ...prof, wrote: { skillOverrides: Object.keys(prof.wrote.skillOverrides).length,
        enabledPlugins: Object.keys(prof.wrote.enabledPlugins) } });
    }
    case "reset": return out(reset(projectRoot(dirArg)));
    case "suggest": return out(suggest(projectRoot(dirArg)));
    case "playbook": { const pb = playbook(projectRoot(dirArg)); return process.stdout.write((pb || "no profile") + "\n"); }
    case "add": case "decline": case "refresh": {
      const root = projectRoot(dirArg);
      const names = list(arg("skills", args));
      const plugins = list(arg("plugins", args));
      const opts = cmd === "add" ? { keep: names, plugins } : cmd === "decline" ? { declined: [...names, ...plugins] } : {};
      const prof = extend(root, opts);
      return out({ root, command: cmd, keep: prof.keep, plugins: prof.plugins, declined: prof.declined,
        hidden: Object.keys(prof.wrote.skillOverrides).length, pluginsOff: Object.keys(prof.wrote.enabledPlugins) });
    }
    case "status": {
      const root = projectRoot(dirArg);
      return out({ root, profile: readJson(path.join(root, ".claude", PROFILE_NAME), null) });
    }
    case "ignore": {
      const cfg = readJson(CONFIG, {});
      const root = projectRoot(dirArg);
      cfg.ignoredProjects = [...new Set([...(cfg.ignoredProjects || []), root])];
      writeJson(CONFIG, cfg);
      return out({ ignored: root });
    }
    case "config": {
      if (!fs.existsSync(CONFIG)) writeJson(CONFIG, DEFAULT_CONFIG);
      return out({ path: CONFIG, ...loadConfig() });
    }
    case "features": return out(features());
    case "hook": return hook();
    default: process.stdout.write(USAGE + "\n");
  }
}

const isMain = process.argv[1] && norm(process.argv[1]) === norm(fileURLToPath(import.meta.url));
if (isMain) {
  try { main(process.argv.slice(2)); }
  catch (e) {
    if (process.argv[2] === "hook") process.exit(0); // never break session start
    process.stderr.write(`skill-router: ${e.message}\n`); process.exit(1);
  }
}
