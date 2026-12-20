// skill-router: per-job folder for Antigravity (agy) runs. Zero dependencies. Node 18+.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { artifactDir } from "./guard.mjs";

const GUARD = fileURLToPath(new URL("./guard.mjs", import.meta.url));
const LONG_PROMPT = 8000;
const NARRATION = /\b(I will|I'll|Let me|Now I|I'm going to)\b|(yapacağım|başlıyorum|okuyacağım|çalıştıracağım)/i;

const stamp = () => new Date().toISOString().replace(/\.\d+Z$/, "").replace(/[-:]/g, "").replace("T", "-");

// Real path, so the guard compares like with like (macOS /var -> /private/var, Windows 8.3 names, junctions).
export const jobsDir = () => path.join(fs.realpathSync.native(os.tmpdir()), "skill-router-gemini");

// Free name in dir: name.ext, then name-1.ext, name-2.ext ...
export function freeName(dir, name) {
  const ext = path.extname(name), base = name.slice(0, name.length - ext.length);
  let n = 0, candidate = name;
  while (fs.existsSync(path.join(dir, candidate))) candidate = `${base}-${++n}${ext}`;
  return path.join(dir, candidate);
}

// Files that usually hold secrets never go to Google, whatever the class.
const SECRET = /^(\.env.*|.*\.pem|.*\.key|id_rsa.*|id_ed25519.*)$/i;
export const isSecretName = (file) => SECRET.test(path.basename(file));
export function assertNotSecret(file) {
  if (isSecretName(file)) throw new Error(`secret file refused: ${path.basename(file)}`);
}

// Where a file goes inside in/: its path relative to base, or just its name.
function relativeName(file, base) {
  if (!base) return path.basename(file);
  const rel = path.relative(base, file);
  if (!rel || rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel)) throw new Error(`file outside --base: ${file}`);
  return rel;
}

function checkInputs(files, base) {
  for (const f of files) {
    assertNotSecret(f);
    if (!fs.existsSync(f)) throw new Error(`input not found: ${f}`);
    if (!fs.statSync(f).isFile()) throw new Error(`input is not a file: ${f}`);
    relativeName(f, base);
  }
}

// Copy files into in/. With base they keep their folders. known: source path -> name in in/ from earlier rounds;
// a file sent again replaces its own old copy, never the copy of another file with the same name.
export function stageFiles(inDir, files, { base, known = {} } = {}) {
  checkInputs(files, base);
  const same = (a, b) => path.resolve(inDir, a).toLowerCase() === path.resolve(inDir, b).toLowerCase();
  for (const f of base ? files : []) {
    const rel = relativeName(f, base);
    if (Object.entries(known).some(([src, name]) => src !== f && same(name, rel))) throw new Error(`input names clash: ${rel} was sent from another folder before`);
  }
  return files.map((f) => {
    const target = base ? path.join(inDir, relativeName(f, base)) : known[f] ? path.join(inDir, known[f]) : freeName(inDir, path.basename(f));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(f, target);
    fs.chmodSync(target, 0o644); // a read-only source gives a read-only copy, which a later round could not replace
    return target;
  });
}

