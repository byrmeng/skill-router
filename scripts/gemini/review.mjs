// skill-router: gather code for a review by Gemini. Reads the project, never writes to it.
// Zero dependencies (needs git for the diff scopes). Node 18+.
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { isSecretName, makeJob, removeJob } from "./job.mjs";
import { findSecrets } from "./secrets.mjs";
import { saveReview } from "./session.mjs";

const MAX_TOTAL = 1024 * 1024;
const MAX_FILE = 300 * 1024;
const FOLDERS = new Set(["node_modules", "dist", "build", ".venv", "venv", "__pycache__", ".git"]);
const LOCK = /^(package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|go\.sum|.*\.lock|.*\.lockb)$/i;
const GENERATED = /\.(min\.js|min\.css|map)$/i;

export class ReviewError extends Error {
  constructor(code, extra = {}) { super(code); this.code = code; Object.assign(this, extra); }
}

function git(cwd, args, { buffer = false } = {}) {
  const out = execFileSync("git", ["--literal-pathspecs", "-c", "core.quotepath=false", "-c", "core.fsmonitor=false", ...args],
    { cwd, maxBuffer: 256 * 1024 * 1024, input: "", stdio: ["pipe", "pipe", "pipe"], windowsHide: true, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } });
  return buffer ? out : out.toString("utf8");
}
const zlist = (s) => s.split("\0").filter(Boolean);

function gitRoot(dir) {
  try { return fs.realpathSync.native(git(dir, ["rev-parse", "--show-toplevel"]).trim()); } catch (e) {
    const stderr = String(e.stderr || "");
    if (e.code === "ENOENT" || /not a git repository/i.test(stderr)) return null;
    throw new ReviewError(`git failed: ${stderr.trim().split("\n")[0] || e.message}`);
  }
}

// First excluded folder on the way to the file, e.g. sub/node_modules.
function excludedFolder(file) {
  const parts = file.split("/");
  const i = parts.slice(0, -1).findIndex((p) => FOLDERS.has(p));
  return i < 0 ? null : parts.slice(0, i + 1).join("/");
}

const nameProblem = (file) => {
  const name = path.posix.basename(file);
  return isSecretName(name) ? "secret file name" : LOCK.test(name) ? "lock file" : GENERATED.test(name) ? "generated" : null;
};
const contentProblem = (content) => {
  if (content.length > MAX_FILE) return "over 300 KB";
  if (content.subarray(0, 8000).includes(0)) return "binary";
  return /[^\n]{5001}/.test(content.toString("latin1")) ? "generated" : null;
};

// { content } or { reason } for a file in the working copy.
function readWorking(root, file) {
  const p = path.join(root, file);
  let st;
  try { st = fs.lstatSync(p); } catch { return { reason: "deleted" }; }
  if (st.isSymbolicLink()) return { reason: "link" };
  if (st.isDirectory()) return { reason: "submodule" };
  if (!st.isFile()) return { reason: "not a regular file" };
  if (st.size > MAX_FILE) return { reason: "over 300 KB" };
  return { content: fs.readFileSync(p) };
}

function readStaged(root, file) {
  const [entry] = zlist(git(root, ["ls-files", "-s", "-z", "--", file]));
  if (!entry) return { reason: "deleted" };
  if (entry.startsWith("120000")) return { reason: "link" };
  if (entry.startsWith("160000")) return { reason: "submodule" };
  return { content: git(root, ["cat-file", "blob", entry.split(" ")[1]], { buffer: true }) };
}

function walk(root) {
  const files = [];
  const visit = (rel) => {
    for (const e of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
      const file = rel + e.name;
      if (!e.isDirectory()) files.push(file);
      else if (FOLDERS.has(e.name)) files.push(`${file}/-`); // never opened; only names the folder in `skipped`
      else visit(`${file}/`);
    }
  };
  visit("");
  return files;
}

