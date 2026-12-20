#!/usr/bin/env node
// skill-router: hand a job to Google's Gemini through the Antigravity CLI (agy).
// Prints JSON. Zero dependencies. Node 18+.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { findAgy, runAgy, startAgy, parseResult, parseUsage } from "./gemini/agy.mjs";
import { loadState, saveState, classConfig, capabilities, learn, nextModel } from "./gemini/store.mjs";
import { assertNotSecret, makeJob, stageFiles, buildPrompt, collectOutputs, collectArtifactImages, collectRound, listArtifactImages, isTruncated, removeJob } from "./gemini/job.mjs";
import { gather, parseFindings, prepareReview, reviewIntro, reviewPrompt, ReviewError } from "./gemini/review.mjs";
import { findSecrets } from "./gemini/secrets.mjs";
import { changedOutputs, endSession, fingerprint, hashOutputs, listReviews, listSessions, loadReview, loadSession, saveSession } from "./gemini/session.mjs";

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
                               hand a job to Gemini; classes: research read quick deep code image scene document
      --session                class scene only: keep the job so later rounds can continue it
  run --continue <session> --prompt <text|@file> [--files a,b] [--base dir] [--timeout s] [--dest dir]
                               next round of a scene job, in the same Gemini conversation
  review prepare [dir] [--staged | --files a,b | --all] [--context a,b] [--security] [--allow a,b]
                               gather and scan what a review would send (default: everything uncommitted); sends nothing
  review send <id> [--prompt <text|@file>] [--timeout s]
                               send that prepared copy and return the findings
  sessions                     open scene sessions and prepared reviews
  end <id>                     delete the job folder of a session or a prepared review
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

const guardLogText = (job) => { try { return fs.readFileSync(path.join(job.root, "guard.log"), "utf8"); } catch { return ""; } };

// skip: length of the log before this round, so earlier rounds are not reported again.
function readGuardLog(job, skip = 0) {
  const text = guardLogText(job).slice(skip);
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
  return { denials, started, artifactDirs, active: text.trim() !== "" };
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

// The prompt text, or the content of @file.
function readPrompt(value) {
  if (!value.startsWith("@")) return value;
  const file = value.slice(1);
  assertNotSecret(file);
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) throw new Error(`prompt file not found: ${file}`);
  return fs.readFileSync(file, "utf8");
}

