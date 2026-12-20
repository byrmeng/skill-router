// Run: npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { jobsDir, makeJob } from "../scripts/gemini/job.mjs";
import { changedOutputs, endSession, fingerprint, hashOutputs, listSessions, loadSession, saveSession } from "../scripts/gemini/session.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const FAKE = path.join(here, "fixtures", "fake-agy.mjs");

const cleanup = [];
const mkTmp = (prefix) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); cleanup.push(d); return d; };
process.on("exit", () => { for (const d of cleanup) fs.rmSync(d, { recursive: true, force: true }); });
// Own temp folder, so these tests never see or touch real sessions (os.tmpdir() reads the environment each time).
const ownTmp = mkTmp("gemini-session-");
process.env.TMP = process.env.TEMP = process.env.TMPDIR = ownTmp;

const cfg = { model: "m", mode: "default", allowTools: [], commands: false };
const newJob = () => makeJob("scene", cfg, []);
const record = (job, extra = {}) => ({ id: path.basename(job.root), conversationId: "conv-1", class: "scene", model: "m", round: 1, dest: "/d",
  artifactDirs: ["/a"], outHashes: { "a.txt": "h" }, fingerprint: "f", createdAt: "2026-12-20T00:00:00.000Z", updatedAt: "2026-12-20T00:00:00.000Z", ...extra });

test("session round trip", () => {
  const job = newJob();
  const s = record(job);
  saveSession(job.root, s);
  const loaded = loadSession(s.id);
  assert.deepEqual(loaded.session, s);
  assert.deepEqual(loaded.job, { root: job.root, inDir: job.inDir, outDir: job.outDir, staged: [] });
  const plain = newJob(); // a kept job without a session record
  const listed = listSessions();
  assert.equal(listed.length, 1);
  assert.deepEqual({ id: listed[0].id, class: listed[0].class, round: listed[0].round, dest: listed[0].dest }, { id: s.id, class: "scene", round: 1, dest: "/d" });
  assert.equal(typeof listed[0].ageHours, "number");
  assert.equal(endSession(s.id), true);
  assert.ok(!fs.existsSync(job.root));
  assert.equal(endSession(s.id), false);
  assert.equal(endSession(path.basename(plain.root)), false, "only sessions can be ended");
  assert.ok(fs.existsSync(plain.root));
});

test("an unreadable session record is not a session", () => {
  const job = newJob();
  fs.writeFileSync(path.join(job.root, "session.json"), "{broken");
  assert.equal(loadSession(path.basename(job.root)), null);
});

test("sessions are listed newest first", () => {
  const a = newJob(), b = newJob();
  saveSession(a.root, record(a, { updatedAt: "2026-12-01T00:00:00.000Z" }));
  saveSession(b.root, record(b, { updatedAt: "2026-12-02T00:00:00.000Z" }));
  assert.deepEqual(listSessions().map((s) => s.id), [path.basename(b.root), path.basename(a.root)]);
});

test("session ids cannot leave the jobs folder", () => {
  newJob();
  const marker = path.join(path.dirname(jobsDir()), "session.json");
  fs.writeFileSync(marker, JSON.stringify({ id: ".." }));
  for (const id of ["..", "../../x", path.dirname(jobsDir()), "", undefined]) {
    assert.equal(loadSession(id), null, String(id));
    assert.equal(endSession(id), false, String(id));
  }
  assert.ok(fs.existsSync(marker));
});

test("fingerprint changes with the hooks, the policy and the agy binary", () => {
  const job = newJob();
  const agy = path.join(mkTmp("gemini-agy-"), "agy.mjs");
  fs.copyFileSync(FAKE, agy);
  let last = fingerprint(job.root, agy);
  assert.equal(fingerprint(job.root, agy), last);
  const changed = (what) => { const now = fingerprint(job.root, agy); assert.notEqual(now, last, what); last = now; };
  fs.appendFileSync(path.join(job.root, ".agents", "hooks.json"), " ");
  changed("hooks.json");
  fs.appendFileSync(path.join(job.root, ".agents", "guard-policy.json"), " ");
  changed("policy");
  fs.utimesSync(agy, new Date(), new Date(Date.now() - 60000));
  changed("agy mtime");
  fs.rmSync(agy);
  changed("agy gone");
});

