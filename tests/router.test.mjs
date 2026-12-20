// Run: node --test tests/
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const ROUTER = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..", "scripts", "router.mjs");

function sandbox() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "skill-router-"));
  const claude = path.join(base, "claude");
  const skill = (dir, fm) => {
    fs.mkdirSync(path.join(claude, "skills", dir), { recursive: true });
    fs.writeFileSync(path.join(claude, "skills", dir, "SKILL.md"), `---\n${fm}\n---\n\nbody\n`);
  };
  skill("alpha", "name: alpha\ndescription: >\n  Folded description\n  over two lines.");
  skill("beta-folder", "name: beta\ndescription: \"Quoted description\"");
  skill("gamma", "name: gamma\ndescription: Manual only\ndisable-model-invocation: true");
  const plug = path.join(base, "plug");
  fs.mkdirSync(path.join(plug, ".claude-plugin"), { recursive: true });
  fs.writeFileSync(path.join(plug, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "p" }));
  fs.mkdirSync(path.join(plug, "skills", "ps"), { recursive: true });
  fs.writeFileSync(path.join(plug, "skills", "ps", "SKILL.md"), "---\nname: ps\ndescription: plugin skill\n---\n");
  fs.mkdirSync(path.join(claude, "plugins"), { recursive: true });
  fs.writeFileSync(path.join(claude, "plugins", "installed_plugins.json"),
    JSON.stringify({ version: 2, plugins: { "p@m": [{ scope: "user", installPath: plug, version: "1" }] } }));
  const project = path.join(base, "proj");
  fs.mkdirSync(path.join(project, ".git"), { recursive: true });
  fs.mkdirSync(path.join(project, ".claude"), { recursive: true });
  fs.writeFileSync(path.join(project, "index.ts"), "");
  const env = { ...process.env, CLAUDE_CONFIG_DIR: claude, SKILL_ROUTER_HOME: path.join(base, "home"),
    SKILL_ROUTER_AGY: path.join(base, "no-such-agy") }; // not installed unless a test points it at a real file
  const run = (...args) => JSON.parse(execFileSync(process.execPath, [ROUTER, ...args], { env, encoding: "utf8" }) || "null");
  const raw = (...args) => execFileSync(process.execPath, [ROUTER, ...args], { env, encoding: "utf8" });
  return { base, claude, project, run, raw, env };
}

test("scan finds user and plugin skills and parses frontmatter", () => {
  const { run, base } = sandbox();
  const r = run("scan");
  assert.equal(r.userSkills, 3);
  assert.equal(r.plugins, 1);
  const cat = JSON.parse(fs.readFileSync(path.join(base, "home", "catalog.json"), "utf8"));
  assert.equal(cat.items["user:alpha"].description, "Folded description over two lines.");
  assert.equal(cat.items["user:beta-folder"].name, "beta");
  assert.equal(cat.items["user:beta-folder"].key, "beta-folder");
  assert.equal(cat.items["user:gamma"].modelInvocable, false);
});

test("categorize clears pending; a changed description makes it pending again", () => {
  const { run, base, claude } = sandbox();
  run("scan");
  const f = path.join(base, "cats.json");
  fs.writeFileSync(f, JSON.stringify([{ id: "user:alpha", category: "language", tags: { scope: "project" }, summary: "a" }]));
  assert.equal(run("categorize", "--file", f).updated, 1);
  assert.ok(!run("scan").uncategorized.includes("user:alpha"));
  fs.writeFileSync(path.join(claude, "skills", "alpha", "SKILL.md"), "---\nname: alpha\ndescription: new text\n---\n");
  assert.ok(run("scan").uncategorized.includes("user:alpha"));
});

test("apply hides unkept skills by folder name, turns plugins off, keeps user values; reset restores", () => {
  const { run, project } = sandbox();
  run("scan");
  const settings = path.join(project, ".claude", "settings.local.json");
  fs.writeFileSync(settings, JSON.stringify({ skillOverrides: { gamma: "on" }, other: 1 }));
  run("apply", project, "--keep", "alpha");
  const s = JSON.parse(fs.readFileSync(settings, "utf8"));
  assert.equal(s.skillOverrides["beta-folder"], "user-invocable-only");
  assert.equal(s.skillOverrides.gamma, "on"); // user value untouched
  assert.ok(!("alpha" in s.skillOverrides));
  assert.equal(s.enabledPlugins["p@m"], false);
  assert.equal(run("status", project).profile.keep.includes("alpha"), true);
  run("reset", project);
  const after = JSON.parse(fs.readFileSync(settings, "utf8"));
  assert.deepEqual(after, { skillOverrides: { gamma: "on" }, other: 1 });
  assert.equal(fs.existsSync(path.join(project, ".claude", "skill-router.json")), false);
});