// prepared: { job, cls, model, prompt } - a job folder that is already filled (a review); it is kept, whatever happens.
async function runJob(args, prepared = null) {
  const resuming = !prepared && args.includes("--continue");
  const promptArg = prepared ? prepared.prompt : arg("prompt", args);
  if (!prepared && (!resuming && !arg("class", args) || promptArg === undefined)) {
    process.stderr.write(`gemini run: --class (or --continue) and --prompt are required\n${USAGE}\n`);
    process.exit(1);
  }
  const state = loadState();
  const agyPath = findAgy();
  if (!agyPath) return { ok: false, error: "agy-missing", install: state.install };

  const previous = resuming ? loadSession(arg("continue", args)) : null;
  if (resuming && !previous) return { ok: false, error: "session not found" };
  const cls = prepared ? prepared.cls : previous ? previous.session.class : arg("class", args);
  if (cls === "review" && !prepared) return { ok: false, error: "use review prepare" };
  const scene = cls === "scene";
  if (args.includes("--session") && !scene) return { ok: false, error: "--session is only for class scene" };
  let cfg;
  try { cfg = classConfig(cls, state); } catch (e) { return { ok: false, error: e.message }; }
  let userPrompt = promptArg;
  if (!prepared) {
    try { userPrompt = readPrompt(promptArg); } catch (e) { return { ok: false, error: e.message }; }
  }

  // Later rounds cannot prove the guard up front (agy reports no session start), so nothing it depends on may have changed.
  const stale = () => Boolean(previous) && fingerprint(previous.job.root, agyPath) !== previous.session.fingerprint;
  if (stale()) return { ok: false, error: "session-stale" };

  let loggedIn = true;
  if (state.agy?.loggedIn === false || !quotaFresh(state)) ({ loggedIn } = await checkUsage(agyPath, state));
  if (!loggedIn) return { ok: false, error: "not-logged-in" };
  const { weekly, fiveHour } = state.quota;
  if (weekly === 0 || fiveHour === 0) return { ok: false, error: "quota", quota: state.quota };
  const quotaLow = (weekly ?? 100) < 10 || (fiveHour ?? 100) < 10;

  // Again: the quota check starts agy, and agy may update itself then.
  if (stale()) return { ok: false, error: "session-stale" };

  const dest = path.resolve(arg("dest", args) || previous?.session.dest || process.cwd());
  if (scene) {
    try { fs.mkdirSync(dest, { recursive: true }); } catch (e) { return { ok: false, error: `dest not usable: ${e.message}` }; }
  }

  const model = prepared ? prepared.model : previous ? previous.session.model : arg("model", args) || cfg.model;
  const t = Number(arg("timeout", args)) > 0 ? Number(arg("timeout", args)) : cfg.timeout || DEFAULT_TIMEOUT_S;
  const base = arg("base", args) && path.resolve(arg("base", args));
  const inputs = list(arg("files", args)).map((f) => path.resolve(f));
  let job;
  try {
    job = prepared ? prepared.job : previous ? { ...previous.job, staged: stageFiles(previous.job.inDir, inputs, { base, known: previous.session.staged }) } : makeJob(cls, cfg, inputs, { base });
  }
  catch (e) { if (INPUT_ERROR.test(e.message)) return { ok: false, error: e.message }; throw e; }

  const keep = args.includes("--keep");
  let keepJob = keep || Boolean(previous) || Boolean(prepared);
  try {
    const prompt = buildPrompt(cfg, job, userPrompt, { resumed: Boolean(previous) });
    const proof = previous ? previous.session.fingerprint : fingerprint(job.root, agyPath);
    const logged = guardLogText(job).length;
    const before = scene ? hashOutputs(job.outDir) : null;
    const stamped = (f) => `${f}:${fs.statSync(f).mtimeMs}`;
    const imagesBefore = new Set(previous ? listArtifactImages(previous.session.artifactDirs, 0).map(stamped) : []);
    const startedAt = Date.now() - 1000;
    // A round that gets killed records nothing: remember its start now, so the next one collects its images.
    // imagesSince: start of the oldest round whose images were not collected; imagesKnown: those that were there before it. Both null when all are.
    const pending = previous?.session.imagesSince;
    const imagesSince = pending || startedAt;
    const imagesKnown = pending ? previous.session.imagesKnown || [] : [...imagesBefore];
    if (previous) saveSession(job.root, { ...previous.session, imagesSince, imagesKnown });
    const agy = startAgy(agyPath, ["-p", prompt, "--output-format", "json", "--print-timeout", `${t}s`, "--model", model,
      ...(cfg.mode === "plan" ? ["--mode", "plan"] : []), ...(previous ? ["--conversation", previous.session.conversationId] : [])], { cwd: job.root, timeoutMs: (t + 30) * 1000 });
    const waitMs = Number(process.env.SKILL_ROUTER_GUARD_WAIT_MS) > 0 ? Number(process.env.SKILL_ROUTER_GUARD_WAIT_MS) : 20000;
    // No session-start line in time: agy is not running the guard, so stop it before Gemini can act unguarded.
    if (!previous && !(await guardStarted(job, agy.done, waitMs))) agy.kill();
    const r = await agy.done;
    const parsed = parseResult(r);
    const guard = readGuardLog(job, logged);
    const artifactDirs = [...new Set([...(previous?.session.artifactDirs || []), ...guard.artifactDirs])];
    const newImages = scene ? listArtifactImages(artifactDirs, startedAt).filter((f) => !imagesBefore.has(stamped(f))) : [];
    const producedNow = scene && (newImages.length > 0 || changedOutputs(job.outDir, before).changed.length > 0);
    const changes = scene ? changedOutputs(job.outDir, previous?.session.outHashes || {}) : null;
    // A later round that produced something without a single guard line ran unguarded.
    const guarded = previous ? guard.active || !producedNow : guard.started;
    if (!guarded) {
      // agy never ran the guard hook: nothing was contained, so collect nothing and keep the folder for inspection.
      keepJob = true;
      if (previous) fs.rmSync(path.join(job.root, "session.json"), { force: true }); // never continue it
      return { ok: false, error: "guard-not-running", jobDir: job.root };
    }
    const guardDenials = guard.denials;
    const round = previous ? previous.session.round + 1 : 1;
    let session = null, collected = null;
    if (scene) {
      // agy names the artifact folder after the conversation: the fallback when a timed-out round returns no id.
      const conversationId = previous?.session.conversationId || parsed.conversationId || (artifactDirs[0] && path.basename(artifactDirs[0]));
      const now = new Date().toISOString();
      const staged = { ...previous?.session.staged };
      job.staged.forEach((p, i) => { staged[inputs[i]] = path.relative(job.inDir, p).split(path.sep).join("/"); });
      if (previous || (args.includes("--session") && conversationId)) {
        session = { id: path.basename(job.root), conversationId, class: cls, model, round: round - 1, dest, artifactDirs, staged, imagesSince, imagesKnown,
          outHashes: previous?.session.outHashes || {}, fingerprint: proof, createdAt: previous?.session.createdAt || now, updatedAt: now };
        saveSession(job.root, session); // before collecting, so a failure there loses nothing
        keepJob = true;
      }
      try {
        collected = collectRound(job, changes.changed, pending ? listArtifactImages(artifactDirs, pending).filter((f) => !imagesKnown.includes(stamped(f))) : newImages, dest, round);
      } catch (e) {
        keepJob = true;
        return { ok: false, error: `collect-failed: ${e.message}`, response: parsed.response, guardDenials, jobDir: job.root, ...(session ? { session: session.id } : {}) };
      }
      if (session) saveSession(job.root, { ...session, round, outHashes: changes.hashes, imagesSince: null, imagesKnown: null });
    }
    const files = scene ? collected.files : prepared ? [] : collectOutputs(job, dest);
    if (cls === "image") files.push(...collectArtifactImages(guard.artifactDirs, dest, startedAt));
    const truncated = isTruncated(parsed);
    const result = { ok: parsed.status === "SUCCESS" || (truncated && !parsed.error), class: cls, model,
      response: parsed.response, files, guardDenials, deniedActions: parsed.deniedActions, truncated };
    if (parsed.error) result.error = parsed.error;
    if (scene) Object.assign(result, { round, roundDir: collected.roundDir, images: collected.images }, session ? { session: session.id } : {});
    if (args.includes("--session") && !session) result.sessionError = "agy returned no conversation id";
    if (truncated || r.timedOut) {
      const next = !cfg.commands && !scene && !prepared ? nextModel(model) : null;
      if (next) result.suggestedRetry = { model: next };
    }
    if (quotaLow) result.quotaLow = true;
    result.usage = parsed.usage ?? null;
    if (keep) result.jobDir = job.root;
    return result;
  } finally {
    if (!keepJob) removeJob(job);
  }
}

