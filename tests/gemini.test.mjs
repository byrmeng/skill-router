// Run: npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { decide } from "../scripts/gemini/guard.mjs";
import { findAgy, runAgy, parseResult, parseUsage } from "../scripts/gemini/agy.mjs";
import { geminiFile, loadState, saveState, classConfig, capabilities, learn, nextModel } from "../scripts/gemini/store.mjs";
import { makeJob, buildPrompt, collectOutputs, isTruncated, removeJob } from "../scripts/gemini/job.mjs";

const GUARD = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..", "scripts", "gemini", "guard.mjs");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "skill-router-gemini-"));
const root = path.join(tmp, "job");
const policy = (extra = {}) => ({ root, read: ["in", "out"], write: ["out"], allowTools: [], subagentTypes: [], ...extra });
const call = (name, args) => ({ name, args });

test("guard allows reads in in/ and writes in out/", () => {
  assert.equal(decide(call("read_file", { Path: path.join(root, "in", "a.pdf") }), policy()).decision, "allow");
  assert.equal(decide(call("write_file", { Path: path.join(root, "out", "b.txt"), Content: "x" }), policy()).decision, "allow");
});

test("guard denies writes to in/ and anything outside", () => {
  assert.equal(decide(call("write_file", { Path: path.join(root, "in", "x") }), policy()).decision, "deny");
  assert.equal(decide(call("read_file", { Path: path.join(tmp, "other", "secret.txt") }), policy()).decision, "deny");
});

test("guard normalises Windows spellings", { skip: process.platform !== "win32" }, () => {
  const fwd = path.join(root, "in", "a.pdf").replace(/\\/g, "/");
  assert.equal(decide(call("read_file", { Path: `file:///${fwd}` }), policy()).decision, "allow");
  assert.equal(decide(call("read_file", { Path: fwd.toUpperCase() }), policy()).decision, "allow");
  assert.equal(decide(call("read_file", { Path: fwd.toLowerCase() }), policy()).decision, "allow");
});

test("guard denies traversal and prefix siblings", () => {
  assert.equal(decide(call("read_file", { Path: root + "/in/../../secret.txt" }), policy()).decision, "deny");
  if (process.platform === "win32") assert.equal(decide(call("read_file", { Path: root + "\\in\\..\\..\\secret.txt" }), policy()).decision, "deny");
  assert.equal(decide(call("read_file", { Path: path.join(root + "-evil", "in", "a") }), policy()).decision, "deny");
});

test("guard checks array and nested path values", () => {
  const ok = path.join(root, "in", "a");
  const outside = path.join(tmp, "other", "win.ini");
  assert.equal(decide(call("read_file", { Path: ok, Paths: [outside] }), policy()).decision, "deny");
  assert.equal(decide(call("read_file", { Path: ok, Nested: { Path: outside } }), policy()).decision, "deny");
  assert.equal(decide(call("read_file", { Path: ok, Paths: [ok, path.join(root, "out", "b")] }), policy()).decision, "allow");
  assert.equal(decide(call("read_file", { Path: ok, Paths: null }), policy()).decision, "deny");
  assert.equal(decide(call("read_file", { Path: ok, Dir: 5 }), policy()).decision, "deny");
});

test("guard checks path-looking values under unlabelled keys", () => {
  const ok = path.join(root, "in", "a");
  assert.equal(decide(call("read_file", { Path: ok, Target: path.join(tmp, "other", "win.ini") }), policy()).decision, "deny");
  assert.equal(decide(call("read_file", { Path: ok, Target: "/etc/passwd" }), policy()).decision, "deny");
  assert.equal(decide(call("read_file", { Path: ok, Target: "~/secret" }), policy()).decision, "deny");
  assert.equal(decide(call("write_file", { Path: path.join(root, "out", "a"), Content: "see /etc/passwd and C:\\x" }), policy()).decision, "allow");
});

test("guard decodes file:// URIs and rejects foreign hosts", () => {
  const fwd = root.replace(/\\/g, "/");
  const uri = (p) => "file://" + (p.startsWith("/") ? "" : "/") + p;
  assert.equal(decide(call("read_file", { Path: uri(fwd + "/in/%2e%2e/%2e%2e/x") }), policy()).decision, "deny");
  assert.equal(decide(call("read_file", { Path: uri(fwd + "/in/a%20b.pdf") }), policy()).decision, "allow");
  assert.equal(decide(call("read_file", { Path: uri(fwd + "/in/%zz") }), policy()).decision, "deny");
  assert.equal(decide(call("read_file", { Path: "file://host/share/x" }), policy()).decision, "deny");
});

