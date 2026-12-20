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
import { collectArtifactImages, makeJob, buildPrompt, collectOutputs, isTruncated, removeJob } from "../scripts/gemini/job.mjs";
import * as jobs from "../scripts/gemini/job.mjs";

const GUARD = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..", "scripts", "gemini", "guard.mjs");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "skill-router-gemini-"));
const cleanup = [tmp];
const mkTmp = (prefix) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); cleanup.push(d); return d; };
process.on("exit", () => { for (const d of cleanup) fs.rmSync(d, { recursive: true, force: true }); });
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
  assert.equal(decide(call("read_file", { Path: ok, Dir: 5 }), policy()).decision, "allow", "numbers cannot be paths");
});

test("guard allows booleans and numbers under path-named keys", () => {
  assert.equal(decide(call("write_to_file", { Path: path.join(root, "out", "a"), EmptyFile: false }), policy()).decision, "allow");
  assert.equal(decide(call("find_by_name", { SearchDirectory: path.join(root, "in"), FullPath: true }), policy()).decision, "allow");
});

test("guard confines path arguments of allowed tools too", () => {
  const p = policy({ allowTools: ["generate_image", "read_url_content", "invoke_subagent"], subagentTypes: ["image-generator"] });
  const d = (name, args) => decide(call(name, args), p).decision;
  assert.equal(d("generate_image", { Prompt: "a cat", ImagePaths: ["~/Pictures/me.jpg"] }), "deny");
  assert.equal(d("generate_image", { Prompt: "a cat", ImagePaths: [path.join(tmp, "other", "me.jpg")] }), "deny");
  assert.equal(d("generate_image", { Prompt: "a cat", ImagePaths: [path.join(root, "in", "me.jpg")] }), "allow");
  assert.equal(d("generate_image", { Prompt: "a cat" }), "allow");
  assert.equal(d("read_url_content", { Url: "file:///C:/Users/x/.ssh/id_rsa" }), "deny");
  assert.equal(d("read_url_content", { Url: "FILE:" + path.join(root, "in", "a.txt") }), "deny", "file: URLs are denied even inside the job");
  assert.equal(d("read_url_content", { Link: " file:///etc/passwd" }), "deny");
  assert.equal(d("read_url_content", { Url: "https://example.com" }), "allow");
  assert.equal(d("invoke_subagent", { TypeName: "image-generator", Prompt: "edit C:/Users/x/a.png", Role: "Image maker" }), "allow");
  assert.equal(d("invoke_subagent", { TypeName: "image-generator", Prompt: "C:/Users/x/a.png" }), "allow", "Prompt is free text");
  assert.equal(d("invoke_subagent", { TypeName: "image-generator", Prompt: "x", ImagePath: "C:/Users/x/a.png" }), "deny");
  assert.equal(d("invoke_subagent", { TypeName: "image-generator", Prompt: "x", Paths: null }), "deny");
});