const run = async (args) => out(await runJob(args));

// Review commands take no unknown option and no stray word: a typo must not change what is sent. Returns { error } or { word }.
function checkArgs(args, flags, withValue) {
  let word;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (withValue.includes(a)) { if (args[i + 1] === undefined || args[i + 1].startsWith("--")) return { error: `${a} needs a value` }; i++; }
    else if (flags.includes(a)) continue;
    else if (a.startsWith("--")) return { error: `unknown option: ${a}` };
    else if (word !== undefined || withValue.includes(args[i - 2])) return { error: `unexpected: ${a} (separate files with commas)` };
    else word = a;
  }
  return { word };
}

function reviewPrepare(args) {
  const { error, word } = checkArgs(args, ["--staged", "--all", "--security"], ["--files", "--context", "--allow"]);
  if (error) return out({ ok: false, error });
  const dir = word ?? process.cwd();
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return out({ ok: false, error: `folder not found: ${dir}` });
  const options = { staged: args.includes("--staged"), all: args.includes("--all"), security: args.includes("--security") };
  for (const name of ["files", "context", "allow"]) options[name] = list(arg(name, args));
  const cfg = classConfig("review", loadState());
  try {
    const gathered = gather(dir, options);
    const { id, security, files, context } = prepareReview(cfg, gathered, options);
    return out({ ok: true, id, security, model: security ? cfg.securityModel : cfg.model, files, deleted: gathered.deleted, context,
      skipped: gathered.skipped, secrets: gathered.secrets, allowed: gathered.allowed, stagedDiffers: gathered.stagedDiffers, bytes: gathered.bytes });
  } catch (e) {
    if (!(e instanceof ReviewError)) throw e;
    const { code, ...extra } = e;
    return out({ ok: false, error: code, ...extra });
  }
}

