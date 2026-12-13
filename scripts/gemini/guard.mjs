#!/usr/bin/env node
// skill-router: PreToolUse guard for Antigravity (agy) jobs. Runs with
// cwd = <job>/.agents, reads guard-policy.json, and confines the agent to the
// job folder. Fails closed. Zero dependencies. Node 18+.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const READ_TOOLS = ["read_file", "view_file", "list_dir", "find_by_name", "grep_search"];
export const WRITE_TOOLS = ["write_file", "write_to_file", "replace_file_content", "multi_replace_file_content", "edit_file", "sed_file", "notebook_edit"];
export const ALWAYS = ["finish", "wait", "wait_5_seconds"];
const PATH_KEY = /path|file|dir|uri/i;

const deny = (reason) => ({ decision: "deny", reason });
const allow = () => ({ decision: "allow" });

function norm(p, root) {
  let s = String(p).replace(/^file:\/\//i, "").replace(/^\/(?=[A-Za-z]:)/, "");
  s = path.resolve(root, s);
  return process.platform === "win32" ? s.toLowerCase() : s;
}

function inside(p, base) { return p === base || p.startsWith(base + path.sep); }

function pathArgs(args) {
  return Object.entries(args || {}).filter(([k, v]) => PATH_KEY.test(k) && typeof v === "string").map(([, v]) => v);
}

function confined(args, folders, policy) {
  const paths = pathArgs(args);
  if (!paths.length) return deny("no path argument");
  const bases = folders.map((f) => norm(f, policy.root));
  const bad = paths.find((p) => !bases.some((b) => inside(norm(p, policy.root), b)));
  return bad === undefined ? allow() : deny(`path outside allowed folders: ${bad}`);
}

export function decide(toolCall, policy) {
  const { name, args } = toolCall || {};
  const root = path.resolve(policy.root);
  const p = { ...policy, root };
  if (ALWAYS.includes(name)) return allow();
  if (READ_TOOLS.includes(name)) return confined(args, policy.read || [], p);
  if (WRITE_TOOLS.includes(name)) return confined(args, policy.write || [], p);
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
    const { toolCall } = JSON.parse(fs.readFileSync(0, "utf8"));
    result = decide(toolCall, policy);
    log = { file: path.join(policy.root, "guard.log"), entry: { name: toolCall?.name, args: toolCall?.args, ...result } };
  } catch (e) {
    result = deny(`guard error: ${e.message}`);
  }
  process.stdout.write(JSON.stringify(result) + "\n");
  if (log) try { fs.appendFileSync(log.file, JSON.stringify(log.entry) + "\n"); } catch { /* logging must not change the decision */ }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]).toLowerCase() === path.resolve(fileURLToPath(import.meta.url)).toLowerCase();
if (isMain) main();