test("guard blocks commands, browser and unknown tools by default", () => {
  for (const name of ["run_command", "browser_click_element", "call_mcp_tool", "some_new_tool"]) {
    const r = decide(call(name, { CommandLine: "dir" }), policy());
    assert.equal(r.decision, "deny");
    assert.equal(r.reason, `not allowed for this job: ${name}`);
  }
  assert.equal(decide(call("finish", {}), policy()).decision, "allow");
});

test("guard allows image-generator subagent only when policy says so", () => {
  const p = policy({ allowTools: ["invoke_subagent"], subagentTypes: ["image-generator"] });
  assert.equal(decide(call("invoke_subagent", { TypeName: "image-generator", Prompt: "x" }), p).decision, "allow");
  assert.equal(decide(call("invoke_subagent", { TypeName: "self" }), p).decision, "deny");
  assert.equal(decide(call("invoke_subagent", { TypeName: "image-generator" }), policy()).decision, "deny");
});

test("guard read tool without a path is denied", () => {
  assert.equal(decide(call("read_file", {}), policy()).decision, "deny");
  assert.equal(decide(call("write_file", { Content: "x" }), policy()).decision, "deny");
});

test("guard CLI fails closed", () => {
  const dir = fs.mkdtempSync(path.join(tmp, "agents-"));
  fs.writeFileSync(path.join(dir, "guard-policy.json"), "{not json");
  const r = spawnSync(process.execPath, [GUARD], { cwd: dir, input: JSON.stringify({ toolCall: call("finish", {}) }), encoding: "utf8" });
  const res = JSON.parse(r.stdout);
  assert.equal(res.decision, "deny");
  assert.match(res.reason, /^guard error: /);
});

test("guard CLI logs decisions to <root>/guard.log", () => {
  const job = fs.mkdtempSync(path.join(tmp, "job-"));
  const dir = path.join(job, ".agents");
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "guard-policy.json"), JSON.stringify({ ...policy(), root: job }));
  const r = spawnSync(process.execPath, [GUARD], { cwd: dir, input: JSON.stringify({ toolCall: call("run_command", { CommandLine: "dir" }) }), encoding: "utf8" });
  assert.equal(JSON.parse(r.stdout).decision, "deny");
  const line = JSON.parse(fs.readFileSync(path.join(job, "guard.log"), "utf8").trim());
  assert.equal(line.name, "run_command");
  assert.equal(line.decision, "deny");
});

// ---- agy runner ----
const FAKE = path.join(path.dirname(GUARD), "..", "..", "tests", "fixtures", "fake-agy.mjs");
const withEnv = (vars, fn) => {
  const old = {};
  for (const k of Object.keys(vars)) { old[k] = process.env[k]; process.env[k] = vars[k]; }
  try { return fn(); } finally { for (const k of Object.keys(old)) { if (old[k] === undefined) delete process.env[k]; else process.env[k] = old[k]; } }
};

test("parseResult reads success JSON", () => {
  const r = parseResult({ code: 0, stdout: 'noise\n{"status":"SUCCESS","response":"hi","usage":{"a":1}}\n', stderr: "" });
  assert.equal(r.status, "SUCCESS");
  assert.equal(r.response, "hi");
  assert.deepEqual(r.deniedActions, []);
  assert.deepEqual(r.usage, { a: 1 });
});

test("parseResult reads AGY_ERROR from stderr", () => {
  const r = parseResult({ code: 3, stdout: "", stderr: 'error: x\nAGY_ERROR: {"short_error":"boom","reason":"x"}\n' });
  assert.equal(r.status, "ERROR");
  assert.equal(r.error, "boom");
  assert.equal(r.reason, "x");
});

test("parseResult with no output", () => {
  const r = parseResult({ code: 1, stdout: "", stderr: "" });
  assert.equal(r.status, "ERROR");
  assert.equal(r.error, "no output");
});

test("parseResult maps denied_actions and timeout reason", () => {
  const d = parseResult({ stdout: '{"status":"SUCCESS","response":"r","denied_actions":[{"action":"command"}]}', stderr: "" });
  assert.deepEqual(d.deniedActions, [{ action: "command" }]);
  const r = withEnv({ FAKE_AGY_MODE: "timeout" }, () => runAgy(FAKE, ["-p", "x"], { cwd: tmp, timeoutMs: 20000 }));
  assert.equal(parseResult(r).reason, "print_timeout");
});

