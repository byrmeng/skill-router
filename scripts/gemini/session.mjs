// skill-router: a session is a kept job folder with a session.json in its root (where Gemini cannot write),
// so later rounds can resume the same agy conversation. Zero dependencies. Node 18+.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { jobsDir } from "./job.mjs";

const RECORD = "session.json";
const REVIEW = "review.json"; // a prepared review that was not sent yet
const ID = /^\d{8}-\d{6}-[0-9a-f]{6}$/;
const sha = (data) => crypto.createHash("sha256").update(data).digest("hex");

export function saveSession(root, session) {
  fs.writeFileSync(path.join(root, RECORD), JSON.stringify(session, null, 2) + "\n");
}

export function saveReview(root, review) {
  fs.writeFileSync(path.join(root, REVIEW), JSON.stringify(review, null, 2) + "\n");
}

// Null for a bad id (so an id can never point outside the jobs folder), a missing folder or a broken record.
function load(id, file) {
  if (!ID.test(String(id))) return null;
  const root = path.join(jobsDir(), id);
  try {
    const record = JSON.parse(fs.readFileSync(path.join(root, file), "utf8"));
    return { record, job: { root, inDir: path.join(root, "in"), outDir: path.join(root, "out"), staged: [] } };
  } catch { return null; }
}
export function loadSession(id) {
  const found = load(id, RECORD);
  return found && { session: found.record, job: found.job };
}
export function loadReview(id) {
  const found = load(id, REVIEW);
  return found && { review: found.record, job: found.job };
}

const jobIds = () => { try { return fs.readdirSync(jobsDir()); } catch { return []; } }; // no jobs yet
const ageHours = (date) => Math.round((Date.now() - Date.parse(date)) / 360000) / 10;

export function listReviews() {
  return jobIds().map((id) => loadReview(id)?.review).filter(Boolean).map((r) => ({ id: r.id, files: r.files.length, ageHours: ageHours(r.createdAt) }));
}

export function listSessions() {
  return jobIds().map((id) => loadSession(id)?.session).filter(Boolean)
    .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
    .map((s) => ({ id: s.id, class: s.class, round: s.round, dest: s.dest, ageHours: ageHours(s.updatedAt) }));
}

export function endSession(id) {
  const found = loadSession(id) || loadReview(id);
  if (!found) return false;
  fs.rmSync(found.job.root, { recursive: true, force: true });
  return true;
}

// Everything the guard depends on: the job's hook files, the Node and guard script the wrapper calls, and agy itself.
// agy reports its session start only in the first round, so a later round relies on none of these having changed.
export function fingerprint(root, agyPath) {
  const content = (f) => { try { return sha(fs.readFileSync(f)); } catch { return "missing"; } };
  const stat = (f) => { try { const s = fs.statSync(f); return `${s.size}:${s.mtimeMs}`; } catch { return "missing"; } };
  const agents = path.join(root, ".agents");
  const parts = fs.existsSync(agents) ? fs.readdirSync(agents).sort().map((n) => `${n}=${content(path.join(agents, n))}`) : ["no .agents"];
  for (const w of ["guard.cmd", "guard.sh"]) {
    let text = "";
    try { text = fs.readFileSync(path.join(agents, w), "utf8"); } catch { continue; }
    const [node, guard] = [...text.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
    parts.push(`node=${stat(node)}`, `guard=${content(guard)}`);
  }
  parts.push(`agy=${stat(agyPath)}`);
  return sha(parts.join("\n"));
}

// Relative path (with /) -> sha256 of every regular file.
export function hashOutputs(outDir) {
  const hashes = {};
  const walk = (dir, rel) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory()) walk(path.join(dir, e.name), `${rel}${e.name}/`);
      else if (e.isFile()) hashes[rel + e.name] = sha(fs.readFileSync(path.join(dir, e.name)));
    }
  };
  walk(outDir, "");
  return hashes;
}

export function changedOutputs(outDir, before) {
  const hashes = hashOutputs(outDir);
  return { changed: Object.keys(hashes).filter((f) => hashes[f] !== before[f]), hashes };
}
