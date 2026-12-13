// skill-router: thin wrapper around the Antigravity CLI (agy). Zero dependencies.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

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

// Run agy without a shell so the prompt reaches it byte for byte.
export function runAgy(agyPath, args, { cwd, timeoutMs }) {
  const [file, argv] = agyPath.endsWith(".mjs") ? [process.execPath, [agyPath, ...args]] : [agyPath, args];
  const r = spawnSync(file, argv, { cwd, timeout: timeoutMs, shell: false, encoding: "utf8", windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
  const timedOut = r.error?.code === "ETIMEDOUT";
  return { code: r.status ?? (timedOut ? 124 : 1), stdout: r.stdout || "", stderr: r.stderr || (r.error && !timedOut ? String(r.error.message) : ""), timedOut };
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