test("fingerprint notices a changed or missing guard script", () => {
  const guard = path.join(mkTmp("gemini-guard-"), "guard.mjs");
  fs.writeFileSync(guard, "one");
  const job = makeJob("scene", cfg, [], { guardPath: guard });
  const one = fingerprint(job.root, FAKE);
  fs.writeFileSync(guard, "two");
  const two = fingerprint(job.root, FAKE);
  fs.rmSync(guard);
  assert.equal(new Set([one, two, fingerprint(job.root, FAKE)]).size, 3);
});

test("changedOutputs reports new and edited files only", () => {
  const out = mkTmp("gemini-out-");
  const put = (rel, body) => { const p = path.join(out, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, body); };
  put("a.txt", "1"); put("b/c.txt", "1");
  const before = hashOutputs(out);
  put("b/c.txt", "2"); put("d.txt", "1");
  const r = changedOutputs(out, before);
  assert.deepEqual(r.changed.sort(), ["b/c.txt", "d.txt"]);
  assert.deepEqual(r.hashes, hashOutputs(out));
});

// ---------- CLI ----------
const CLI = path.join(here, "..", "scripts", "gemini.mjs");

// One home per work: rounds share the state, the temp folder and an own copy of the fake agy.
function newHome() {
  const home = mkTmp("gemini-scene-");
  fs.mkdirSync(path.join(home, "tmp"));
  fs.mkdirSync(path.join(home, "fixtures"));
  fs.copyFileSync(FAKE, path.join(home, "fixtures", "fake-agy.mjs"));
  return home;
}
const agyOf = (home) => path.join(home, "fixtures", "fake-agy.mjs");
const artifacts = (home) => path.join(home, ".gemini", "antigravity-cli", "brain", "conv-from-folder");
function cliIn(home, args, env = {}) {
  const log = path.join(home, "agy.log"), tmp = path.join(home, "tmp");
  const r = spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", cwd: home, env: { ...process.env, SKILL_ROUTER_HOME: home,
    SKILL_ROUTER_AGY: agyOf(home), FAKE_AGY_LOG: log, FAKE_AGY_HOOKS: "1", TMP: tmp, TEMP: tmp, TMPDIR: tmp, USERPROFILE: home, HOME: home, ...env } });
  let json = null;
  try { json = JSON.parse(r.stdout); } catch { /* not JSON */ }
  const calls = fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((c) => c.args[0] === "-p") : [];
  return { ...r, json, calls };
}
const jobFolders = (home) => { try { return fs.readdirSync(path.join(home, "tmp", "skill-router-gemini")); } catch { return []; } };
const value = (args, name) => args[args.indexOf(name) + 1];
const start = (home, env = {}, extra = []) => cliIn(home, ["run", "--class", "scene", "--session", "--prompt", "make it", "--dest", path.join(home, "dest"), ...extra], { FAKE_AGY_MODE: "scene", ...env });
const next = (home, id, env = {}, extra = []) => cliIn(home, ["run", "--continue", id, "--prompt", "again", ...extra], { FAKE_AGY_MODE: "scene", ...env });

test("scene runs outside plan mode with its own model and timeout", () => {
  const home = newHome();
  const { calls, json } = cliIn(home, ["run", "--class", "scene", "--prompt", "x"]);
  assert.equal(json.ok, true);
  assert.ok(!calls[0].args.includes("--mode"));
  assert.equal(value(calls[0].args, "--model"), "gemini-4-neon-high");
  assert.equal(value(calls[0].args, "--print-timeout"), "1200s");
  const short = cliIn(home, ["run", "--class", "scene", "--prompt", "x", "--timeout", "60"]);
  assert.equal(value(short.calls[1].args, "--print-timeout"), "60s");
});

