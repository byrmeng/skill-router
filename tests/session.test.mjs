// Run: npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { jobsDir, makeJob } from "../scripts/gemini/job.mjs";
import { changedOutputs, endSession, fingerprint, hashOutputs, listSessions, loadSession, saveSession } from "../scripts/gemini/session.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const FAKE = path.join(here, "fixtures", "fake-agy.mjs");

const cleanup = [];
const mkTmp = (prefix) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); cleanup.push(d); return d; };
process.on("exit", () => { for (const d of cleanup) fs.rmSync(d, { recursive: true, force: true }); });
// Own temp folder, so these tests never see or touch real sessions (os.tmpdir() reads the environment each time).
const ownTmp = mkTmp("gemini-session-");
process.env.TMP = process.env.TEMP = process.env.TMPDIR = ownTmp;

const cfg = { model: "m", mode: "default", allowTools: [], commands: false };
const newJob = () => makeJob("scene", cfg, []);
const record = (job, extra = {}) => ({ id: path.basename(job.root), conversationId: "conv-1", class: "scene", model: "m", round: 1, dest: "/d",
  artifactDirs: ["/a"], outHashes: { "a.txt": "h" }, fingerprint: "f", createdAt: "2026-12-20T00:00:00.000Z", updatedAt: "2026-12-20T00:00:00.000Z", ...extra });

test("session round trip", () => {
  const job = newJob();
  const s = record(job);
  saveSession(job.root, s);
  const loaded = loadSession(s.id);
  assert.deepEqual(loaded.session, s);
  assert.deepEqual(loaded.job, { root: job.root, inDir: job.inDir, outDir: job.outDir, staged: [] });
  const plain = newJob(); // a kept job without a session record
  const listed = listSessions();
  assert.equal(listed.length, 1);
  assert.deepEqual({ id: listed[0].id, class: listed[0].class, round: listed[0].round, dest: listed[0].dest }, { id: s.id, class: "scene", round: 1, dest: "/d" });
  assert.equal(typeof listed[0].ageHours, "number");
  assert.equal(endSession(s.id), true);
  assert.ok(!fs.existsSync(job.root));
  assert.equal(endSession(s.id), false);
  assert.equal(endSession(path.basename(plain.root)), false, "only sessions can be ended");
  assert.ok(fs.existsSync(plain.root));
});

test("an unreadable session record is not a session", () => {
  const job = newJob();
  fs.writeFileSync(path.join(job.root, "session.json"), "{broken");
  assert.equal(loadSession(path.basename(job.root)), null);
});

test("sessions are listed newest first", () => {
  const a = newJob(), b = newJob();
  saveSession(a.root, record(a, { updatedAt: "2026-12-01T00:00:00.000Z" }));
  saveSession(b.root, record(b, { updatedAt: "2026-12-02T00:00:00.000Z" }));
  assert.deepEqual(listSessions().map((s) => s.id), [path.basename(b.root), path.basename(a.root)]);
});

test("session ids cannot leave the jobs folder", () => {
  newJob();
  const marker = path.join(path.dirname(jobsDir()), "session.json");
  fs.writeFileSync(marker, JSON.stringify({ id: ".." }));
  for (const id of ["..", "../../x", path.dirname(jobsDir()), "", undefined]) {
    assert.equal(loadSession(id), null, String(id));
    assert.equal(endSession(id), false, String(id));
  }
  assert.ok(fs.existsSync(marker));
});

test("fingerprint changes with the hooks, the policy and the agy binary", () => {
  const job = newJob();
  const agy = path.join(mkTmp("gemini-agy-"), "agy.mjs");
  fs.copyFileSync(FAKE, agy);
  let last = fingerprint(job.root, agy);
  assert.equal(fingerprint(job.root, agy), last);
  const changed = (what) => { const now = fingerprint(job.root, agy); assert.notEqual(now, last, what); last = now; };
  fs.appendFileSync(path.join(job.root, ".agents", "hooks.json"), " ");
  changed("hooks.json");
  fs.appendFileSync(path.join(job.root, ".agents", "guard-policy.json"), " ");
  changed("policy");
  fs.utimesSync(agy, new Date(), new Date(Date.now() - 60000));
  changed("agy mtime");
  fs.rmSync(agy);
  changed("agy gone");
});

test("fingerprint notices a changed or missing guard script", () => {
  const guard = path.join(mkTmp("gemini-guard-"), "guard.mjs");
  fs.writeFileSync(guard, "one");
  const job = makeJob("scene", cfg, [], { guardPath: guard });
  const one = fingerprint(job.root, FAKE);
  fs.writeFileSync(guard, "two");
  const two = fingerprint(job.root, FAKE);
  fs.rmSync(guard);
  assert.equal(new Set([one, two, fingerprint(job.root, FAKE)]).size, 3);
});

test("changedOutputs reports new and edited files only", () => {
  const out = mkTmp("gemini-out-");
  const put = (rel, body) => { const p = path.join(out, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, body); };
  put("a.txt", "1"); put("b/c.txt", "1");
  const before = hashOutputs(out);
  put("b/c.txt", "2"); put("d.txt", "1");
  const r = changedOutputs(out, before);
  assert.deepEqual(r.changed.sort(), ["b/c.txt", "d.txt"]);
  assert.deepEqual(r.hashes, hashOutputs(out));
});
