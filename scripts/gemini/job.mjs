// skill-router: per-job folder for Antigravity (agy) runs. Zero dependencies. Node 18+.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const GUARD = fileURLToPath(new URL("./guard.mjs", import.meta.url));
const LONG_PROMPT = 8000;
const NARRATION = /\b(I will|I'll|Let me|Now I|I'm going to)\b|(yapacağım|başlıyorum|okuyacağım|çalıştıracağım)/i;

const stamp = () => new Date().toISOString().replace(/\.\d+Z$/, "").replace(/[-:]/g, "").replace("T", "-");

// Free name in dir: name.ext, then name-1.ext, name-2.ext ...
function freeName(dir, name) {
  const ext = path.extname(name), base = name.slice(0, name.length - ext.length);
  let n = 0, candidate = name;
  while (fs.existsSync(path.join(dir, candidate))) candidate = `${base}-${++n}${ext}`;
  return path.join(dir, candidate);
}

export function makeJob(cls, cfg, files) {
  const root = path.join(os.tmpdir(), "skill-router-gemini", `${stamp()}-${crypto.randomBytes(3).toString("hex")}`);
  const inDir = path.join(root, "in"), outDir = path.join(root, "out"), agents = path.join(root, ".agents");
  for (const f of files) {
    if (!fs.existsSync(f)) throw new Error(`input not found: ${f}`);
    if (!fs.statSync(f).isFile()) throw new Error(`input is not a file: ${f}`);
  }
  let staged;
  try {
    for (const d of [inDir, outDir, agents]) fs.mkdirSync(d, { recursive: true });
    staged = files.map((f) => {
      const target = freeName(inDir, path.basename(f));
      fs.copyFileSync(f, target);
      return target;
    });
    const policy = { root, read: ["in", "out"], write: ["out"], allowTools: cfg.allowTools, subagentTypes: cfg.subagentTypes || [] };
    fs.writeFileSync(path.join(agents, "guard-policy.json"), JSON.stringify(policy, null, 2));
    // Bare `cmd /c` strips the first and last quote when a command starts with a quote and has more than two,
    // so on Windows the whole command gets one extra pair of quotes. sh -c takes the plain form.
    const plain = `"${process.execPath}" "${GUARD}"`;
    const command = process.platform === "win32" ? `"${plain}"` : plain;
    const hooks = { "skill-router-guard": { PreToolUse: [{ matcher: "*", hooks: [{ command, timeout: 10 }] }] } };
    fs.writeFileSync(path.join(agents, "hooks.json"), JSON.stringify(hooks, null, 2));
  } catch (e) {
    fs.rmSync(root, { recursive: true, force: true });
    throw e;
  }
  return { root, inDir, outDir, staged };
}

export function buildPrompt(cfg, job, userPrompt) {
  const names = job.staged.map((p) => path.basename(p));
  const lines = [
    names.length ? `Input files are in ${job.inDir}: ${names.join(", ")}.` : `There are no input files (${job.inDir} is empty).`,
    `Write any output files only into ${job.outDir}.`,
  ];
  if (!cfg.commands) lines.push("Do not run shell commands.");
  lines.push("End with your final answer, not a plan.");
  let body = userPrompt;
  if (userPrompt.length > LONG_PROMPT) {
    fs.writeFileSync(path.join(job.inDir, "task.md"), userPrompt);
    body = `Read the task in ${job.inDir}/task.md and do it.`;
  }
  return `${lines.join("\n")}\n\n${body}`;
}

export function collectOutputs(job, dest) {
  const copied = [];
  const walk = (dir, rel) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      // Dirent reports symlinks/junctions as neither file nor directory: skip them and anything else irregular.
      if (e.isDirectory()) { walk(path.join(dir, e.name), path.join(rel, e.name)); continue; }
      if (!e.isFile()) continue;
      const targetDir = path.join(dest, rel);
      fs.mkdirSync(targetDir, { recursive: true });
      const target = freeName(targetDir, e.name);
      fs.copyFileSync(path.join(dir, e.name), target);
      copied.push(target);
    }
  };
  walk(job.outDir, "");
  return copied;
}

export function isTruncated(parsed) {
  if (parsed.status !== "SUCCESS" && parsed.reason === "print_timeout") return true;
  if ((parsed.deniedActions || []).length > 0) return true;
  const response = parsed.response || "";
  if (response.trim() === "") return true;
  const lines = response.split(/\r?\n/).filter((l) => l.trim() !== "");
  return lines.length < 3 && NARRATION.test(lines[lines.length - 1]);
}

export function removeJob(job) {
  fs.rmSync(job.root, { recursive: true, force: true });
}