test("scene session runs two rounds", () => {
  const home = newHome();
  const file = path.join(home, "preview.mp4");
  fs.writeFileSync(file, "v1");
  const a = start(home, {}, ["--files", file]);
  assert.equal(a.json.round, 1);
  assert.equal(a.json.roundDir, path.join(home, "dest", "round-1"));
  const one = path.join(home, "dest", "round-1", "src", "Scene.tsx");
  assert.deepEqual(a.json.files, [one]);
  fs.writeFileSync(file, "v2");
  const b = next(home, a.json.session, { FAKE_AGY_CONTENT: "two", FAKE_AGY_DENIED: "1" }, ["--files", file]);
  assert.equal(b.json.ok, true);
  assert.equal(b.json.round, 2);
  assert.equal(b.json.session, a.json.session);
  assert.equal(value(b.calls[1].args, "--conversation"), "conv-1");
  assert.equal(b.calls[1].cwd, b.calls[0].cwd);
  assert.ok(b.calls[1].args[1].includes("New or updated input files in in/: preview.mp4."));
  assert.equal(fs.readFileSync(path.join(b.calls[1].cwd, "in", "preview.mp4"), "utf8"), "v2");
  assert.equal(fs.readFileSync(path.join(home, "dest", "round-2", "src", "Scene.tsx"), "utf8"), "two");
  assert.equal(fs.readFileSync(one, "utf8"), "one", "round 1 is untouched");
  assert.equal(b.json.guardDenials.length, 1);
  const c = next(home, a.json.session, { FAKE_AGY_CONTENT: "three" });
  assert.deepEqual(c.json.guardDenials, [], "only this round's denials");
});

test("an existing round folder is not written into", () => {
  const home = newHome();
  fs.mkdirSync(path.join(home, "dest", "round-1"), { recursive: true });
  const a = start(home);
  assert.equal(a.json.roundDir, path.join(home, "dest", "round-1-1"));
  assert.deepEqual(fs.readdirSync(path.join(home, "dest", "round-1")), []);
});

test("images are reported by clean name", () => {
  const home = newHome();
  const a = start(home, { FAKE_AGY_ARTIFACT_DIR: artifacts(home) });
  assert.equal(a.json.images.length, 1);
  assert.equal(a.json.images[0].name, "hero.jpg");
  assert.ok(fs.existsSync(a.json.images[0].file));
});

test("later images are found though agy does not report its session start again", () => {
  const home = newHome();
  const env = { FAKE_AGY_ARTIFACT_DIR: artifacts(home) };
  const a = start(home, { ...env, FAKE_AGY_MODE: "ok" });
  assert.deepEqual(a.json.images, []);
  assert.equal(next(home, a.json.session, env).json.images[0].name, "hero.jpg");
});

test("a round without changes creates no folder", () => {
  const home = newHome();
  const a = start(home);
  const b = next(home, a.json.session, { FAKE_AGY_MODE: "ok" });
  assert.equal(b.json.ok, true);
  assert.deepEqual(b.json.files, []);
  assert.equal(b.json.roundDir, null);
  assert.deepEqual(fs.readdirSync(path.join(home, "dest")), ["round-1"]);
});

test("stale session sends nothing", () => {
  const home = newHome();
  const a = start(home);
  fs.utimesSync(agyOf(home), new Date(), new Date(Date.now() - 60000));
  const extra = path.join(home, "new.txt");
  fs.writeFileSync(extra, "x");
  const b = next(home, a.json.session, {}, ["--files", extra]);
  assert.equal(b.status, 0);
  assert.equal(b.json.error, "session-stale");
  assert.equal(b.calls.length, 1);
  assert.deepEqual(fs.readdirSync(path.join(b.calls[0].cwd, "in")), []);
});

test("unguarded later round is not collected", () => {
  for (const env of [{ FAKE_AGY_CONTENT: "two" }, { FAKE_AGY_CONTENT: "one", images: true }]) {
    const home = newHome();
    const dir = { FAKE_AGY_ARTIFACT_DIR: artifacts(home) };
    const a = start(home, dir);
    const b = next(home, a.json.session, { FAKE_AGY_CONTENT: env.FAKE_AGY_CONTENT, FAKE_AGY_NO_PRETOOL: "1", ...(env.images ? dir : {}) });
    assert.equal(b.json.error, "guard-not-running");
    assert.ok(fs.existsSync(b.json.jobDir));
    assert.deepEqual(fs.readdirSync(path.join(home, "dest")), ["round-1"]);
    assert.equal(next(home, a.json.session).json.error, "session not found");
  }
});