test("guard checks paths under name keys and relative escapes", () => {
  const p = policy({ allowTools: ["generate_image", "read_url_content"] });
  const d = (args, tool = "generate_image") => decide(call(tool, { Prompt: "a cat", ...args }), p).decision;
  for (const key of ["ImageName", "Name", "Target"]) {
    for (const bad of [path.join(tmp, "other", "me.jpg"), "~/me.jpg", "../me.jpg", "in/../../me.jpg", ".."]) {
      assert.equal(d({ [key]: bad }), "deny", `${key}: ${bad}`);
    }
    assert.equal(d({ [key]: path.join(root, "in", "me.jpg") }), "allow");
    assert.equal(d({ [key]: "robot_v1..2" }), "allow", "a plain name is not a path");
  }
  if (process.platform === "win32") assert.equal(d({ ImageName: "..\\..\\me.jpg" }), "deny");
  for (const key of ["ImageName", "Target"]) assert.equal(d({ [key]: "https://a/../../../../x" }), "deny", `${key} is not a URL key`);
  assert.equal(d({ Urls: ["https://example.com/a/../b"] }, "read_url_content"), "allow");
  assert.equal(d({ Url: "../../x" }, "read_url_content"), "deny", "only web URLs are exempt");
  assert.equal(d({ Prompt: "see ../notes" }), "allow", "Prompt is free text");
  assert.equal(d({ Url: "https://example.com/a/../b" }, "read_url_content"), "allow", "web URLs are not local paths");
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

test("parseResult maps denied_actions and timeout reason", async () => {
  const d = parseResult({ stdout: '{"status":"SUCCESS","response":"r","denied_actions":[{"action":"command"}]}', stderr: "" });
  assert.deepEqual(d.deniedActions, [{ action: "command" }]);
  const r = await withEnv({ FAKE_AGY_MODE: "timeout" }, () => runAgy(FAKE, ["-p", "x"], { cwd: tmp, timeoutMs: 20000 }));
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

test("runAgy passes prompt bytes unchanged", async () => {
  const log = path.join(tmp, "agy.log");
  const prompt = 'a "b" %PATH% & ç ğ\nline2';
  const r = await withEnv({ FAKE_AGY_LOG: log, FAKE_AGY_MODE: "ok" }, () => runAgy(FAKE, ["-p", prompt], { cwd: tmp, timeoutMs: 20000 }));
  assert.equal(r.code, 0);
  assert.equal(r.timedOut, false);
  const logged = JSON.parse(fs.readFileSync(log, "utf8").trim().split("\n").pop());
  assert.equal(logged.args[1], prompt);
});

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const waitGone = async (pid) => { for (let i = 0; i < 50 && alive(pid); i++) await new Promise((r) => setTimeout(r, 100)); return !alive(pid); };

test("runAgy kills the whole process tree when its time is up", async () => {
  const log = path.join(tmp, "agy-kill.log");
  const t0 = Date.now();
  const r = await withEnv({ FAKE_AGY_LOG: log, FAKE_AGY_MODE: "ok", FAKE_AGY_DELAY_MS: "60000" }, () => runAgy(FAKE, ["-p", "x"], { cwd: tmp, timeoutMs: 1500 }));
  assert.ok(Date.now() - t0 < 15000);
  assert.equal(r.timedOut, true);
  const logged = JSON.parse(fs.readFileSync(log, "utf8").trim().split("\n").pop());
  assert.ok(await waitGone(logged.pid), "fake agy is gone");
  assert.ok(await waitGone(logged.childPid), "its child is gone");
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
  process.env.SKILL_ROUTER_HOME = mkTmp("skill-router-store-");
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
cleanup.push(jobSrc);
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
    const g = hooks["skill-router-guard"];
    const cmd = g.PreToolUse[0].hooks[0].command;
    assert.equal(cmd, process.platform === "win32" ? ".\\guard.cmd" : "sh guard.sh");
    assert.deepEqual(g.SessionStart, [{ type: "command", command: cmd, timeout: 10 }]);
    const wrapper = fs.readFileSync(path.join(job.root, ".agents", process.platform === "win32" ? "guard.cmd" : "guard.sh"), "utf8");
    assert.ok(wrapper.includes(`"${process.execPath}" "`) && wrapper.includes("guard.mjs"));
    if (process.platform === "win32") assert.ok(wrapper.endsWith("%*\r\n"));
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
    const p = buildPrompt(jobCfg(), job, "do it");
    assert.ok(p.includes("p.txt"));
    assert.ok(p.endsWith("do it"));
    assert.ok(p.includes("in/") && p.includes("out/"));
    assert.ok(!p.includes(job.root) && !p.includes(os.tmpdir()), "no absolute temp path (it holds the user name)");
  } finally { removeJob(job); }
});

test("buildPrompt moves long prompts to in/task.md", () => {
  const job = makeJob("research", jobCfg(), []);
  try {
    const long = "z".repeat(8001);
    const p = buildPrompt(jobCfg(), job, long);
    assert.equal(fs.readFileSync(path.join(job.inDir, "task.md"), "utf8"), long);
    assert.ok(p.includes("in/task.md"));
    assert.ok(!p.includes(long));
    assert.ok(!p.includes(job.root));
  } finally { removeJob(job); }
});

test("buildPrompt long-prompt spill does not overwrite an input named task.md", () => {
  const job = makeJob("research", jobCfg(), [jobFile("task.md", "USER FILE")]);
  try {
    const long = "z".repeat(8001);
    const p = buildPrompt(jobCfg(), job, long);
    assert.equal(fs.readFileSync(path.join(job.inDir, "task.md"), "utf8"), "USER FILE");
    assert.equal(fs.readFileSync(path.join(job.inDir, "task-1.md"), "utf8"), long);
    assert.ok(p.includes("in/task-1.md"));
  } finally { removeJob(job); }
});

const withTmp = (base, fn) => {
  const saved = { TMP: process.env.TMP, TEMP: process.env.TEMP, TMPDIR: process.env.TMPDIR };
  Object.assign(process.env, { TMP: base, TEMP: base, TMPDIR: base });
  try { return fn(); } finally { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
};

test("makeJob roots the job at the real path of the temp folder", () => {
  const base = mkTmp("gemini-real-");
  const real = path.join(base, "real");
  fs.mkdirSync(real);
  fs.symlinkSync(real, path.join(base, "link"), "junction");
  const job = withTmp(path.join(base, "link"), () => makeJob("research", jobCfg(), []));
  try {
    const pol = JSON.parse(fs.readFileSync(path.join(job.root, ".agents", "guard-policy.json"), "utf8"));
    assert.equal(pol.root, fs.realpathSync.native(pol.root));
    assert.ok(pol.root.startsWith(fs.realpathSync.native(real)));
  } finally { removeJob(job); }
});

test("guard.cmd works when the guard and the job live under non-ASCII paths", { skip: process.platform !== "win32" }, () => {
  const base = mkTmp("gemini-ascii-");
  const odd = path.join(base, "Şükrü ığ test");
  fs.mkdirSync(odd);
  const guardCopy = path.join(odd, "guard.mjs");
  fs.copyFileSync(GUARD, guardCopy);
  const src = path.join(odd, "içerik.txt");
  fs.writeFileSync(src, "x");
  const other = path.join(base, "other.txt");
  fs.writeFileSync(other, "o");
  const job = withTmp(odd, () => makeJob("research", jobCfg(), [src], { guardPath: guardCopy }));
  try {
    assert.ok(job.root.includes("Şükrü ığ"));
    const agents = path.join(job.root, ".agents");
    const wrapper = fs.readFileSync(path.join(agents, "guard.cmd"), "utf8");
    assert.ok(wrapper.startsWith("@chcp 65001 >nul\r\n"));
    const command = JSON.parse(fs.readFileSync(path.join(agents, "hooks.json"), "utf8"))["skill-router-guard"].PreToolUse[0].hooks[0].command;
    const run = (p) => {
      const r = spawnSync("cmd.exe", ["/c", command], { cwd: agents, input: JSON.stringify({ toolCall: { name: "read_file", args: { Path: p } } }), encoding: "utf8", timeout: 20000, windowsVerbatimArguments: true });
      assert.equal(r.status, 0, `hook exited ${r.status}: ${r.stderr}`);
      return JSON.parse(r.stdout).decision;
    };
    assert.equal(run(job.staged[0]), "allow");
    assert.equal(run(other), "deny");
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
      const runners = [];
      if (process.platform === "win32") runners.push(spawnSync("cmd.exe", ["/c", command], { ...opts, windowsVerbatimArguments: true }));
      runners.push(spawnSync(command, { ...opts, shell: true }));
      const [r, ...rest] = runners;
      for (const x of rest) { assert.equal(x.status, 0, `shell hook exited ${x.status}: ${x.stderr}`); assert.equal(x.stdout, r.stdout); }
      assert.equal(r.status, 0, `hook exited ${r.status}: ${r.stderr}`);
      return JSON.parse(r.stdout);
    };
    assert.equal(run(other).decision, "deny");
    assert.equal(run(job.staged[0]).decision, "allow");
    const log = fs.readFileSync(path.join(job.root, "guard.log"), "utf8").trim().split("\n");
    assert.equal(log.length, process.platform === "win32" ? 4 : 2);
  } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    if (job) removeJob(job);
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("makeJob refuses secret files", () => {
  const jobsDir = path.join(fs.realpathSync.native(os.tmpdir()), "skill-router-gemini");
  for (const name of [".env", ".env.example", ".ENV.local", "a.pem", "b.KEY", "id_rsa", "id_ed25519.pub"]) {
    const marker = jobFile(`secret/${name}`);
    const ok = jobFile("secret-ok.txt");
    const before = fs.existsSync(jobsDir) ? fs.readdirSync(jobsDir).length : 0;
    assert.throws(() => makeJob("research", jobCfg(), [ok, marker]), { message: `secret file refused: ${name}` });
    assert.equal(fs.existsSync(jobsDir) ? fs.readdirSync(jobsDir).length : 0, before, "no job folder left");
  }
  const job = makeJob("research", jobCfg(), [jobFile("environment.ts"), jobFile("keyboard.tsx")]);
  removeJob(job);
});

test("stageFiles keeps paths relative to base", () => {
  const inDir = mkTmp("gemini-in-");
  const scene = jobFile("src/a b/Şahne.tsx", "s"), index = jobFile("src/index.ts", "one");
  assert.deepEqual(jobs.stageFiles(inDir, [scene, index], { base: jobSrc }),
    [path.join(inDir, "src", "a b", "Şahne.tsx"), path.join(inDir, "src", "index.ts")]);
  fs.writeFileSync(index, "two");
  jobs.stageFiles(inDir, [index], { base: jobSrc });
  assert.deepEqual(fs.readdirSync(path.join(inDir, "src")).sort(), ["a b", "index.ts"]);
  assert.equal(fs.readFileSync(path.join(inDir, "src", "index.ts"), "utf8"), "two");
});

test("stageFiles replaces only the copy of the same source", () => {
  const inDir = mkTmp("gemini-in-");
  const a = jobFile("same/a/index.ts", "a"), b = jobFile("same/b/index.ts", "b"), c = jobFile("same/c/index.ts", "c");
  jobs.stageFiles(inDir, [a, b]);
  const known = { [a]: "index.ts", [b]: "index-1.ts" };
  fs.writeFileSync(b, "b2");
  assert.deepEqual(jobs.stageFiles(inDir, [b, c], { known }), [path.join(inDir, "index-1.ts"), path.join(inDir, "index-2.ts")]);
  const read = (n) => fs.readFileSync(path.join(inDir, n), "utf8");
  assert.deepEqual([read("index.ts"), read("index-1.ts"), read("index-2.ts")], ["a", "b2", "c"]);
  assert.throws(() => jobs.stageFiles(inDir, [c], { known, base: path.dirname(c) }), /^Error: input names clash: index\.ts/);
  assert.equal(read("index.ts"), "a");
});

test("stageFiles rejects files outside base", () => {
  const inDir = mkTmp("gemini-in-");
  const inside = jobFile("proj/a.ts"), sibling = jobFile("proj-evil/x.ts");
  assert.throws(() => jobs.stageFiles(inDir, [inside, sibling], { base: path.join(jobSrc, "proj") }), /^Error: file outside --base: /);
  assert.deepEqual(fs.readdirSync(inDir), [], "nothing staged");
});

test("buildPrompt names nested files and resumed rounds", () => {
  const job = makeJob("research", jobCfg(), [jobFile("src/index.ts")], { base: jobSrc });
  try {
    assert.ok(buildPrompt(jobCfg(), job, "do it").includes("src/index.ts"));
    assert.ok(buildPrompt(jobCfg(), job, "do it", { resumed: true }).includes("New or updated input files in in/: src/index.ts."));
    assert.ok(buildPrompt(jobCfg(), { ...job, staged: [] }, "do it", { resumed: true }).includes("No new input files."));
  } finally { removeJob(job); }
});

// ---------- CLI: scripts/gemini.mjs ----------
const CLI = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..", "scripts", "gemini.mjs");
const FAKE_CLI = path.join(path.dirname(CLI), "..", "tests", "fixtures", "fake-agy.mjs");

function cli(args, env = {}) {
  const home = mkTmp("gemini-cli-");
  const tmpdir = path.join(home, "tmp");
  fs.mkdirSync(tmpdir);
  const log = path.join(home, "agy.log");
  const r = spawnSync(process.execPath, [CLI, ...args], {
    encoding: "utf8", cwd: env.CWD || home,
    env: { ...process.env, SKILL_ROUTER_HOME: home, SKILL_ROUTER_AGY: FAKE_CLI, FAKE_AGY_LOG: log, FAKE_AGY_HOOKS: "1", TMP: tmpdir, TEMP: tmpdir, TMPDIR: tmpdir,
      USERPROFILE: home, HOME: home, ...env },
  });
  let json = null;
  try { json = JSON.parse(r.stdout); } catch { /* not JSON */ }
  const calls = fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
  return { ...r, json, calls, home, agyCall: calls.find((c) => c.args[0] === "-p") };
}

test("cli run research sends plan mode and the class model", () => {
  const r = cli(["run", "--class", "research", "--prompt", "hi"]);
  assert.equal(r.status, 0);
  assert.equal(r.json.ok, true);
  assert.equal(r.json.response, "done");
  const a = r.agyCall.args;
  assert.ok(a.includes("--mode") && a.includes("plan"));
  assert.equal(a[a.indexOf("--model") + 1], "gemini-4-neon-medium");
  assert.ok(!a.includes("--sandbox") && !a.includes("--add-dir"));
});

test("cli run document omits plan mode", () => {
  const r = cli(["run", "--class", "document", "--prompt", "hi"]);
  assert.ok(!r.agyCall.args.includes("--mode"));
});

test("cli run --model overrides the class model", () => {
  const r = cli(["run", "--class", "research", "--prompt", "hi", "--model", "gemini-4-carbon-high"]);
  assert.equal(r.agyCall.args[r.agyCall.args.indexOf("--model") + 1], "gemini-4-carbon-high");
  assert.equal(r.json.model, "gemini-4-carbon-high");
});

test("cli run copies outputs without overwriting", () => {
  const dest = mkTmp("gemini-dest-");
  fs.writeFileSync(path.join(dest, "result.txt"), "mine");
  const r = cli(["run", "--class", "document", "--prompt", "hi", "--dest", dest], { FAKE_AGY_MODE: "write" });
  assert.equal(fs.readFileSync(path.join(dest, "result.txt"), "utf8"), "mine");
  assert.equal(fs.readFileSync(path.join(dest, "result-1.txt"), "utf8"), "result");
  assert.ok(fs.existsSync(path.join(dest, "pic.jpg")));
  assert.equal(r.json.files.length, 2);
  fs.rmSync(dest, { recursive: true, force: true });
});

test("cli run reports truncation and a retry model", () => {
  const q = cli(["run", "--class", "quick", "--prompt", "hi"], { FAKE_AGY_MODE: "denied" });
  assert.equal(q.json.truncated, true);
  assert.equal(q.json.suggestedRetry.model, "gemini-4-hydrogen-medium");
  const d = cli(["run", "--class", "document", "--prompt", "hi"], { FAKE_AGY_MODE: "denied" });
  assert.equal(d.json.truncated, true);
  assert.equal(d.json.suggestedRetry, undefined);
});

test("cli run reports an agy error", () => {
  const r = cli(["run", "--class", "research", "--prompt", "hi"], { FAKE_AGY_MODE: "error" });
  assert.equal(r.status, 0);
  assert.equal(r.json.ok, false);
  assert.equal(r.json.error, "boom");
});

test("cli run refuses at zero quota and warns below 10%", () => {
  const zero = cli(["run", "--class", "research", "--prompt", "hi"],
    { FAKE_AGY_USAGE: "Gemini Models\tWeekly Limit Remaining\t0%\tx\nGemini Models\tFive Hour Limit Remaining\t50%\tx\n" });
  assert.equal(zero.json.ok, false);
  assert.equal(zero.json.error, "quota");
  assert.equal(zero.agyCall, undefined);
  const low = cli(["run", "--class", "research", "--prompt", "hi"],
    { FAKE_AGY_USAGE: "Gemini Models\tWeekly Limit Remaining\t50%\tx\nGemini Models\tFive Hour Limit Remaining\t5%\tx\n" });
  assert.equal(low.json.ok, true);
  assert.equal(low.json.quotaLow, true);
});

test("cli quota is cached for 10 minutes", () => {
  const home = mkTmp("gemini-cli-");
  const log = path.join(home, "agy.log");
  const env = { ...process.env, SKILL_ROUTER_HOME: home, SKILL_ROUTER_AGY: FAKE_CLI, FAKE_AGY_LOG: log, FAKE_AGY_HOOKS: "1" };
  for (let i = 0; i < 2; i++) spawnSync(process.execPath, [CLI, "run", "--class", "quick", "--prompt", "hi"], { env, cwd: home });
  const calls = fs.readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(calls.filter((c) => c.args[0] === "usage").length, 1);
  assert.equal(calls.filter((c) => c.args[0] === "-p").length, 2);
});

test("cli agy missing", () => {
  const env = { SKILL_ROUTER_AGY: path.join(os.tmpdir(), "no-such-agy.mjs"), PATH: "" };
  const s = cli(["status"], env);
  assert.equal(s.status, 0);
  assert.equal(s.json.error, "agy-missing");
  assert.equal(s.json.installed, false);
  const r = cli(["run", "--class", "quick", "--prompt", "hi"], env);
  assert.equal(r.status, 0);
  assert.equal(r.json.error, "agy-missing");
});

test("cli not logged in", () => {
  const s = cli(["status"], { FAKE_AGY_USAGE_CODE: "1" });
  assert.equal(s.json.loggedIn, false);
  const r = cli(["run", "--class", "quick", "--prompt", "hi"], { FAKE_AGY_USAGE_CODE: "1" });
  assert.equal(r.json.error, "not-logged-in");
  const ok = cli(["status"]);
  assert.equal(ok.json.loggedIn, true);
  assert.equal(ok.json.quota.weekly, 100);
});

test("cli bad usage and handled errors", () => {
  const r = cli(["run", "--class", "quick"]);
  assert.equal(r.status, 1);
  assert.ok(r.stderr.length > 0);
  const u = cli(["run", "--class", "nope", "--prompt", "x"]);
  assert.equal(u.status, 0);
  assert.equal(u.json.error, "unknown class: nope");
  const f = cli(["run", "--class", "quick", "--prompt", "x", "--files", "no-such-file.pdf"]);
  assert.equal(f.status, 0);
  assert.match(f.json.error, /^input not found: /);
});

test("cli refuses secrets as input and as prompt", () => {
  const env = jobFile("cli-secret/.env", "KEY=1");
  for (const args of [["--prompt", "x", "--files", env], ["--prompt", `@${env}`]]) {
    const r = cli(["run", "--class", "quick", ...args]);
    assert.equal(r.status, 0);
    assert.equal(r.json.error, "secret file refused: .env");
    assert.equal(r.agyCall, undefined);
  }
});

test("cli run --base keeps folders and rejects files outside it", () => {
  const f = jobFile("cli base/src/Şahne.tsx"), other = jobFile("other.txt");
  const ok = cli(["run", "--class", "quick", "--prompt", "x", "--files", f, "--base", path.join(jobSrc, "cli base")]);
  assert.ok(ok.agyCall.args[1].includes("src/Şahne.tsx"));
  const bad = cli(["run", "--class", "quick", "--prompt", "x", "--files", other, "--base", path.join(jobSrc, "cli base")]);
  assert.equal(bad.status, 0);
  assert.match(bad.json.error, /^file outside --base: /);
});

test("cli run reads @file prompts and stages files", () => {
  const home = mkTmp("gemini-cli-");
  fs.writeFileSync(path.join(home, "p.txt"), "PROMPT-FROM-FILE");
  fs.writeFileSync(path.join(home, "a.txt"), "a");
  const r = cli(["run", "--class", "read", "--prompt", "@p.txt", "--files", "a.txt"], { CWD: home });
  assert.ok(r.agyCall.args[1].includes("PROMPT-FROM-FILE"));
  assert.ok(r.agyCall.args[1].includes("a.txt"));
});

test("cli run with a missing @prompt file", () => {
  const r = cli(["run", "--class", "quick", "--prompt", "@no-such-prompt.txt"]);
  assert.equal(r.status, 0);
  assert.deepEqual(r.json, { ok: false, error: "prompt file not found: no-such-prompt.txt" });
  assert.equal(r.agyCall, undefined);
});

test("cli run kills agy when the guard does not start in time", () => {
  const t0 = Date.now();
  const r = cli(["run", "--class", "quick", "--prompt", "hi"], { FAKE_AGY_HOOKS: "0", FAKE_AGY_DELAY_MS: "60000", SKILL_ROUTER_GUARD_WAIT_MS: "500" });
  assert.ok(Date.now() - t0 < 10000, `took ${Date.now() - t0} ms`);
  assert.equal(r.json.ok, false);
  assert.equal(r.json.error, "guard-not-running");
  assert.ok(fs.existsSync(r.json.jobDir), "job folder is kept");
  const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const t1 = Date.now();
  while ((alive(r.agyCall.pid) || alive(r.agyCall.childPid)) && Date.now() - t1 < 5000) { /* wait for the kill to land */ }
  assert.ok(!alive(r.agyCall.pid), "fake agy is gone");
  assert.ok(!alive(r.agyCall.childPid), "its child is gone");
});

test("cli always refuses document", () => {
  const d = cli(["always", "--class", "document"]);
  assert.equal(d.json.ok, false);
  assert.equal(d.json.error, "document jobs always ask");
  const r = cli(["always", "--class", "research"]);
  assert.deepEqual(r.json.always, ["research"]);
});

test("cli learn then caps shows it", () => {
  const home = mkTmp("gemini-cli-");
  const env = { ...process.env, SKILL_ROUTER_HOME: home, SKILL_ROUTER_AGY: FAKE_CLI };
  const l = spawnSync(process.execPath, [CLI, "learn", "--class", "read", "--job", "translate a poem", "--result", "ok", "--note", "n"], { env, encoding: "utf8" });
  assert.equal(JSON.parse(l.stdout).capability.job, "translate a poem");
  const c = JSON.parse(spawnSync(process.execPath, [CLI, "caps"], { env, encoding: "utf8" }).stdout);
  assert.ok(c.capabilities.some((x) => x.job === "translate a poem" && x.status === "verified"));
});

test("cli install-answer stores the answer", () => {
  const r = cli(["install-answer", "yes"]);
  assert.equal(r.json.install.answer, "yes");
  assert.ok(r.json.install.at);
  assert.equal(JSON.parse(fs.readFileSync(path.join(r.home, "gemini.json"), "utf8")).install.answer, "yes");
});

test("cli job folder is removed after run, --keep keeps it", () => {
  const a = cli(["run", "--class", "quick", "--prompt", "hi"]);
  assert.equal(a.json.jobDir, undefined);
  assert.ok(!fs.existsSync(a.agyCall.cwd));
  const b = cli(["run", "--class", "quick", "--prompt", "hi", "--keep"]);
  assert.ok(fs.existsSync(b.json.jobDir));
  fs.rmSync(b.json.jobDir, { recursive: true, force: true });
});

test("makeJob cleans up after a failed copy", () => {
  const base = mkTmp("gemini-tmp-");
  const saved = { TMP: process.env.TMP, TEMP: process.env.TEMP, TMPDIR: process.env.TMPDIR };
  process.env.TMP = process.env.TEMP = process.env.TMPDIR = base;
  try {
    const good = path.join(base, "a.txt");
    fs.writeFileSync(good, "a");
    const dir = path.join(base, "adir");
    fs.mkdirSync(dir);
    assert.throws(() => makeJob("quick", { allowTools: [] }, [good, dir]), /input is not a file/);
    const jobs = path.join(base, "skill-router-gemini");
    assert.deepEqual(fs.existsSync(jobs) ? fs.readdirSync(jobs) : [], []);
  } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("cli run rejects a directory in --files", () => {
  const home = mkTmp("gemini-cli-");
  const r = cli(["run", "--class", "quick", "--prompt", "x", "--files", home]);
  assert.equal(r.status, 0);
  assert.match(r.json.error, /^input is not a file: /);
});

test("cli run re-checks login after a cached not-logged-in", () => {
  const home = mkTmp("gemini-cli-");
  const log = path.join(home, "agy.log");
  const env = { ...process.env, SKILL_ROUTER_HOME: home, SKILL_ROUTER_AGY: FAKE_CLI, FAKE_AGY_LOG: log, FAKE_AGY_HOOKS: "1" };
  const go = (extra) => JSON.parse(spawnSync(process.execPath, [CLI, "run", "--class", "quick", "--prompt", "hi"], { env: { ...env, ...extra }, cwd: home, encoding: "utf8" }).stdout);
  assert.equal(go({ FAKE_AGY_USAGE_CODE: "1" }).error, "not-logged-in");
  assert.equal(go({}).ok, true);
  const calls = fs.readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(calls.filter((c) => c.args[0] === "usage").length, 2);
});

test("guard answers SessionStart with {} and logs it", () => {
  const job = fs.mkdtempSync(path.join(tmp, "job-"));
  const dir = path.join(job, ".agents");
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "guard-policy.json"), JSON.stringify({ ...policy(), root: job }));
  const art = path.join(tmp, "home", ".gemini", "antigravity-cli", "brain", "abc");
  for (const payload of [{ hookEventName: "SessionStart", artifactDirectoryPath: art }, { hookEventName: "SessionStart", artifactDirectoryPath: art }]) {
    const r = spawnSync(process.execPath, [GUARD], { cwd: dir, input: JSON.stringify(payload), encoding: "utf8" });
    assert.deepEqual(JSON.parse(r.stdout), {});
  }
  const lines = fs.readFileSync(path.join(job, "guard.log"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(lines[0], { event: "session-start", artifactDirectoryPath: art });
  assert.equal(lines.length, 2);
});

test("guard allows the agy artifact folder under ~/.gemini only", () => {
  const home = path.join(tmp, "home");
  const art = path.join(home, ".gemini", "antigravity-cli", "brain", "abc");
  const read = (p, dir) => decide(call("read_file", { Path: p }), policy(), dir, home).decision;
  const write = (p, dir) => decide(call("write_file", { Path: p }), policy(), dir, home).decision;
  assert.equal(read(path.join(art, "plan.md"), art), "allow");
  assert.equal(write(path.join(art, "implementation_plan.md"), art), "allow");
  assert.equal(read(path.join(art + "-sibling", "plan.md"), art), "deny");
  assert.equal(read(path.join(art, "plan.md"), undefined), "deny");
  const outside = path.join(os.tmpdir(), "elsewhere");
  assert.equal(read(path.join(outside, "x"), outside), "deny");
  assert.equal(read(path.join(home, ".gemini", "x"), path.join(home, ".gemini")), "deny");
  assert.equal(read(path.join(home, "secret.txt"), home), "deny");
  const gen = (p) => decide(call("generate_image", { Prompt: "x", ImagePaths: [p] }), policy({ allowTools: ["generate_image"] }), art, home).decision;
  assert.equal(gen(path.join(art, "pic.png")), "allow");
  assert.equal(gen(path.join(home, "pic.png")), "deny");
  assert.equal(read("x", "relative/.gemini"), "deny");
});

test("cli run fails with guard-not-running when agy never runs the hook", () => {
  const r = cli(["run", "--class", "document", "--prompt", "hi", "--dest", os.tmpdir()], { FAKE_AGY_HOOKS: "0", FAKE_AGY_MODE: "write" });
  assert.equal(r.json.ok, false);
  assert.equal(r.json.error, "guard-not-running");
  assert.ok(fs.existsSync(r.json.jobDir), "job folder is kept");
  assert.equal(r.json.files, undefined);
  assert.ok(!fs.existsSync(path.join(os.tmpdir(), "result.txt")));
});

test("cli run reports guard denials from the hook run", () => {
  const f = path.join(mkTmp("gemini-in-"), "a.txt");
  fs.writeFileSync(f, "x"); cleanup.push(path.dirname(f));
  const r = cli(["run", "--class", "read", "--prompt", "hi", "--files", f]);
  assert.equal(r.json.ok, true);
  assert.deepEqual(r.json.guardDenials, []);
});

test("collectArtifactImages copies new images from a trusted artifact folder only", () => {
  const home = mkTmp("gemini-home-");
  const art = path.join(home, ".gemini", "brain", "x");
  fs.mkdirSync(art, { recursive: true });
  const dest = mkTmp("gemini-dest-");
  fs.writeFileSync(path.join(art, "old.png"), "old");
  fs.utimesSync(path.join(art, "old.png"), new Date(Date.now() - 3600e3), new Date(Date.now() - 3600e3));
  fs.writeFileSync(path.join(art, "new.PNG"), "new");
  fs.writeFileSync(path.join(art, "plan.md"), "md");
  fs.writeFileSync(path.join(dest, "new.PNG"), "mine");
  const since = Date.now() - 60e3;
  const got = collectArtifactImages([art, art, mkTmp("gemini-dest-")], dest, since, home);
  assert.deepEqual(got.map((f) => path.basename(f)), ["new-1.PNG"]);
  assert.equal(fs.readFileSync(path.join(dest, "new.PNG"), "utf8"), "mine");
  const elsewhere = mkTmp("gemini-dest-");
  fs.writeFileSync(path.join(elsewhere, "x.png"), "x");
  assert.deepEqual(collectArtifactImages([elsewhere], dest, since, home), []);
});

test("cli run image copies the picture from the artifact folder into --dest", () => {
  const home = mkTmp("gemini-home-");
  const art = path.join(home, ".gemini", "brain", "cli");
  const dest = mkTmp("gemini-dest-");
  const r = cli(["run", "--class", "image", "--prompt", "hi", "--dest", dest], { FAKE_AGY_MODE: "artifact", FAKE_AGY_ARTIFACT_DIR: art, USERPROFILE: home, HOME: home });
  assert.equal(r.json.ok, true);
  assert.deepEqual(fs.readdirSync(dest), ["plane.jpg"]);
  assert.equal(r.json.files.length, 1);
  const other = cli(["run", "--class", "research", "--prompt", "hi", "--dest", mkTmp("gemini-dest-")], { FAKE_AGY_MODE: "artifact", FAKE_AGY_ARTIFACT_DIR: art, USERPROFILE: home, HOME: home });
  assert.deepEqual(other.json.files, []);
});

test("guard denies a payload without toolCall unless it is SessionStart", () => {
  const job = fs.mkdtempSync(path.join(tmp, "job-"));
  const dir = path.join(job, ".agents");
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "guard-policy.json"), JSON.stringify({ ...policy(), root: job }));
  const run = (payload) => JSON.parse(spawnSync(process.execPath, [GUARD], { cwd: dir, input: JSON.stringify(payload), encoding: "utf8" }).stdout);
  assert.deepEqual(run({ hookEventName: "PreToolUse" }), { decision: "deny", reason: "guard error: no toolCall" });
  assert.deepEqual(run({}), { decision: "deny", reason: "guard error: no toolCall" });
  assert.deepEqual(run({ hookEventName: "SessionStart" }), {});
  assert.match(fs.readFileSync(path.join(job, "guard.log"), "utf8"), /session-start/);
});

test("cli caps shows the always list", () => {
  const home = mkTmp("gemini-cli-");
  const env = { ...process.env, SKILL_ROUTER_HOME: home, SKILL_ROUTER_AGY: FAKE_CLI };
  const go = (...a) => JSON.parse(spawnSync(process.execPath, [CLI, ...a], { env, encoding: "utf8" }).stdout);
  assert.deepEqual(go("caps").always, []);
  go("always", "--class", "research");
  assert.deepEqual(go("caps").always, ["research"]);
  assert.ok(Array.isArray(go("caps").capabilities));
});