// Collect what a review would send. Scope: uncommitted changes, or staged, or named files, or the whole folder.
// Secrets are reported by file, line and kind; a file with one is left out of `files` and of the diff.
export function gather(dir, { staged = false, files = [], all = false, context = [], allow = [] } = {}) {
  if ([staged, files.length > 0, all].filter(Boolean).length > 1) throw new ReviewError("choose one of --staged, --files, --all");
  const start = fs.realpathSync.native(path.resolve(dir));
  const top = gitRoot(start);
  const root = top || start;
  const changes = !files.length && !all;
  if (changes && !top) throw new ReviewError("not a git project");

  // A name may be relative to the start folder or to the project root (as printed by an earlier run).
  const candidates = (f) => [path.resolve(start, f), path.resolve(root, f)];
  const relative = (p) => path.relative(root, p).split(path.sep).join("/");
  const locate = (f) => {
    const found = candidates(f).find((p) => fs.existsSync(p));
    if (!found) throw new ReviewError(`input not found: ${f}`);
    if (!fs.statSync(found).isFile()) throw new ReviewError(`input is not a file: ${f}`);
    const rel = relative(path.join(fs.realpathSync.native(path.dirname(found)), path.basename(found)));
    if (rel.startsWith("../") || path.isAbsolute(rel)) throw new ReviewError(`file outside project: ${f}`);
    return rel;
  };
  const allowed = new Set(allow.flatMap((f) => candidates(f).map(relative)));

  let wanted, base = null;
  if (files.length) wanted = files.map(locate);
  else if (all) wanted = top ? zlist(git(root, ["ls-files", "-co", "--exclude-standard", "-z"])) : walk(root);
  else {
    try { base = git(root, ["rev-parse", "--verify", "-q", "HEAD^{commit}"]).trim(); } catch { base = git(root, ["hash-object", "-t", "tree", "--stdin"]).trim(); }
    wanted = zlist(git(root, ["diff", ...(staged ? ["--cached"] : []), "--no-ext-diff", "--no-renames", "--name-only", "-z", base]));
    if (!staged) wanted.push(...zlist(git(root, ["ls-files", "-o", "--exclude-standard", "-z"])));
  }
  const diffOf = (file) => git(root, ["diff", ...(staged ? ["--cached"] : []), "--no-ext-diff", "--no-textconv", "--no-color", "--no-renames", base, "--", file]);

  const skipped = new Map(), secrets = [], diffs = [];
  const skip = (file, reason) => { if (!skipped.has(file)) skipped.set(file, reason); };
  const take = (file, { read, diff = null, named = false }) => {
    const folder = !named && excludedFolder(file);
    if (folder) return skip(folder, "folder"), null;
    const byName = nameProblem(file);
    if (byName) return skip(file.replace(/\/$/, ""), byName), null;
    const { content, reason } = read(root, file);
    const problem = reason || contentProblem(content);
    if (problem) skip(file.replace(/\/$/, ""), problem);
    if (problem && !(problem === "deleted" && diff)) return null;
    const patch = diff ? diff(file) : "";
    if (!content && Buffer.byteLength(patch) > MAX_FILE) return null;
    if (!allowed.has(file)) {
      const hits = content ? findSecrets(content.toString("utf8")) : [];
      const kinds = new Set(hits.map((h) => h.kind));
      for (const { kind } of findSecrets(patch)) if (!kinds.has(kind)) { kinds.add(kind); hits.push({ line: null, kind }); }
      if (hits.length) { secrets.push(...hits.map(({ line, kind }) => ({ file, line, kind }))); return null; }
    }
    if (patch) diffs.push(patch);
    return content ? { file, content } : null;
  };

  const read = staged ? readStaged : readWorking;
  const taken = [...new Set(wanted)].map((f) => take(f, { read, diff: changes ? diffOf : null, named: files.length > 0 })).filter(Boolean);
  const main = new Set(taken.map((t) => t.file));
  const extra = [...new Set(context.map(locate))].filter((f) => !main.has(f)).map((f) => take(f, { read: readWorking, named: true })).filter(Boolean);
  const diff = diffs.join("");
  const left = { skipped: [...skipped].map(([file, reason]) => ({ file, reason })), secrets };
  if (!taken.length && !diff) throw new ReviewError("nothing to review", left);
  const sizes = [...taken, ...extra].map((t) => ({ file: t.file, bytes: t.content.length }));
  const bytes = Buffer.byteLength(diff) + sizes.reduce((n, s) => n + s.bytes, 0);
  if (bytes > MAX_TOTAL) throw new ReviewError("too-large", { bytes, biggest: sizes.sort((a, b) => b.bytes - a.bytes).slice(0, 5), ...left });
  return { root, diff, files: taken, context: extra, ...left, bytes };
}

// Put the gathered files into a guarded job folder, so exactly what the user approves is sent later. Returns the record.
export function prepareReview(cfg, gathered, { security = false } = {}) {
  const job = makeJob("review", cfg, []);
  try {
    for (const [folder, entries] of [["files", gathered.files], ["context", gathered.context]]) {
      for (const { file, content } of entries) {
        const target = path.join(job.inDir, folder, file);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, content);
      }
    }
    if (gathered.diff) fs.writeFileSync(path.join(job.inDir, "changes.diff"), gathered.diff);
    const names = (list) => list.map((e) => e.file);
    const review = { id: path.basename(job.root), security, files: names(gathered.files), context: names(gathered.context), createdAt: new Date().toISOString() };
    saveReview(job.root, review);
    return review;
  } catch (e) { removeJob(job); throw e; }
}