test("a timed-out round can be continued", () => {
  const home = newHome();
  const a = start(home, { FAKE_AGY_MODE: "timeout", FAKE_AGY_ARTIFACT_DIR: artifacts(home) });
  assert.equal(a.json.ok, false);
  assert.equal(a.json.truncated, true);
  assert.equal(a.json.suggestedRetry, undefined, "continue the session instead");
  const b = next(home, a.json.session);
  assert.equal(b.json.ok, true);
  assert.equal(value(b.calls[1].args, "--conversation"), "conv-from-folder");
});

test("a scene run without --session leaves no job folder", () => {
  const home = newHome();
  const a = cliIn(home, ["run", "--class", "scene", "--prompt", "x", "--dest", path.join(home, "dest")], { FAKE_AGY_MODE: "scene" });
  assert.equal(a.json.round, 1);
  assert.equal(a.json.session, undefined);
  assert.deepEqual(jobFolders(home), []);
});

test("sessions and end", () => {
  const home = newHome();
  const id = start(home).json.session;
  assert.deepEqual(cliIn(home, ["sessions"]).json.sessions.map((s) => s.id), [id]);
  assert.deepEqual(cliIn(home, ["end", id]).json, { ok: true });
  assert.deepEqual(jobFolders(home), []);
  assert.deepEqual(cliIn(home, ["sessions"]).json, { sessions: [], reviews: [] });
  for (const r of [cliIn(home, ["end", id]), next(home, id), cliIn(home, ["end"])]) {
    assert.equal(r.status, 0);
    assert.deepEqual(r.json, { ok: false, error: "session not found" });
  }
});

test("bad input in a later round keeps the session", () => {
  const home = newHome();
  const id = start(home).json.session;
  const b = next(home, id, {}, ["--files", path.join(home, "nope.txt")]);
  assert.match(b.json.error, /^input not found: /);
  assert.equal(b.calls.length, 1);
  assert.equal(next(home, id).json.round, 2);
});

test("--session and always are limited", () => {
  const home = newHome();
  assert.equal(cliIn(home, ["run", "--class", "image", "--session", "--prompt", "x"]).json.error, "--session is only for class scene");
  assert.equal(cliIn(home, ["always", "--class", "scene"]).json.error, "scene jobs always ask");
});

test("agy updating itself during the quota check sends nothing", () => {
  const home = newHome();
  const id = start(home).json.session;
  const stateFile = path.join(home, "gemini.json");
  const state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
  state.quota.checkedAt = "2026-01-01T00:00:00.000Z";
  fs.writeFileSync(stateFile, JSON.stringify(state));
  const b = next(home, id, { FAKE_AGY_UPDATES: "1" });
  assert.equal(b.json.error, "session-stale");
  assert.equal(b.calls.length, 1);
});

test("an unusable dest is refused before anything is sent", () => {
  const home = newHome();
  const file = path.join(home, "a-file");
  fs.writeFileSync(file, "mine");
  const a = cliIn(home, ["run", "--class", "scene", "--session", "--prompt", "x", "--dest", file], { FAKE_AGY_MODE: "scene" });
  assert.equal(a.status, 0);
  assert.match(a.json.error, /^dest not usable: /);
  assert.equal(a.calls.length, 0);
  assert.deepEqual(jobFolders(home), []);
  const id = start(home).json.session;
  const b = next(home, id, {}, ["--dest", file]);
  assert.match(b.json.error, /^dest not usable: /);
  assert.equal(b.calls.length, 1);
  assert.equal(fs.readFileSync(file, "utf8"), "mine");
});

// FAKE_AGY_BREAK_DEST: the fake replaces the dest folder with a file while it runs, so collecting fails.
test("a failed collection loses neither the work nor the session", () => {
  const home = newHome();
  const dest = path.join(home, "dest");
  const env = { FAKE_AGY_ARTIFACT_DIR: artifacts(home) };
  const a = start(home, { ...env, FAKE_AGY_BREAK_DEST: dest });
  assert.equal(a.status, 0);
  assert.equal(a.json.ok, false);
  assert.match(a.json.error, /^collect-failed: /);
  assert.equal(a.json.response, "done");
  fs.rmSync(dest);
  const b = next(home, a.json.session, { FAKE_AGY_MODE: "ok" }); // no tool call in this round
  assert.equal(b.json.ok, true);
  assert.equal(fs.readFileSync(path.join(b.json.roundDir, "src", "Scene.tsx"), "utf8"), "one");
  assert.equal(b.json.images[0].name, "hero.jpg");
  const c = next(home, a.json.session, { FAKE_AGY_MODE: "ok" });
  assert.deepEqual([c.json.files, c.json.images], [[], []], "collected once");
});