test("parseUsage reads both Gemini windows", () => {
  const text = "Gemini Models\tWeekly Limit Remaining\t100%\t2026-12-20T18:28:26Z\nGemini Models\tFive Hour Limit Remaining\t7%\t2026-12-13T23:00:00Z\nClaude and GPT models\tWeekly Limit Remaining\t100%\t";
  assert.deepEqual(parseUsage(text), { weekly: 100, fiveHour: 7 });
  assert.deepEqual(parseUsage(""), { weekly: null, fiveHour: null });
});

test("findAgy prefers SKILL_ROUTER_AGY", () => {
  assert.equal(findAgy({ SKILL_ROUTER_AGY: FAKE, PATH: "" }), FAKE);
});

test("findAgy returns null when nothing exists", () => {
  const empty = path.join(tmp, "empty");
  fs.mkdirSync(empty, { recursive: true });
  assert.equal(findAgy({ PATH: "", LOCALAPPDATA: empty, HOME: empty, USERPROFILE: empty }), null);
});

test("runAgy passes prompt bytes unchanged", () => {
  const log = path.join(tmp, "agy.log");
  const prompt = 'a "b" %PATH% & ç ğ\nline2';
  const r = withEnv({ FAKE_AGY_LOG: log, FAKE_AGY_MODE: "ok" }, () => runAgy(FAKE, ["-p", prompt], { cwd: tmp, timeoutMs: 20000 }));
  assert.equal(r.code, 0);
  assert.equal(r.timedOut, false);
  const logged = JSON.parse(fs.readFileSync(log, "utf8").trim().split("\n").pop());
  assert.equal(logged.args[1], prompt);
});

test("findAgy returns null for a missing override", () => {
  const dir = path.join(tmp, "pathdir");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, process.platform === "win32" ? "agy.exe" : "agy"), "");
  assert.equal(findAgy({ SKILL_ROUTER_AGY: path.join(tmp, "nope", "agy"), PATH: dir }), null);
});

// ---------- store ----------
const withHome = (fn) => {
  const prev = process.env.SKILL_ROUTER_HOME;
  process.env.SKILL_ROUTER_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "skill-router-store-"));
  try { return fn(); } finally { if (prev === undefined) delete process.env.SKILL_ROUTER_HOME; else process.env.SKILL_ROUTER_HOME = prev; }
};

test("classConfig merges overrides", () => {
  const state = loadStateFresh({ classes: { quick: { model: "gemini-4-neon-low" } } });
  const c = classConfig("quick", state);
  assert.equal(c.model, "gemini-4-neon-low");
  assert.equal(c.mode, "plan");
  assert.deepEqual(c.allowTools, ["search_web"]);
});

function loadStateFresh(over = {}) {
  return withHome(() => ({ ...loadState(), ...over }));
}

test("classConfig rejects unknown class", () => {
  assert.throws(() => classConfig("nope", loadStateFresh()), /unknown class: nope/);
});

test("document is the only class with commands", () => {
  const s = loadStateFresh();
  for (const n of ["research", "read", "quick", "deep", "code", "image", "document"]) {
    assert.equal(classConfig(n, s).commands, n === "document", n);
  }
  assert.deepEqual(classConfig("image", s).subagentTypes, ["image-generator"]);
  assert.equal(classConfig("code", s).model, "gemini-4-neon-high");
});

test("capabilities overlays learned on defaults", () => {
  const s = loadStateFresh({ learned: [{ job: "READ A WEB PAGE", class: "research", status: "verified", source: "learned" }] });
  const caps = capabilities(s);
  const hit = caps.filter((c) => c.job.toLowerCase() === "read a web page");
  assert.equal(hit.length, 1);
  assert.equal(hit[0].status, "verified");
  assert.ok(caps.some((c) => c.status === "failed" && /WAV/.test(c.job)));
});

test("learn adds a new job and updates an existing one", () => {
  const s = loadStateFresh();
  const a = learn(s, { job: "read/summarise a PDF", cls: "read", result: "ok", note: "n" });
  assert.equal(a.status, "verified");
  assert.equal(a.source, "learned");
  const b = learn(s, { job: "translate text", cls: "quick", result: "fail" });
  assert.equal(b.status, "failed");
  assert.ok(b.firstSeen && b.lastSeen);
  const c = learn(s, { job: "translate text", cls: "quick", result: "ok" });
  assert.equal(c.status, "verified");
  assert.equal(s.learned.filter((x) => x.job === "translate text").length, 1);
});