// guardPath: for tests only (a guard under a non-ASCII path).
export function makeJob(cls, cfg, files, { guardPath = GUARD, base } = {}) {
  const root = path.join(jobsDir(), `${stamp()}-${crypto.randomBytes(3).toString("hex")}`);
  const inDir = path.join(root, "in"), outDir = path.join(root, "out"), agents = path.join(root, ".agents");
  checkInputs(files, base);
  let staged;
  try {
    for (const d of [inDir, outDir, agents]) fs.mkdirSync(d, { recursive: true });
    staged = stageFiles(inDir, files, { base });
    const policy = { root, read: ["in", "out"], write: ["out"], allowTools: cfg.allowTools, subagentTypes: cfg.subagentTypes || [] };
    fs.writeFileSync(path.join(agents, "guard-policy.json"), JSON.stringify(policy, null, 2));
    // agy runs the hook command through a shell and mangles quotes, so the command is a bare file name
    // (cwd is .agents) and the wrapper holds the quoted paths. cmd reads a .cmd file in the OEM code page,
    // so switch to UTF-8 first or non-ASCII paths (e.g. a user name with Ş) break.
    const win = process.platform === "win32";
    const wrapper = win ? "guard.cmd" : "guard.sh";
    fs.writeFileSync(path.join(agents, wrapper), win
      ? `@chcp 65001 >nul\r\n@"${process.execPath}" "${guardPath}" %*\r\n`
      : `exec "${process.execPath}" "${guardPath}" "$@"\n`);
    // ".\\" because NoDefaultCurrentDirectoryInExePath=1 (set on some machines) stops cmd from finding a bare name in cwd.
    const command = win ? `.\\${wrapper}` : `sh ${wrapper}`;
    const hooks = { "skill-router-guard": {
      SessionStart: [{ type: "command", command, timeout: 10 }],
      PreToolUse: [{ matcher: "*", hooks: [{ command, timeout: 10 }] }],
    } };
    fs.writeFileSync(path.join(agents, "hooks.json"), JSON.stringify(hooks, null, 2));
  } catch (e) {
    fs.rmSync(root, { recursive: true, force: true });
    throw e;
  }
  return { root, inDir, outDir, staged };
}

// Folders are named relative to the working folder: the absolute temp path holds the user name.
// resumed: a later round of the same conversation, so only the files added now are named.
// job.intro: says what is in in/ when the files were put there by something else (a review).
export function buildPrompt(cfg, job, userPrompt, { resumed = false } = {}) {
  const names = job.staged.map((p) => path.relative(job.inDir, p).split(path.sep).join("/"));
  const first = names.length ? `Input files are in the in/ folder of the working folder: ${names.join(", ")}.` : "There are no input files (in/ is empty).";
  const later = names.length ? `New or updated input files in in/: ${names.join(", ")}.` : "No new input files.";
  const lines = [
    job.intro || (resumed ? later : first),
    "Write any output files only into the out/ folder of the working folder.",
  ];
  if (!cfg.commands) lines.push("Do not run shell commands.");
  lines.push("End with your final answer, not a plan.");
  let body = userPrompt;
  if (userPrompt.length > LONG_PROMPT) {
    const file = freeName(job.inDir, "task.md");
    fs.writeFileSync(file, userPrompt);
    body = `Read the task in in/${path.basename(file)} and do it.`;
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

// The image subagent writes its picture into agy's artifact folder, not into out/. Copy pictures created
// there during this run (regular files only, never overwriting). Only folders the guard would trust.
const IMAGE = /\.(png|jpe?g|webp)$/i;
export function listArtifactImages(dirs, sinceMs, home = os.homedir()) {
  const found = [];
  for (const d of new Set(dirs.map((x) => artifactDir(x, home)).filter(Boolean))) {
    let entries;
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (!e.isFile() || !IMAGE.test(e.name)) continue;
      const src = path.join(d, e.name);
      if (fs.statSync(src).mtimeMs >= sinceMs) found.push(src);
    }
  }
  return found;
}

export function collectArtifactImages(dirs, dest, sinceMs, home = os.homedir()) {
  return listArtifactImages(dirs, sinceMs, home).map((src) => {
    fs.mkdirSync(dest, { recursive: true });
    const target = freeName(dest, path.basename(src));
    fs.copyFileSync(src, target);
    return target;
  });
}

// One round of a scene job: changed files (paths relative to out/) and new images go into their own folder.
// agy adds a timestamp to image names; `name` is the name Gemini gave, which its code refers to.
export function collectRound(job, changed, images, dest, round) {
  if (!changed.length && !images.length) return { roundDir: null, files: [], images: [] };
  const roundDir = freeName(dest, `round-${round}`);
  const copy = (src, target) => { fs.mkdirSync(path.dirname(target), { recursive: true }); fs.copyFileSync(src, target); return target; };
  return {
    roundDir,
    files: changed.map((rel) => copy(path.join(job.outDir, rel), path.join(roundDir, rel))),
    images: images.map((src) => ({ name: path.basename(src).replace(/_\d{13}(?=\.\w+$)/, ""), file: copy(src, freeName(roundDir, path.basename(src))) })),
  };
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
