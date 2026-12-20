// Run: npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { FEATURES, VERSION, newFeatures } from "../scripts/features.mjs";

const repo = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const ROUTER = path.join(repo, "scripts", "router.mjs");
const cleanup = [];
process.on("exit", () => { for (const d of cleanup) fs.rmSync(d, { recursive: true, force: true }); });

function sandbox({ agy = false, files = {} } = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "router-features-")), home = path.join(base, "home");
  cleanup.push(base);
  for (const d of ["claude/skills", "home", "work"]) fs.mkdirSync(path.join(base, d), { recursive: true });
  for (const [f, body] of Object.entries(files)) fs.writeFileSync(path.join(home, f), JSON.stringify(body));
  if (agy) fs.writeFileSync(path.join(base, "agy"), "");
  const env = { ...process.env, CLAUDE_CONFIG_DIR: path.join(base, "claude"), SKILL_ROUTER_HOME: home, SKILL_ROUTER_AGY: path.join(base, "agy") };
  const router = (...args) => execFileSync(process.execPath, [ROUTER, ...args], { env, input: JSON.stringify({ cwd: path.join(base, "work") }), encoding: "utf8" });
  const hook = () => { const o = router("hook"); return o ? JSON.parse(o).hookSpecificOutput.additionalContext : ""; };
  return { home, hook, router };
}
const WELCOME = /just installed/, UPDATE = /was updated/;

test("first install welcomes once and delays the agy offer", () => {
  const s = sandbox();
  const first = s.hook();
  assert.match(first, WELCOME);
  assert.match(first, /\/skill-router:features/);
  assert.match(first, /Set up skills for this project/);
  assert.doesNotMatch(first, /offer to install agy/);
  const second = s.hook();
  assert.doesNotMatch(second, WELCOME);
  assert.doesNotMatch(second, UPDATE);
  assert.match(second, /offer to install agy/);
});

test("an existing user gets only the new features, once", () => {
  const s = sandbox({ files: { "catalog.json": { items: {}, plugins: [] } } });
  const text = s.hook();
  assert.match(text, UPDATE);
  assert.doesNotMatch(text, WELCOME);
  assert.match(text, /Review before a commit/);
  assert.doesNotMatch(text, /Skills per project/);
  assert.doesNotMatch(s.hook(), UPDATE);
});

test("the record of the last version decides", () => {
  assert.match(sandbox({ files: { "features-seen.json": { version: "0.4.1" } } }).hook(), UPDATE);
  assert.doesNotMatch(sandbox({ files: { "features-seen.json": { version: VERSION } } }).hook(), /was updated|just installed/);
  assert.doesNotMatch(sandbox({ files: { "features-seen.json": { version: "99.0.0" } } }).hook(), /was updated|just installed/);
});

test("newFeatures compares versions as numbers", () => {
  const list = [{ id: "a", since: "0.9.0" }, { id: "b", since: "0.10.0" }, { id: "c", since: "0.11.0" }];
  const ids = (seen, version) => newFeatures(list, seen, version).map((f) => f.id);
  assert.deepEqual(ids("0.9.0", "0.10.0"), ["b"]);
  assert.deepEqual(ids("0.10.0", "0.10.1"), []);
  assert.deepEqual(ids("0.10.0", "0.9.0"), []);
  assert.deepEqual(ids("broken", "0.10.0"), ["a", "b"]);
});

test("an unwritable record keeps the note away", () => {
  const s = sandbox();
  fs.mkdirSync(path.join(s.home, "features-seen.json"));
  assert.doesNotMatch(s.hook(), /was updated|just installed/);
});

test("features says what is missing", () => {
  const state = (s) => Object.fromEntries(JSON.parse(s.router("features")).features.map((f) => [f.id, f.missing]));
  assert.equal(state(sandbox())["gemini-review"], "agy not installed");
  assert.equal(state(sandbox())["profiles"], null);
  assert.equal(state(sandbox({ agy: true }))["gemini-review"], null);
  const out = state(sandbox({ agy: true, files: { "gemini.json": { agy: { loggedIn: false } } } }));
  assert.equal(out["gemini-review"], "agy not logged in");
  const r = JSON.parse(sandbox().router("features"));
  assert.equal(r.version, VERSION);
  assert.equal(r.features[0].ready, true);
});

test("every feature is in both READMEs, with its sentence in the English one", () => {
  const read = (f) => fs.readFileSync(path.join(repo, f), "utf8");
  const en = read("README.md"), tr = read("README.tr.md");
  for (const f of FEATURES) {
    for (const [name, text] of [["README.md", en], ["README.tr.md", tr]]) assert.ok(text.includes(`<!-- feature:${f.id} -->`), `${f.id} in ${name}`);
    assert.ok(en.includes(`"${f.say}"`), f.say);
  }
});

test("the versions agree and the features skill is cheap to load", () => {
  const json = (f) => JSON.parse(fs.readFileSync(path.join(repo, f), "utf8"));
  assert.equal(json("package.json").version, VERSION);
  assert.equal(json(".claude-plugin/marketplace.json").plugins[0].version, VERSION);
  const description = /^description: (.*)$/m.exec(fs.readFileSync(path.join(repo, "skills", "features", "SKILL.md"), "utf8"))[1];
  assert.ok(description.length < 150, String(description.length));
});