test("nextModel ladder", () => {
  const m = (x) => `gemini-4-${x}`;
  assert.equal(nextModel(m("hydrogen-low")), m("hydrogen-medium"));
  assert.equal(nextModel(m("hydrogen-medium")), m("hydrogen-high"));
  assert.equal(nextModel(m("hydrogen-high")), m("neon-high"));
  assert.equal(nextModel(m("neon-xhigh")), m("carbon-high"));
  assert.equal(nextModel(m("carbon-high")), null);
  assert.equal(nextModel("foo"), null);
});

test("state survives a round trip", () => {
  withHome(() => {
    const s = loadState();
    assert.deepEqual(s.learned, []);
    learn(s, { job: "x", cls: "quick", result: "ok" });
    saveState(s);
    assert.ok(geminiFile().endsWith("gemini.json"));
    assert.equal(loadState().learned[0].job, "x");
  });
});

// ---- job folder ----
const jobCfg = (extra = {}) => ({ model: "m", mode: "plan", allowTools: ["web_search"], subagentTypes: [], commands: false, ...extra });
const jobSrc = fs.mkdtempSync(path.join(os.tmpdir(), "skill-router-jobsrc-"));
const jobFile = (name, body = "x") => { const p = path.join(jobSrc, name); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, body); return p; };

test("makeJob stages only the given files and writes hook + policy", () => {
  const a = jobFile("a.txt"), b = jobFile("sub/a.txt", "y");
  const job = makeJob("research", jobCfg(), [a, b]);
  try {
    assert.deepEqual(fs.readdirSync(job.inDir).sort(), ["a-1.txt", "a.txt"]);
    assert.equal(job.staged.length, 2);
    assert.ok(fs.existsSync(job.outDir));
    const pol = JSON.parse(fs.readFileSync(path.join(job.root, ".agents", "guard-policy.json"), "utf8"));
    assert.equal(pol.root, job.root);
    assert.deepEqual(pol.read, ["in", "out"]);
    assert.deepEqual(pol.write, ["out"]);
    assert.deepEqual(pol.allowTools, ["web_search"]);
    assert.deepEqual(pol.subagentTypes, []);
    const hooks = JSON.parse(fs.readFileSync(path.join(job.root, ".agents", "hooks.json"), "utf8"));
    const cmd = hooks["skill-router-guard"].PreToolUse[0].hooks[0].command;
    assert.ok(cmd.includes("guard.mjs"));
    const inner = process.platform === "win32" ? cmd.slice(1, -1) : cmd;
    assert.ok(inner.startsWith(`"${process.execPath}" "`) && inner.endsWith('"'));
  } finally { removeJob(job); }
  assert.ok(!fs.existsSync(job.root));
});

test("makeJob throws on missing input", () => {
  assert.throws(() => makeJob("research", jobCfg(), [path.join(jobSrc, "nope.txt")]), /input not found: /);
});

test("buildPrompt forbids commands unless the class allows them", () => {
  const job = makeJob("research", jobCfg(), [jobFile("p.txt")]);
  try {
    assert.match(buildPrompt(jobCfg(), job, "do it"), /do not run shell commands/i);
    assert.doesNotMatch(buildPrompt(jobCfg({ commands: true }), job, "do it"), /do not run shell commands/i);
    assert.ok(buildPrompt(jobCfg(), job, "do it").includes("p.txt"));
    assert.ok(buildPrompt(jobCfg(), job, "do it").endsWith("do it"));
  } finally { removeJob(job); }
});

test("buildPrompt moves long prompts to in/task.md", () => {
  const job = makeJob("research", jobCfg(), []);
  try {
    const long = "z".repeat(8001);
    const p = buildPrompt(jobCfg(), job, long);
    assert.equal(fs.readFileSync(path.join(job.inDir, "task.md"), "utf8"), long);
    assert.ok(p.includes("task.md"));
    assert.ok(!p.includes(long));
  } finally { removeJob(job); }
});

