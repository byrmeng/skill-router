#!/usr/bin/env node
// skill-router: PreToolUse guard for Antigravity (agy) jobs. Runs with
// cwd = <job>/.agents, reads guard-policy.json, and confines the agent to the
// job folder. Fails closed. Zero dependencies. Node 18+.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const READ_TOOLS = ["read_file", "view_file", "list_dir", "find_by_name", "grep_search"];
export const WRITE_TOOLS = ["write_file", "write_to_file", "replace_file_content", "multi_replace_file_content", "edit_file", "sed_file", "notebook_edit"];
export const ALWAYS = ["finish", "wait", "wait_5_seconds"];
const PATH_KEY = /path|file|dir|uri/i;

const deny = (reason) => ({ decision: "deny", reason });
const allow = () => ({ decision: "allow" });

const PATH_LIKE = /^([A-Za-z]:[\\/]|[/\\~]|file:)/i;
const FREE_TEXT_KEY = /content|text|instruction|summary|description|query|pattern|replacement|diff|code/i;

// Throws on values that cannot be judged safely (the caller turns that into deny).
function norm(p, root) {
  let s = String(p);
  if (/^file:/i.test(s)) {
    s = s.replace(/^file:(\/\/)?/i, (m, slashes) => (slashes ? "//" : ""));
    if (s.startsWith("//")) {
      s = s.slice(2);
      const host = s.slice(0, s.indexOf("/") < 0 ? s.length : s.indexOf("/"));
      if (host && host.toLowerCase() !== "localhost") throw new Error(`foreign file host: ${host}`);
      s = s.slice(host.length);
    }
    s = decodeURIComponent(s);
  }
  if (s.startsWith("~")) throw new Error("home-relative path");
  s = path.resolve(root, s.replace(/^\/(?=[A-Za-z]:)/, ""));
  return process.platform === "win32" ? s.toLowerCase() : s;
}

function inside(p, base) { return p === base || p.startsWith(base + path.sep); }

// Collect every value that must be confined: strings under path-like keys (arrays and
// objects searched recursively) plus path-looking strings under other keys.
// Returns null when a path key holds something that is not a string or container.
function collect(v, underPathKey, found) {
  if (typeof v === "string") { if (underPathKey || PATH_LIKE.test(v)) found.push(v); return true; }
  if (Array.isArray(v)) return v.every((x) => collect(x, underPathKey, found));
  if (v && typeof v === "object") {
    return Object.entries(v).every(([k, x]) => {
      const isPath = underPathKey || PATH_KEY.test(k);
      return !isPath && FREE_TEXT_KEY.test(k) ? true : collect(x, isPath, found);
    });
  }
  return !underPathKey;
}

function confined(args, folders, policy) {
  const paths = [];
  if (!collect(args || {}, false, paths)) return deny("path argument is not a string");
  if (!paths.length) return deny("no path argument");
  try {
    const bases = folders.map((f) => norm(f, policy.root));
    const bad = paths.find((p) => !bases.some((b) => inside(norm(p, policy.root), b)));
    return bad === undefined ? allow() : deny(`path outside allowed folders: ${bad}`);
  } catch (e) {
    return deny(`unsafe path: ${e.message}`);
  }
}

// agy keeps plan artifacts in a per-conversation folder under ~/.gemini and reports it in the hook payload.
// Trust it only when it is an absolute path strictly inside ~/.gemini.
export function artifactDir(dir) {
  if (typeof dir !== "string" || !path.isAbsolute(dir)) return null;
  const base = norm(path.join(os.homedir(), ".gemini"), "/");
  const d = norm(dir, "/");
  return d !== base && inside(d, base) ? path.resolve(dir) : null;
}

export function decide(toolCall, policy, artifactDirectoryPath) {
  const { name, args } = toolCall || {};
  const root = path.resolve(policy.root);
  const extra = artifactDir(artifactDirectoryPath);
  const p = { ...policy, root };
  if (extra) { p.read = [...(policy.read || []), extra]; p.write = [...(policy.write || []), extra]; }
  if (ALWAYS.includes(name)) return allow();
  if (READ_TOOLS.includes(name)) return confined(args, p.read || [], p);
  if (WRITE_TOOLS.includes(name)) return confined(args, p.write || [], p);
  const allowed = (policy.allowTools || []).includes(name);
  if (name === "invoke_subagent") {
    return allowed && (policy.subagentTypes || []).includes(args?.TypeName) ? allow() : deny(`subagent not allowed: ${args?.TypeName}`);
  }
  return allowed ? allow() : deny(`not allowed for this job: ${name}`);
}

function main() {
  let result;
  let log = null;
  try {
    const policy = JSON.parse(fs.readFileSync(path.join(process.cwd(), "guard-policy.json"), "utf8"));
    const payload = JSON.parse(fs.readFileSync(0, "utf8"));
    const { toolCall } = payload;
    const file = path.join(policy.root, "guard.log");
    if (payload.hookEventName === "SessionStart") {
      // Proof for the helper that agy really runs this hook.
      result = {};
      log = { file, entry: { event: "session-start", artifactDirectoryPath: payload.artifactDirectoryPath } };
    } else if (!toolCall) {
      result = deny("guard error: no toolCall");
    } else {
      result = decide(toolCall, policy, payload.artifactDirectoryPath);
      log = { file, entry: { name: toolCall.name, args: toolCall.args, ...result } };
    }
  } catch (e) {
    result = deny(`guard error: ${e.message}`);
  }
  process.stdout.write(JSON.stringify(result) + "\n");
  if (log) try { fs.appendFileSync(log.file, JSON.stringify(log.entry) + "\n"); } catch { /* logging must not change the decision */ }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]).toLowerCase() === path.resolve(fileURLToPath(import.meta.url)).toLowerCase();
if (isMain) main();
