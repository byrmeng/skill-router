#!/usr/bin/env node
// skill-router: hand a job to Google's Gemini through the Antigravity CLI (agy).
// Prints JSON. Zero dependencies. Node 18+.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { findAgy, runAgy, startAgy, parseResult, parseUsage } from "./gemini/agy.mjs";
import { loadState, saveState, classConfig, capabilities, learn, nextModel } from "./gemini/store.mjs";
import { assertNotSecret, makeJob, buildPrompt, collectOutputs, collectArtifactImages, isTruncated, removeJob } from "./gemini/job.mjs";

const QUOTA_TTL_MS = 10 * 60 * 1000;
const DEFAULT_TIMEOUT_S = 180;
const GUARD_POLL_MS = 200;
const INPUT_ERROR = /^(input |secret file refused|file outside --base)/;

function arg(name, args) {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
}
const list = (v) => (v ? v.split(",").map((s) => s.trim()).filter(Boolean) : []);
const out = (x) => process.stdout.write(JSON.stringify(x, null, 2) + "\n");

const USAGE = `gemini <command>
  status                       is agy installed and logged in; quota left
  run --class <c> --prompt <text|@file> [--files a,b] [--base dir] [--model m] [--timeout s] [--dest dir] [--keep]
                               hand a job to Gemini; classes: research read quick deep code image document
  caps                         what Gemini is known to do (defaults plus learned)
  learn --class <c> --job "<text>" --result ok|fail [--note t]
  always --class <c> [--off]   stop asking before delegating this class
  install-answer yes|no        remember the answer to "install agy?"`;

// Run `agy usage` and fold it into state (quota + login). Returns {loggedIn, quota}.
async function checkUsage(agyPath, state) {
  const r = await runAgy(agyPath, ["usage"], { cwd: process.cwd(), timeoutMs: 30000 });
  const q = parseUsage(r.stdout);
  const loggedIn = r.code === 0 && /^Gemini Models/m.test(r.stdout);
  const checkedAt = new Date().toISOString();
  state.agy = { path: agyPath, loggedIn, checkedAt };
  state.quota = { weekly: q.weekly, fiveHour: q.fiveHour, checkedAt };
  saveState(state);
  return { loggedIn, quota: state.quota };
}

const quotaFresh = (state) => {
  const t = Date.parse(state.quota?.checkedAt);
  return Number.isFinite(t) && Date.now() - t < QUOTA_TTL_MS;
};

async function status() {
  const state = loadState();
  const agyPath = findAgy();
  if (!agyPath) return out({ ok: false, error: "agy-missing", installed: false, install: state.install });
  const { loggedIn, quota } = await checkUsage(agyPath, state);
  return out({ ok: true, installed: true, path: agyPath, loggedIn, quota, install: state.install });
}

function readGuardLog(job) {
  let text = "";
  try { text = fs.readFileSync(path.join(job.root, "guard.log"), "utf8"); } catch { return { denials: [], started: false, artifactDirs: [] }; }
  const denials = [], artifactDirs = [];
  let started = false;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line);
      if (e.event === "session-start") { started = true; if (e.artifactDirectoryPath) artifactDirs.push(e.artifactDirectoryPath); }
      else if (e.decision === "deny") denials.push({ name: e.name, reason: e.reason });
    } catch { /* skip a bad line */ }
  }
  return { denials, started, artifactDirs };
}

// Wait until the guard logs its session start, agy exits, or the time is up. True only if the guard started.
async function guardStarted(job, done, waitMs) {
  let exited = false;
  done.then(() => { exited = true; });
  const until = Date.now() + waitMs;
  for (;;) {
    if (readGuardLog(job).started) return true;
    if (exited || Date.now() >= until) return false;
    await new Promise((r) => setTimeout(r, GUARD_POLL_MS));
  }
}