test("collectOutputs never overwrites", () => {
  const job = makeJob("research", jobCfg(), []);
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "skill-router-dest-"));
  try {
    fs.writeFileSync(path.join(job.outDir, "result.txt"), "new");
    fs.mkdirSync(path.join(job.outDir, "d"));
    fs.writeFileSync(path.join(job.outDir, "d", "n.txt"), "n");
    fs.writeFileSync(path.join(dest, "result.txt"), "old");
    const got = collectOutputs(job, dest);
    assert.equal(fs.readFileSync(path.join(dest, "result.txt"), "utf8"), "old");
    assert.equal(fs.readFileSync(path.join(dest, "result-1.txt"), "utf8"), "new");
    assert.equal(fs.readFileSync(path.join(dest, "d", "n.txt"), "utf8"), "n");
    assert.equal(got.length, 2);
  } finally { removeJob(job); fs.rmSync(dest, { recursive: true, force: true }); }
});

test("isTruncated table", () => {
  const ok = (extra) => ({ status: "SUCCESS", response: "line one\nline two\nline three", deniedActions: [], ...extra });
  assert.equal(isTruncated(ok()), false);
  assert.equal(isTruncated(ok({ deniedActions: [{}] })), true);
  assert.equal(isTruncated(ok({ response: "  \n" })), true);
  assert.equal(isTruncated(ok({ response: "Let me read the files now." })), true);
  assert.equal(isTruncated(ok({ response: "Dosyayı okuyacağım" })), true);
  assert.equal(isTruncated(ok({ status: "ERROR", reason: "print_timeout" })), true);
  assert.equal(isTruncated(ok({ status: "ERROR", reason: "other" })), false);
});

test.after(() => fs.rmSync(jobSrc, { recursive: true, force: true }));

test("collectOutputs skips symlinks", (t) => {
  const job = makeJob("research", jobCfg(), []);
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "skill-router-dest-"));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "skill-router-outside-"));
  try {
    fs.writeFileSync(path.join(outside, "secret.txt"), "secret");
    fs.writeFileSync(path.join(job.outDir, "real.txt"), "ok");
    try {
      fs.symlinkSync(path.join(outside, "secret.txt"), path.join(job.outDir, "link.txt"), "file");
      fs.symlinkSync(path.join(outside, "missing.txt"), path.join(job.outDir, "dangling.txt"), "file");
      fs.symlinkSync(outside, path.join(job.outDir, "dirlink"), "junction");
    } catch (e) {
      if (e.code === "EPERM") return t.skip("symlinks need privileges");
      throw e;
    }
    const got = collectOutputs(job, dest);
    assert.deepEqual(got.map((p) => path.basename(p)), ["real.txt"]);
    assert.deepEqual(fs.readdirSync(dest), ["real.txt"]);
  } finally {
    removeJob(job);
    fs.rmSync(dest, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test("generated hooks.json runs the guard as agy runs it (path with a space)", () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "skill router sp-"));
  const saved = { TMP: process.env.TMP, TEMP: process.env.TEMP, TMPDIR: process.env.TMPDIR };
  Object.assign(process.env, { TMP: base, TEMP: base, TMPDIR: base });
  const other = path.join(jobSrc, "other.txt");
  fs.writeFileSync(other, "o");
  let job;
  try {
    job = makeJob("research", jobCfg(), [jobFile("inside.txt")]);
    assert.ok(job.root.includes(" "), "job root should contain a space");
    const agents = path.join(job.root, ".agents");
    const command = JSON.parse(fs.readFileSync(path.join(agents, "hooks.json"), "utf8"))["skill-router-guard"].PreToolUse[0].hooks[0].command;
    const run = (filePath) => {
      const input = JSON.stringify({ toolCall: { name: "read_file", args: { Path: filePath } } });
      const opts = { cwd: agents, input, encoding: "utf8", timeout: 20000 };
      const r = process.platform === "win32"
        ? spawnSync("cmd.exe", ["/c", command], { ...opts, windowsVerbatimArguments: true })
        : spawnSync("sh", ["-c", command], opts);
      assert.equal(r.status, 0, `hook exited ${r.status}: ${r.stderr}`);
      return JSON.parse(r.stdout);
    };
    assert.equal(run(other).decision, "deny");
    assert.equal(run(job.staged[0]).decision, "allow");
    const log = fs.readFileSync(path.join(job.root, "guard.log"), "utf8").trim().split("\n");
    assert.equal(log.length, 2);
  } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    if (job) removeJob(job);
    fs.rmSync(base, { recursive: true, force: true });
  }
});