test("apply with --plugins keeps the plugin and re-apply replaces the previous profile", () => {
  const { run, project } = sandbox();
  run("scan");
  run("apply", project, "--keep", "alpha");
  run("apply", project, "--keep", "alpha,beta-folder", "--plugins", "p", "--mode", "off");
  const s = JSON.parse(fs.readFileSync(path.join(project, ".claude", "settings.local.json"), "utf8"));
  assert.ok(!("beta-folder" in s.skillOverrides));
  assert.equal(s.skillOverrides.gamma, "off");
  assert.equal(s.enabledPlugins, undefined);
});

test("hook suggests categorizing and a profile, then only gives the playbook", () => {
  const s = sandbox();
  const { run, project, base } = s;
  const input = JSON.stringify({ cwd: project });
  const exec = () => execFileSync(process.execPath, [ROUTER, "hook"], {
    env: s.env, input, encoding: "utf8" });
  const first = JSON.parse(exec()).hookSpecificOutput.additionalContext;
  assert.match(first, /not yet categorized/);
  assert.match(first, /no skill profile/);
  const ids = run("pending").map((p) => ({ id: p.id, category: "language", tags: {}, summary: "x" }));
  const f = path.join(base, "all.json");
  fs.writeFileSync(f, JSON.stringify(ids));
  run("categorize", "--file", f);
  run("apply", project, "--keep", "alpha");
  const later = JSON.parse(exec()).hookSpecificOutput.additionalContext;
  assert.doesNotMatch(later, /not yet categorized|no skill profile/);
  assert.match(later, /playbook/);
});

test("detect reports languages and markers", () => {
  const { run, project } = sandbox();
  fs.writeFileSync(path.join(project, "package.json"), JSON.stringify({ dependencies: { electron: "1" } }));
  const d = run("detect", project);
  assert.equal(d.languages.typescript, 1);
  assert.ok(d.markers.includes("node"));
  assert.deepEqual(d.dependencies, ["electron"]);
});

// ---------- growth ----------
function categorizeAll(s, tags) {
  const f = path.join(s.base, `cat-${Date.now()}-${Math.random()}.json`);
  fs.writeFileSync(f, JSON.stringify(Object.entries(tags).map(([id, t]) => ({ id, category: "language", tags: t, summary: "x" }))));
  s.run("categorize", "--file", f);
}
function addSkill(s, dir, fm) {
  fs.mkdirSync(path.join(s.claude, "skills", dir), { recursive: true });
  fs.writeFileSync(path.join(s.claude, "skills", dir, "SKILL.md"), `---\n${fm}\n---\n`);
}

test("a new language in the project suggests the matching hidden skill; add keeps it", () => {
  const s = sandbox();
  s.run("scan");
  categorizeAll(s, { "user:alpha": { languages: ["python"], scope: "project" }, "user:beta-folder": { languages: ["typescript"], scope: "project" } });
  s.run("apply", s.project, "--keep", "beta-folder", "--plugins", "p");
  assert.deepEqual(s.run("suggest", s.project).candidates, []);
  for (const n of ["a", "b", "c"]) fs.writeFileSync(path.join(s.project, `${n}.py`), "");
  const sug = s.run("suggest", s.project);
  assert.deepEqual(sug.grown.languages, ["python"]);
  assert.deepEqual(sug.candidates.map((c) => [c.key, c.reason]), [["alpha", "project-grew"]]);
  s.run("add", s.project, "--skills", "alpha");
  const st = JSON.parse(fs.readFileSync(path.join(s.project, ".claude", "settings.local.json"), "utf8"));
  assert.ok(!("alpha" in st.skillOverrides));
  assert.deepEqual(s.run("suggest", s.project).candidates, []);
});

test("declined skills are not suggested again", () => {
  const s = sandbox();
  s.run("scan");
  categorizeAll(s, { "user:alpha": { languages: ["python"], scope: "project" } });
  s.run("apply", s.project, "--plugins", "p");
  for (const n of ["a", "b", "c"]) fs.writeFileSync(path.join(s.project, `${n}.py`), "");
  s.run("decline", s.project, "--skills", "alpha");
  assert.deepEqual(s.run("suggest", s.project).candidates, []);
  assert.ok(s.run("status", s.project).profile.declined.includes("alpha"));
});