async function run(args) {
  const cls = arg("class", args);
  const promptArg = arg("prompt", args);
  if (!cls || promptArg === undefined) {
    process.stderr.write(`gemini run: --class and --prompt are required\n${USAGE}\n`);
    process.exit(1);
  }
  const state = loadState();
  const agyPath = findAgy();
  if (!agyPath) return out({ ok: false, error: "agy-missing", install: state.install });

  let cfg;
  try { cfg = classConfig(cls, state); } catch (e) { return out({ ok: false, error: e.message }); }
  let userPrompt = promptArg;
  if (promptArg.startsWith("@")) {
    const file = promptArg.slice(1);
    try { assertNotSecret(file); } catch (e) { return out({ ok: false, error: e.message }); }
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) return out({ ok: false, error: `prompt file not found: ${file}` });
    userPrompt = fs.readFileSync(file, "utf8");
  }

  let loggedIn = true;
  if (state.agy?.loggedIn === false || !quotaFresh(state)) ({ loggedIn } = await checkUsage(agyPath, state));
  if (!loggedIn) return out({ ok: false, error: "not-logged-in" });
  const { weekly, fiveHour } = state.quota;
  if (weekly === 0 || fiveHour === 0) return out({ ok: false, error: "quota", quota: state.quota });
  const quotaLow = (weekly ?? 100) < 10 || (fiveHour ?? 100) < 10;

  const model = arg("model", args) || cfg.model;
  const t = Number(arg("timeout", args)) > 0 ? Number(arg("timeout", args)) : DEFAULT_TIMEOUT_S;
  const base = arg("base", args) && path.resolve(arg("base", args));
  let job;
  try { job = makeJob(cls, cfg, list(arg("files", args)).map((f) => path.resolve(f)), { base }); }
  catch (e) { if (INPUT_ERROR.test(e.message)) return out({ ok: false, error: e.message }); throw e; }

  const keep = args.includes("--keep");
  let keepJob = keep;
  try {
    const prompt = buildPrompt(cfg, job, userPrompt);
    const startedAt = Date.now() - 1000;
    const agy = startAgy(agyPath, ["-p", prompt, "--output-format", "json", "--print-timeout", `${t}s`, "--model", model,
      ...(cfg.mode === "plan" ? ["--mode", "plan"] : [])], { cwd: job.root, timeoutMs: (t + 30) * 1000 });
    const waitMs = Number(process.env.SKILL_ROUTER_GUARD_WAIT_MS) > 0 ? Number(process.env.SKILL_ROUTER_GUARD_WAIT_MS) : 20000;
    // No session-start line in time: agy is not running the guard, so stop it before Gemini can act unguarded.
    if (!(await guardStarted(job, agy.done, waitMs))) agy.kill();
    const r = await agy.done;
    const parsed = parseResult(r);
    const guard = readGuardLog(job);
    if (!guard.started) {
      // agy never ran the guard hook: nothing was contained, so collect nothing and keep the folder for inspection.
      keepJob = true;
      return out({ ok: false, error: "guard-not-running", jobDir: job.root });
    }
    const guardDenials = guard.denials;
    const dest = path.resolve(arg("dest", args) || process.cwd());
    const files = collectOutputs(job, dest);
    if (cls === "image") files.push(...collectArtifactImages(guard.artifactDirs, dest, startedAt));
    const truncated = isTruncated(parsed);
    const result = { ok: parsed.status === "SUCCESS" || (truncated && !parsed.error), class: cls, model,
      response: parsed.response, files, guardDenials, deniedActions: parsed.deniedActions, truncated };
    if (parsed.error) result.error = parsed.error;
    if (truncated || r.timedOut) {
      const next = !cfg.commands ? nextModel(model) : null;
      if (next) result.suggestedRetry = { model: next };
    }
    if (quotaLow) result.quotaLow = true;
    result.usage = parsed.usage ?? null;
    if (keep) result.jobDir = job.root;
    return out(result);
  } finally {
    if (!keepJob) removeJob(job);
  }
}

export async function main(argv) {
  const [cmd, ...args] = argv;
  switch (cmd) {
    case "status": return status();
    case "run": return run(args);
    case "caps": { const state = loadState(); return out({ capabilities: capabilities(state), always: state.always || [] }); }
    case "learn": {
      const cls = arg("class", args), job = arg("job", args), result = arg("result", args);
      if (!cls || !job || !["ok", "fail"].includes(result)) {
        process.stderr.write(`gemini learn: --class, --job and --result ok|fail are required\n`);
        process.exit(1);
      }
      const state = loadState();
      const capability = learn(state, { job, cls, result, note: arg("note", args) });
      saveState(state);
      return out({ capability });
    }
    case "always": {
      const cls = arg("class", args);
      if (!cls) { process.stderr.write("gemini always: --class is required\n"); process.exit(1); }
      if (cls === "document") return out({ ok: false, error: "document jobs always ask" });
      const state = loadState();
      const set = new Set(state.always || []);
      if (args.includes("--off")) set.delete(cls); else set.add(cls);
      state.always = [...set];
      saveState(state);
      return out({ always: state.always });
    }
    case "install-answer": {
      const answer = args[0];
      if (!["yes", "no"].includes(answer)) { process.stderr.write("gemini install-answer: yes|no\n"); process.exit(1); }
      const state = loadState();
      state.install = { answer, at: new Date().toISOString() };
      saveState(state);
      return out({ install: state.install });
    }
    default: process.stdout.write(USAGE + "\n");
  }
}

const norm = (p) => path.resolve(p).replace(/\\/g, "/").toLowerCase();
const isMain = process.argv[1] && norm(process.argv[1]) === norm(fileURLToPath(import.meta.url));
if (isMain) {
  main(process.argv.slice(2)).catch((e) => { out({ ok: false, error: e.message }); process.exit(1); });
}
