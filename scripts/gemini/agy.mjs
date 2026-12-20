// skill-router: thin wrapper around the Antigravity CLI (agy). Zero dependencies.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";

const isFile = (p) => { try { return fs.statSync(p).isFile(); } catch { return false; } };

// Locate agy with fs checks only (no spawn). Order: env override, PATH, default install dir.
export function findAgy(env = process.env) {
  if (env.SKILL_ROUTER_AGY) return isFile(env.SKILL_ROUTER_AGY) ? env.SKILL_ROUTER_AGY : null;
  const win = process.platform === "win32";
  const names = win ? ["agy.exe"] : ["agy"];
  for (const dir of (env.PATH || env.Path || "").split(path.delimiter).filter(Boolean)) {
    for (const n of names) { const p = path.join(dir, n); if (isFile(p)) return p; }
  }
  const home = env.HOME || env.USERPROFILE || os.homedir();
  const fallback = win
    ? env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, "agy", "bin", "agy.exe")
    : home && path.join(home, ".local", "bin", "agy");
  return fallback && isFile(fallback) ? fallback : null;
}

// Kill a process and everything it started. agy runs tools and hooks as child processes.
export function killTree(pid) {
  try {
    if (process.platform === "win32") spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    else process.kill(-pid, "SIGKILL");
  } catch { /* already gone */ }
}

// Start agy without a shell so the prompt reaches it byte for byte. Returns { pid, done, kill }:
// `done` resolves to { code, stdout, stderr, timedOut }; `kill()` ends the whole process tree.
// Unix: own process group (detached) so the tree can be killed as one.
export function startAgy(agyPath, args, { cwd, timeoutMs }) {
  const [file, argv] = agyPath.endsWith(".mjs") ? [process.execPath, [agyPath, ...args]] : [agyPath, args];
  const child = spawn(file, argv, { cwd, shell: false, windowsHide: true, detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "", stderr = "", timedOut = false, spawnError = null;
  child.stdout.setEncoding("utf8").on("data", (d) => { stdout += d; });
  child.stderr.setEncoding("utf8").on("data", (d) => { stderr += d; });
  const kill = () => { if (child.pid && child.exitCode === null && child.signalCode === null) killTree(child.pid); };
  const timer = timeoutMs ? setTimeout(() => { timedOut = true; kill(); }, timeoutMs) : null;
  const done = new Promise((resolve) => {
    child.on("error", (e) => { spawnError = e; });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: spawnError ? 1 : code ?? (timedOut ? 124 : 1), stdout, stderr: stderr || (spawnError ? String(spawnError.message) : ""), timedOut });
    });
  });
  return { pid: child.pid, done, kill };
}

export function runAgy(agyPath, args, opts) {
  return startAgy(agyPath, args, opts).done;
}

const lastJsonObject = (text) => {
  for (const line of text.split(/\r?\n/).reverse()) {
    const t = line.trim();
    if (!t.startsWith("{")) continue;
    try { const o = JSON.parse(t); if (o && typeof o === "object" && !Array.isArray(o)) return o; } catch { /* not JSON */ }
  }
  return null;
};

export function parseResult(r) {
  const stderr = r.stderr || "";
  let agyErr = null;
  const m = stderr.match(/AGY_ERROR:\s*(\{.*\})/);
  if (m) { try { agyErr = JSON.parse(m[1]); } catch { /* ignore */ } }
  const o = lastJsonObject(r.stdout || "");
  if (o) {
    const res = { status: o.status === "SUCCESS" ? "SUCCESS" : "ERROR", response: typeof o.response === "string" ? o.response : "", deniedActions: Array.isArray(o.denied_actions) ? o.denied_actions : [] };
    if (o.usage) res.usage = o.usage;
    const error = o.error || agyErr?.short_error;
    if (error) res.error = error;
    const reason = o.finished_reason || agyErr?.reason;
    if (reason) res.reason = reason;
    if (o.conversation_id) res.conversationId = o.conversation_id;
    return res;
  }
  if (agyErr) return { status: "ERROR", response: "", deniedActions: [], error: agyErr.short_error || stderr.trim() || "no output", ...(agyErr.reason ? { reason: agyErr.reason } : {}) };
  return { status: "ERROR", response: "", deniedActions: [], error: stderr.trim() || "no output" };
}

export function parseUsage(text) {
  const out = { weekly: null, fiveHour: null };
  for (const line of String(text).split(/\r?\n/)) {
    if (!line.startsWith("Gemini Models")) continue;
    const [, label, value] = line.split("\t");
    const n = /^(\d+(?:\.\d+)?)%/.exec((value || "").trim());
    if (!n) continue;
    if (/^Weekly Limit Remaining/.test(label)) out.weekly = Number(n[1]);
    else if (/^Five Hour Limit Remaining/.test(label)) out.fiveHour = Number(n[1]);
  }
  return out;
}