test("output left by a killed round is not taken for an unguarded one", () => {
  const home = newHome();
  const a = start(home);
  fs.writeFileSync(path.join(a.calls[0].cwd, "out", "late.txt"), "left over");
  const b = next(home, a.json.session, { FAKE_AGY_MODE: "ok" });
  assert.equal(b.json.ok, true);
  assert.deepEqual(b.json.files.map((f) => path.basename(f)), ["late.txt"]);
});

test("later rounds keep same-named inputs apart", () => {
  const home = newHome();
  const put = (rel, body) => { const p = path.join(home, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, body); return p; };
  const a = put("a/index.ts", "a"), b = put("b/index.ts", "b"), c = put("c/index.ts", "c");
  const one = start(home, {}, ["--files", `${a},${b}`]);
  put("b/index.ts", "b2");
  const two = next(home, one.json.session, {}, ["--files", `${b},${c}`]);
  assert.ok(two.calls[1].args[1].includes("index-1.ts, index-2.ts"));
  put("c/index.ts", "c2");
  next(home, one.json.session, {}, ["--files", c]);
  const read = (n) => fs.readFileSync(path.join(two.calls[0].cwd, "in", n), "utf8");
  assert.deepEqual([read("index.ts"), read("index-1.ts"), read("index-2.ts")], ["a", "b2", "c2"]);
});

test("a read-only input can be sent again", () => {
  const home = newHome(), file = path.join(home, "ref.txt");
  const withFile = ["--base", home, "--files", file];
  fs.writeFileSync(file, "v1");
  fs.chmodSync(file, 0o444);
  const { json } = start(home, {}, withFile);
  assert.equal(json.ok, true);
  const again = next(home, json.session, {}, withFile);
  fs.chmodSync(file, 0o666);
  assert.equal(again.json?.ok, true, again.stdout);
});

test("no conversation id: the result says why there is no session", () => {
  const home = newHome();
  const { json } = start(home, { FAKE_AGY_NO_ID: "1" });
  assert.equal(json.ok, true);
  assert.ok(!("session" in json));
  assert.equal(json.sessionError, "agy returned no conversation id");
  assert.ok(!("sessionError" in start(newHome()).json));
});

test("images of a killed round are collected in the next one", async () => {
  const home = newHome(), dir = artifacts(home), tmp = path.join(home, "tmp"), log = path.join(home, "agy.log");
  const env = { FAKE_AGY_ARTIFACT_DIR: dir };
  const { json } = start(home, env);
  const cli = spawn(process.execPath, [CLI, "run", "--continue", json.session, "--prompt", "again"], { cwd: home, stdio: "ignore", env: { ...process.env, SKILL_ROUTER_HOME: home,
    SKILL_ROUTER_AGY: agyOf(home), FAKE_AGY_LOG: log, FAKE_AGY_HOOKS: "1", TMP: tmp, TEMP: tmp, TMPDIR: tmp, USERPROFILE: home, HOME: home, ...env,
    FAKE_AGY_MODE: "scene", FAKE_AGY_HANG: "1", FAKE_AGY_IMAGE: "late_1797755264999.jpg" } });
  const closed = new Promise((r) => cli.on("close", r));
  const image = path.join(dir, "late_1797755264999.jpg");
  for (let i = 0; i < 200 && !fs.existsSync(image); i++) await new Promise((r) => setTimeout(r, 50));
  assert.ok(fs.existsSync(image), "round 2 made its image");
  cli.kill("SIGKILL");
  await closed;
  const { pid } = JSON.parse(fs.readFileSync(log, "utf8").trim().split("\n").pop());
  try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
  const third = next(home, json.session, { ...env, FAKE_AGY_IMAGE: "third_1797755265999.jpg" });
  assert.equal(third.json.ok, true);
  assert.deepEqual(third.json.images.map((i) => i.name).sort(), ["late.jpg", "third.jpg"]);
});
