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

// Absolute, home-relative or file: values, plus anything with a ".." segment.
const PATH_LIKE = /^([A-Za-z]:[\\/]|[/\\~]|file:|([\s\S]*[\\/])?\.\.([\\/]|$))/i;
// Keys that hold web addresses; only there may an http(s) value contain "..".
const URL_KEY = /url|link/i;
const WEB_URL = /^https?:\/\//i;
// Keys whose values are prose, not paths (unless the key also names a path, e.g. FileContent). Not `name`:
// ImageName may hold a path. `command`: the command line of run_command, which only the document class may use
// and which the guard cannot contain anyway.
const FREE_TEXT_KEY = /content|text|instruction|summary|description|query|pattern|replacement|diff|code|prompt|message|role|title|command/i;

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
// Returns false when a path key holds something that is not a string, boolean, number or container.
function collect(v, underPathKey, found, underUrlKey = false) {
  if (typeof v === "string") {
    const web = underUrlKey && !underPathKey && WEB_URL.test(v);
    if (underPathKey || (!web && PATH_LIKE.test(v))) found.push(v);
    return true;
  }
  if (typeof v === "boolean" || typeof v === "number") return true; // flags and counts cannot be paths
  if (Array.isArray(v)) return v.every((x) => collect(x, underPathKey, found, underUrlKey));
  if (v && typeof v === "object") {
    return Object.entries(v).every(([k, x]) => {
      const isPath = underPathKey || PATH_KEY.test(k);
      return !isPath && FREE_TEXT_KEY.test(k) ? true : collect(x, isPath, found, underUrlKey || URL_KEY.test(k));
    });
  }
  return !underPathKey;
}

// Any string anywhere in the args that is a file: URL (url/uri/link/... or any other key).
function hasFileUrl(v) {
  if (typeof v === "string") return /^\s*file:/i.test(v);
  if (Array.isArray(v)) return v.some(hasFileUrl);
  if (v && typeof v === "object") return Object.values(v).some(hasFileUrl);
  return false;
}

// required: read/write tools must name a path; other allowed tools may have none.
function confined(args, folders, policy, required = true) {
  const paths = [];
  if (!collect(args || {}, false, paths)) return deny("path argument is not a string");
  if (!paths.length) return required ? deny("no path argument") : allow();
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
export function artifactDir(dir, home = os.homedir()) {
  if (typeof dir !== "string" || !path.isAbsolute(dir)) return null;
  const base = norm(path.join(home, ".gemini"), "/");
  const d = norm(dir, "/");
  return d !== base && inside(d, base) ? path.resolve(dir) : null;
}

// home: the user's home (os.homedir() honours USERPROFILE/HOME); a parameter so tests need no real ~/.gemini.
export function decide(toolCall, policy, artifactDirectoryPath, home = os.homedir()) {
  const { name, args } = toolCall || {};
  const root = path.resolve(policy.root);
  const extra = artifactDir(artifactDirectoryPath, home);
  const p = { ...policy, root };
  if (extra) { p.read = [...(policy.read || []), extra]; p.write = [...(policy.write || []), extra]; }
  if (ALWAYS.includes(name)) return allow();
  if (READ_TOOLS.includes(name)) return confined(args, p.read || [], p);
  if (WRITE_TOOLS.includes(name)) return confined(args, p.write || [], p);
  const allowed = (policy.allowTools || []).includes(name);
  if (name === "invoke_subagent" && !(allowed && (policy.subagentTypes || []).includes(args?.TypeName))) {
    return deny(`subagent not allowed: ${args?.TypeName}`);
  }
  if (!allowed) return deny(`not allowed for this job: ${name}`);
  // An allowed tool may still name a file (generate_image ImagePaths, read_url_content file:// URLs):
  // the same confinement applies, against the readable folders.
  if (hasFileUrl(args)) return deny(`file: URL not allowed for ${name}`);
  return confined(args, p.read || [], p, false);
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