test("skills installed after the profile: fitting ones are suggested, others refreshed away", () => {
  const s = sandbox();
  s.run("scan");
  s.run("apply", s.project, "--plugins", "p");
  addSkill(s, "delta", "name: delta\ndescription: ts helper");
  addSkill(s, "eps", "name: eps\ndescription: swift helper");
  s.run("scan");
  categorizeAll(s, { "user:delta": { languages: ["typescript"], scope: "project" }, "user:eps": { languages: ["swift"], scope: "project" } });
  const sug = s.run("suggest", s.project);
  assert.deepEqual(sug.candidates.map((c) => [c.key, c.reason]), [["delta", "new-skill-fits"]]);
  assert.ok(sug.unscoped.includes("eps"));
  s.run("refresh", s.project);
  const st = JSON.parse(fs.readFileSync(path.join(s.project, ".claude", "settings.local.json"), "utf8"));
  assert.equal(st.skillOverrides.eps, "user-invocable-only");
});

test("hook in auto mode adds fitting skills and reports it", () => {
  const s = sandbox();
  s.run("scan");
  categorizeAll(s, { "user:alpha": { languages: ["python"], scope: "project" }, "user:beta-folder": { scope: "on-demand" },
    "user:gamma": { scope: "on-demand" }, "plugin:p@m:ps": { scope: "on-demand" } });
  s.run("apply", s.project, "--plugins", "p");
  fs.mkdirSync(s.env.SKILL_ROUTER_HOME, { recursive: true });
  fs.writeFileSync(path.join(s.env.SKILL_ROUTER_HOME, "config.json"), JSON.stringify({ growth: "auto" }));
  for (const n of ["a", "b", "c"]) fs.writeFileSync(path.join(s.project, `${n}.py`), "");
  const outp = execFileSync(process.execPath, [ROUTER, "hook"], { env: s.env, input: JSON.stringify({ cwd: s.project }), encoding: "utf8" });
  assert.match(JSON.parse(outp).hookSpecificOutput.additionalContext, /added alpha/);
  assert.ok(s.run("status", s.project).profile.keep.includes("alpha"));
});

test("playbook lists kept skills by task and leaves out hidden and on-demand ones", () => {
  const s = sandbox();
  s.run("scan");
  categorizeAll(s, { "user:alpha": { scope: "project" }, "user:beta-folder": { scope: "on-demand" },
    "user:gamma": { scope: "project" }, "plugin:p@m:ps": { scope: "always" } });
  s.run("apply", s.project, "--keep", "alpha,beta-folder", "--plugins", "p");
  const pb = execFileSync(process.execPath, [ROUTER, "playbook", s.project], { env: s.env, encoding: "utf8" });
  assert.match(pb, /alpha/);
  assert.match(pb, /p:ps/);
  assert.doesNotMatch(pb, /beta-folder/); // on-demand
  assert.doesNotMatch(pb, /gamma/);       // hidden in this project (and not model-invocable)
  const hook = execFileSync(process.execPath, [ROUTER, "hook"], { env: s.env, input: JSON.stringify({ cwd: s.project }), encoding: "utf8" });
  assert.match(JSON.parse(hook).hookSpecificOutput.additionalContext, /playbook/);
});

// ---------- fixes ----------
test("a declined plugin given by short name is not suggested again", () => {
  const s = sandbox();
  s.run("scan");
  categorizeAll(s, { "plugin:p@m:ps": { languages: ["python"], scope: "project" } });
  s.run("apply", s.project);
  for (const n of ["a", "b", "c"]) fs.writeFileSync(path.join(s.project, `${n}.py`), "");
  assert.deepEqual(s.run("suggest", s.project).plugins.map((p) => p.id), ["p@m"]);
  s.run("decline", s.project, "--plugins", "p");
  // A later re-categorization (e.g. after a plugin update) must not bring it back.
  categorizeAll(s, { "plugin:p@m:ps": { languages: ["python"], scope: "project" } });
  assert.deepEqual(s.run("suggest", s.project).plugins, []);
});