async function reviewSend(args) {
  const { error: wrong, word } = checkArgs(args, [], ["--prompt", "--timeout"]);
  if (wrong) return out({ ok: false, error: wrong });
  const found = loadReview(word);
  if (!found) return out({ ok: false, error: "review not found" });
  const { review, job } = found;
  let text = "";
  if (args.includes("--prompt")) {
    try { text = readPrompt(arg("prompt", args) ?? ""); } catch (e) { return out({ ok: false, error: e.message }); }
  }
  const [secret] = findSecrets(text);
  if (secret) return out({ ok: false, error: `secret in the prompt: line ${secret.line} (${secret.kind})` });
  // Leftovers of an earlier try: an old guard log would count as proof that the guard runs now.
  fs.rmSync(path.join(job.root, "guard.log"), { force: true });
  fs.rmSync(job.outDir, { recursive: true, force: true });
  fs.mkdirSync(job.outDir);
  job.intro = reviewIntro(review, fs.existsSync(path.join(job.inDir, "changes.diff")));
  const cfg = classConfig("review", loadState());
  const model = review.security ? cfg.securityModel : cfg.model;
  const r = await runJob(args, { job, cls: "review", model, prompt: reviewPrompt(review, text) });
  if (r.error === "guard-not-running") {
    fs.rmSync(path.join(job.root, "review.json"), { force: true }); // never send it again
    return out({ ...r, id: review.id });
  }
  if (r.response === undefined) return out({ ...r, id: review.id }); // nothing was sent
  const answer = parseFindings(r.response, review, job.inDir);
  const truncated = r.truncated && !answer.parsed;
  const { ok, error, guardDenials, deniedActions, quotaLow, usage } = r;
  if (ok && answer.parsed) removeJob(job); // otherwise it can be sent again
  return out({ ok: ok && !truncated, id: review.id, model, ...(error ? { error } : {}), ...answer, ...(answer.parsed ? {} : { response: r.response }),
    files: review.files, guardDenials, deniedActions, truncated, ...(quotaLow ? { quotaLow } : {}), usage });
}

export async function main(argv) {
  const [cmd, ...args] = argv;
  switch (cmd) {
    case "status": return status();
    case "run": return run(args);
    case "review": {
      if (args[0] === "prepare") return reviewPrepare(args.slice(1));
      if (args[0] === "send") return reviewSend(args.slice(1));
      process.stderr.write(`gemini review: prepare or send\n${USAGE}\n`);
      process.exit(1);
    }
    case "caps": { const state = loadState(); return out({ capabilities: capabilities(state), always: state.always || [] }); }
    case "sessions": return out({ sessions: listSessions(), reviews: listReviews() });
    case "end": return out(endSession(args[0]) ? { ok: true } : { ok: false, error: "session not found" });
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
      if (["document", "scene", "review"].includes(cls)) return out({ ok: false, error: `${cls} jobs always ask` });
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