test("skills and plugins the user set by hand are not reported as unscoped", () => {
  const s = sandbox();
  s.run("scan");
  fs.writeFileSync(path.join(s.project, ".claude", "settings.local.json"),
    JSON.stringify({ skillOverrides: { gamma: "off" }, enabledPlugins: { "p@m": false } }));
  s.run("apply", s.project, "--keep", "alpha,beta-folder");
  const sug = s.run("suggest", s.project);
  assert.deepEqual(sug.unscoped, []);
});

test("a globally disabled plugin is cataloged and can be turned on for one project", () => {
  const s = sandbox();
  fs.writeFileSync(path.join(s.claude, "settings.json"), JSON.stringify({ enabledPlugins: { "p@m": false } }));
  const r = s.run("scan");
  assert.equal(r.plugins, 1);
  const cat = JSON.parse(fs.readFileSync(path.join(s.base, "home", "catalog.json"), "utf8"));
  assert.equal(cat.plugins[0].globallyDisabled, true);
  s.run("apply", s.project, "--keep", "alpha");
  let st = JSON.parse(fs.readFileSync(path.join(s.project, ".claude", "settings.local.json"), "utf8"));
  assert.equal(st.enabledPlugins, undefined); // already off: nothing written
  assert.deepEqual(s.run("suggest", s.project).unscoped.filter((u) => u.startsWith("plugin:")), []);
  s.run("add", s.project, "--plugins", "p");
  st = JSON.parse(fs.readFileSync(path.join(s.project, ".claude", "settings.local.json"), "utf8"));
  assert.equal(st.enabledPlugins["p@m"], true);
  s.run("reset", s.project);
  st = JSON.parse(fs.readFileSync(path.join(s.project, ".claude", "settings.local.json"), "utf8"));
  assert.equal(st.enabledPlugins, undefined);
});

test("scan does not rewrite an unchanged catalog; reset does not create a missing settings file", () => {
  const s = sandbox();
  s.run("scan");
  const f = path.join(s.base, "home", "catalog.json");
  const before = fs.readFileSync(f, "utf8");
  s.run("scan");
  assert.equal(fs.readFileSync(f, "utf8"), before);
  s.run("apply", s.project, "--keep", "alpha");
  fs.rmSync(path.join(s.project, ".claude", "settings.local.json"));
  s.run("reset", s.project);
  assert.equal(fs.existsSync(path.join(s.project, ".claude", "settings.local.json")), false);
});

// ---------- agy (Gemini CLI) integration ----------
const hookText = (s) => {
  const o = execFileSync(process.execPath, [ROUTER, "hook"], { env: s.env, input: JSON.stringify({ cwd: s.project }), encoding: "utf8" });
  return o ? JSON.parse(o).hookSpecificOutput.additionalContext : "";
};
const withAgy = (s) => {
  const f = path.join(s.base, "fake-agy");
  fs.writeFileSync(f, "");
  s.env.SKILL_ROUTER_AGY = f;
  return f;
};

test("scan records agy presence", () => {
  const s = sandbox();
  s.run("scan");
  const catPath = path.join(s.base, "home", "catalog.json");
  assert.deepEqual(JSON.parse(fs.readFileSync(catPath, "utf8")).externalTools, { agy: { installed: false, path: null } });
  const f = withAgy(s);
  s.run("scan");
  const cat = JSON.parse(fs.readFileSync(catPath, "utf8"));
  assert.equal(cat.externalTools.agy.installed, true);
  assert.equal(cat.externalTools.agy.path, f);
});

test("hook mentions the gemini skill when agy is installed", () => {
  const s = sandbox();
  withAgy(s);
  assert.match(hookText(s), /agy \(Gemini CLI\) is installed.*gemini skill/);
});

test("hook offers agy install once", () => {
  const s = sandbox();
  hookText(s); // the first session only welcomes
  assert.match(hookText(s), /offer to install agy/);
  assert.doesNotMatch(hookText(s), /offer to install agy/);
  const st = JSON.parse(fs.readFileSync(path.join(s.base, "home", "gemini.json"), "utf8"));
  assert.ok(st.install.offeredAt);
});

test("hook says nothing about agy after a no", () => {
  const s = sandbox();
  fs.mkdirSync(path.join(s.base, "home"), { recursive: true });
  fs.writeFileSync(path.join(s.base, "home", "gemini.json"), JSON.stringify({ install: { answer: "no" } }));
  assert.doesNotMatch(hookText(s), /agy/);
});
