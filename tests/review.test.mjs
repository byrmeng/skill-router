// Run: npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { gather, parseFindings } from "../scripts/gemini/review.mjs";
import { findSecrets } from "../scripts/gemini/secrets.mjs";

// ---------- secrets ----------
// Samples are joined from pieces, so this file holds no token-shaped text itself.
test("findSecrets finds known kinds and reports no value", () => {
  const cases = { "private-key": "-----BEGIN RSA " + "PRIVATE KEY-----", "aws-key": "AKIA" + "Q".repeat(16), "github-token": "ghp_" + "a1B2".repeat(9),
    "google-key": "AIza" + "a1B2c".repeat(7), "slack-token": "xoxb-" + "1234567890-abcdef", "stripe-key": "sk_live_" + "a1B2".repeat(6),
    "anthropic-key": "sk-ant-" + "a1B2".repeat(8), "openai-key": "sk-proj-" + "a1B2".repeat(8), "password": 'db_password = "hunter2-Kx9!"' };
  for (const [kind, text] of Object.entries(cases)) assert.deepEqual(findSecrets(`ok\n${text}\n`), [{ line: 2, kind }], kind);
});

test("findSecrets ignores placeholders and lookups", () => {
  for (const t of ['password = "changeme"', 'password = "xxxxxxxx"', 'api_key: "<your-key>"', 'token = "${TOKEN}"', "password = process.env.DB_PASSWORD",
    'password = os.environ["DB"]', 'password = ""', 'password_label = "Password"', "const token = readToken()", 'secret = "your_secret_here"',
    "password: string", 'type="password" name="user1234"', "token = nextToken2", 'password = "Enter your password"', 'password: "Password is required"', 'token: "Invalid token given"']) assert.deepEqual(findSecrets(t), [], t);
});

test("findSecrets accepts JSON, YAML, .ini and C defines", () => {
  for (const t of ['"apiKey": "Zk39-fjQ2-77ab"', "password: Zk39fjQ277ab", "secret=Zk39fjQ277ab", '#define WIFI_PASSWORD "Zk39fjQ2"',
    'const char* password = "Zk39fjQ2";', "DB_PASSWORD='correct horse 9'"]) assert.equal(findSecrets(t)[0]?.kind, "password", t);
});

test("findSecrets is quick on one very long line", () => {
  const t0 = Date.now();
  findSecrets("password".repeat(40000) + " ".repeat(40000));
  assert.ok(Date.now() - t0 < 2000);
});

// ---------- gather ----------
const cleanup = [];
const mkTmp = (prefix) => { const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix))); cleanup.push(d); return d; };
process.on("exit", () => { for (const d of cleanup) fs.rmSync(d, { recursive: true, force: true }); });
const put = (root, files) => { for (const [f, body] of Object.entries(files)) { const p = path.join(root, f); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, body); } };
const git = (root, ...args) => execFileSync("git", ["-c", "core.autocrlf=false", ...args], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
function repo(files, { commit = true } = {}) {
  const root = mkTmp("gemini-review-");
  put(root, files);
  git(root, "init", "-q");
  git(root, "config", "user.name", "Test"); git(root, "config", "user.email", "test@example.invalid"); git(root, "config", "core.autocrlf", "false");
  if (commit) { git(root, "add", "-A"); git(root, "commit", "-qm", "one"); }
  return root;
}
const names = (list) => list.map((x) => x.file).sort();
const text = (r, f) => r.files.find((x) => x.file === f).content.toString("utf8");
const reason = (r, f) => r.skipped.find((x) => x.file === f)?.reason;
const PASS = "Zk39-" + "fjQ2-77ab";
const pw = `password = "${PASS}"\n`;

test("gather: default scope takes staged, unstaged and new files", () => {
  const root = repo({ "a.js": "a1\n", "b.js": "b1\n", "same.js": "s\n", ".gitignore": "*.log\n" });
  put(root, { "a.js": "a2\n", "b.js": "b2\n", "ş dosya.js": "new\n", "x.log": "log\n" });
  git(root, "add", "b.js");
  const r = gather(root, {});
  assert.deepEqual(names(r.files), ["a.js", "b.js", "ş dosya.js"].sort());
  assert.match(r.diff, /\+a2/); assert.match(r.diff, /\+b2/);
  assert.equal(text(r, "ş dosya.js"), "new\n");
  assert.ok(r.bytes > 0);
});

test("gather: staged scope sends the staged content", () => {
  const root = repo({ "a.js": "v = 1\n", "b.js": "b\n" });
  put(root, { "a.js": "v = 2\n" }); git(root, "add", "a.js");
  put(root, { "a.js": "v = 3\n", "b.js": "not staged\n" });
  const r = gather(root, { staged: true });
  assert.deepEqual(names(r.files), ["a.js"]);
  assert.equal(text(r, "a.js"), "v = 2\n");
  assert.match(r.diff, /v = 2/); assert.doesNotMatch(r.diff, /v = 3/);
});

test("gather: a staged secret is caught after the working copy was cleaned", () => {
  const root = repo({ "a.py": "x = 1\n", "b.py": "b\n" });
  put(root, { "a.py": "x = 1\n" + pw, "b.py": "b2\n" }); git(root, "add", "-A");
  put(root, { "a.py": "x = 1\n" });
  const r = gather(root, { staged: true });
  assert.deepEqual(r.secrets, [{ file: "a.py", line: 2, kind: "password" }]);
  assert.deepEqual(names(r.files), ["b.py"]);
  assert.doesNotMatch(r.diff, /a\.py/);
});

test("gather: a secret in a context file is caught, a clean context file is kept apart", () => {
  const root = repo({ "a.js": "1\n", "conf.py": pw, "types.ts": "type A = 1\n" });
  put(root, { "a.js": "2\n" });
  const r = gather(root, { context: ["conf.py", "types.ts"] });
  assert.deepEqual(r.secrets, [{ file: "conf.py", line: 1, kind: "password" }]);
  assert.deepEqual(names(r.context), ["types.ts"]);
  assert.deepEqual(names(r.files), ["a.js"]);
});

test("gather: a secret only in a removed line keeps the file out, and no value is returned", () => {
  const root = repo({ "c.py": pw + "y = 1\n", "d.py": "d\n" });
  put(root, { "c.py": "y = 1\n", "d.py": "d2\n" });
  const r = gather(root, {});
  assert.deepEqual(r.secrets, [{ file: "c.py", line: null, kind: "password" }]);
  assert.deepEqual(names(r.files), ["d.py"]);
  assert.doesNotMatch(r.diff, /c\.py/);
  assert.ok(!JSON.stringify({ ...r, files: r.files.map((f) => f.content.toString()) }).includes(PASS));
});

test("gather: allow sends a flagged file but never .env", () => {
  const root = repo({ "a.py": "1\n" });
  put(root, { "a.py": pw, ".env": "A=1\n" });
  const r = gather(root, { allow: ["a.py", ".env"] });
  assert.deepEqual(names(r.files), ["a.py"]);
  assert.deepEqual(r.secrets, []);
  assert.equal(reason(r, ".env"), "secret file name");
});

test("gather: a deleted file is in the diff and named as deleted", () => {
  const root = repo({ "a.js": "gone line\n", "b.js": "b\n" });
  fs.rmSync(path.join(root, "a.js"));
  const r = gather(root, {});
  assert.deepEqual(r.deleted, ["a.js"], "its old text is sent, so it is not called skipped");
  assert.deepEqual(r.skipped, []);
  assert.match(r.diff, /-gone line/);
  assert.deepEqual(r.files, []);
});

test("gather: binary, lock, generated, big and linked files are skipped", () => {
  const root = repo({ "a.js": "1\n" });
  put(root, { "a.js": "2\n", "pic.bin": Buffer.from([1, 0, 2]), "package-lock.json": "{}", "x.min.js": "x", "long.js": "y".repeat(5001),
    "big.txt": "line\n".repeat(70000), "dist/out.js": "1", "sub/node_modules/m/i.js": "1" });
  let linked = true;
  try { fs.symlinkSync(path.join(root, "a.js"), path.join(root, "link.js")); } catch { linked = false; }
  const r = gather(root, {});
  assert.deepEqual(names(r.files), ["a.js"]);
  const want = { "pic.bin": "binary", "package-lock.json": "lock file", "x.min.js": "generated", "long.js": "generated", "big.txt": "over 300 KB", "dist": "folder", "sub/node_modules": "folder" };
  if (linked) want["link.js"] = "link";
  assert.deepEqual(Object.fromEntries(r.skipped.map((s) => [s.file, s.reason])), want);
});

test("gather: works before the first commit", () => {
  const root = repo({ "a.js": "1\n", "b.js": "2\n" }, { commit: false });
  git(root, "add", "a.js");
  assert.deepEqual(names(gather(root, {}).files), ["a.js", "b.js"]);
  const staged = gather(root, { staged: true });
  assert.deepEqual(names(staged.files), ["a.js"]);
  assert.match(staged.diff, /\+1/);
});

test("gather: works from a subfolder, with names from the repository root", () => {
  const root = repo({ "sub/a.js": "1\n", "sub/c.js": "c\n", "top.js": "1\n" });
  put(root, { "sub/a.js": "2\n", "top.js": "2\n" });
  const sub = path.join(root, "sub");
  assert.deepEqual(names(gather(sub, { context: ["c.js"] }).files), ["sub/a.js", "top.js"]);
  assert.deepEqual(names(gather(sub, { context: ["c.js"] }).context), ["sub/c.js"]);
  assert.deepEqual(names(gather(sub, { files: ["a.js", "top.js"] }).files), ["sub/a.js", "top.js"]);
});

test("gather: without git", () => {
  const root = mkTmp("gemini-nogit-");
  put(root, { "a.js": "1\n", "src/b.js": "2\n", "node_modules/m/i.js": "3\n" });
  assert.throws(() => gather(root, {}), { code: "not a git project" });
  assert.throws(() => gather(root, { staged: true }), { code: "not a git project" });
  const r = gather(root, { all: true });
  assert.deepEqual(names(r.files), ["a.js", "src/b.js"]);
  assert.equal(reason(r, "node_modules"), "folder");
  assert.equal(r.diff, "");
  assert.deepEqual(names(gather(root, { files: ["src/b.js"] }).files), ["src/b.js"]);
});

test("gather: the whole repository leaves ignored files out", () => {
  const root = repo({ "a.js": "1\n", ".gitignore": "private/\n" });
  put(root, { "private/p.js": "p\n", "new.js": "n\n" });
  assert.deepEqual(names(gather(root, { all: true }).files), [".gitignore", "a.js", "new.js"]);
});

test("gather: errors", () => {
  const root = repo({ "a.js": "1\n" });
  assert.throws(() => gather(root, {}), { code: "nothing to review" });
  assert.throws(() => gather(root, { files: ["no.js"] }), { code: "input not found: no.js" });
  assert.throws(() => gather(root, { files: ["../x.js"] }), /file outside project|input not found/);
  assert.throws(() => gather(root, { staged: true, all: true }), { code: "choose one of --staged, --files, --all" });
  put(root, { "s.py": pw });
  assert.throws(() => gather(root, {}), (e) => e.code === "nothing to review" && e.secrets.length === 1 && !JSON.stringify(e).includes(PASS));
  fs.rmSync(path.join(root, "s.py"));
  for (const n of [1, 2, 3, 4]) put(root, { [`f${n}.txt`]: "0123456789abcdef\n".repeat(17000) });
  assert.throws(() => gather(root, {}), (e) => e.code === "too-large" && e.biggest.length === 4 && e.biggest[0].bytes === 289000);
});

test("gather: a file outside the project is refused", () => {
  const root = repo({ "a.js": "1\n" }), other = mkTmp("gemini-other-");
  put(other, { "o.js": "1\n" });
  assert.throws(() => gather(root, { files: [path.join(other, "o.js")] }), /file outside project/);
});

test("gather: does not write into the project", () => {
  const root = repo({ "a.js": "1\n" });
  put(root, { "a.js": "2\n" });
  const index = () => fs.statSync(path.join(root, ".git", "index")).mtimeMs;
  const before = index();
  gather(root, {});
  assert.equal(index(), before);
});

// ---------- CLI ----------
const here = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(here, "..", "scripts", "gemini.mjs");
// A home per test: state, temp folder and fake agy log; the project is separate.
function bench(files = { "a.js": "one\n", "b.js": "b\n" }, changed = { "a.js": "one\n  const bad = 1;\nthree\n" }) {
  const home = mkTmp("gemini-review-home-"), project = repo(files), tmp = path.join(home, "tmp"), log = path.join(home, "agy.log");
  fs.mkdirSync(tmp);
  put(project, changed);
  const cli = (args, env = {}) => {
    const r = spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", cwd: project, env: { ...process.env, SKILL_ROUTER_HOME: home, SKILL_ROUTER_AGY: path.join(here, "fixtures", "fake-agy.mjs"),
      FAKE_AGY_LOG: log, FAKE_AGY_HOOKS: "1", TMP: tmp, TEMP: tmp, TMPDIR: tmp, USERPROFILE: home, HOME: home, ...env } });
    try { return JSON.parse(r.stdout); } catch { return { stdout: r.stdout, stderr: r.stderr, status: r.status }; }
  };
  const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []).filter((c) => c.args[0] === "-p");
  const jobs = () => { try { return fs.readdirSync(path.join(tmp, "skill-router-gemini")); } catch { return []; } };
  return { home, project, cli, calls, jobs, log, jobDir: (id) => path.join(tmp, "skill-router-gemini", id) };
}
const value = (args, name) => args[args.indexOf(name) + 1];

test("cli prepare copies and reports without starting agy", () => {
  const b = bench(undefined, { "a.js": "two\n", "s.py": pw, "ctx.ts": "t\n" });
  const r = b.cli(["review", "prepare", "--context", "b.js"]);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(r.files.sort(), ["a.js", "ctx.ts"]);
  assert.deepEqual(r.context, ["b.js"]);
  assert.deepEqual(r.secrets, [{ file: "s.py", line: 1, kind: "password" }]);
  assert.equal(r.security, false);
  assert.equal(r.model, "gemini-4-neon-high");
  assert.ok(r.bytes > 0);
  const inDir = path.join(b.jobDir(r.id), "in");
  assert.equal(fs.readFileSync(path.join(inDir, "files", "a.js"), "utf8"), "two\n");
  assert.equal(fs.readFileSync(path.join(inDir, "context", "b.js"), "utf8"), "b\n");
  assert.match(fs.readFileSync(path.join(inDir, "changes.diff"), "utf8"), /\+two/);
  // Gemini has no tool that lists a folder, so every path must be written down for it.
  assert.deepEqual(fs.readFileSync(path.join(inDir, "files.txt"), "utf8").trim().split("\n").sort(), ["in/context/b.js", "in/files/a.js", "in/files/ctx.ts"]);
  assert.ok(!fs.existsSync(b.log), "agy was not started");
});

test("cli prepare reports errors and leaves no folder", () => {
  const b = bench({ "a.js": "1\n" }, {});
  assert.deepEqual(b.cli(["review", "prepare"]), { ok: false, error: "nothing to review", skipped: [], secrets: [], allowed: [], stagedDiffers: [] });
  assert.equal(b.cli(["review", "prepare", "--files", "no.js"]).error, "input not found: no.js");
  assert.equal(b.cli(["review", "prepare", "--files"]).error, "--files needs a value");
  assert.deepEqual(b.jobs(), []);
});

test("cli sessions lists prepared reviews and end deletes them", () => {
  const b = bench();
  const { id } = b.cli(["review", "prepare", "--security"]);
  const s = b.cli(["sessions"]);
  assert.deepEqual(s.sessions, []);
  assert.equal(s.reviews[0].id, id);
  assert.equal(s.reviews[0].files, 1);
  assert.equal(typeof s.reviews[0].ageHours, "number");
  assert.deepEqual(b.cli(["end", id]), { ok: true });
  assert.deepEqual(b.jobs(), []);
  assert.equal(b.cli(["end", id]).ok, false);
});

test("cli review class: never always, never through run", () => {
  const b = bench();
  assert.equal(b.cli(["always", "--class", "review"]).error, "review jobs always ask");
  assert.equal(b.cli(["run", "--class", "review", "--prompt", "x"]).error, "use review prepare");
  assert.deepEqual(b.calls(), []);
});

const finding = (extra = {}) => ({ file: "a.js", line: 2, quote: "const bad = 1;", kind: "bug", severity: "high", problem: "p", scenario: "s", fix: "f", ...extra });
const prepared = (b, ...extra) => b.cli(["review", "prepare", ...extra]).id;
const send = (b, id, response, env = {}, extra = []) => b.cli(["review", "send", id, ...extra], { FAKE_AGY_RESPONSE: typeof response === "string" ? response : JSON.stringify(response), ...env });

test("cli send returns findings from the approved copy and removes the folder", () => {
  const b = bench();
  const id = prepared(b);
  put(b.project, { "a.js": "changed after the approval\n" });
  const r = send(b, id, [finding()], {}, ["--prompt", "it counts things"]);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.parsed, true);
  assert.deepEqual(r.findings, [{ ...finding(), located: true }]);
  assert.ok(!("response" in r));
  assert.deepEqual(b.jobs(), []);
  const { args } = b.calls()[0];
  assert.equal(value(args, "--model"), "gemini-4-neon-high");
  assert.equal(value(args, "--mode"), "plan");
  assert.equal(value(args, "--print-timeout"), "600s");
  assert.match(value(args, "-p"), /in\/changes\.diff/);
  assert.match(value(args, "-p"), /it counts things/);
  assert.equal(b.cli(["review", "send", id]).error, "review not found");
});

test("cli send: a security review uses the stronger model", () => {
  const b = bench();
  const r = send(b, prepared(b, "--security", "--all"), []);
  assert.equal(r.ok, true);
  assert.deepEqual(r.findings, []);
  const { args } = b.calls()[0];
  assert.equal(value(args, "--model"), "gemini-4-carbon-high");
  assert.doesNotMatch(value(args, "-p"), /changes\.diff/);
  assert.match(value(args, "-p"), /in\/files\.txt/);
});

test("cli send: what Gemini writes to out/ never reaches the project", () => {
  const b = bench();
  const r = send(b, prepared(b), [], { FAKE_AGY_MODE: "write" });
  assert.equal(r.ok, true);
  assert.ok(!fs.existsSync(path.join(b.project, "result.txt")));
});

test("cli send keeps the prepared review when it did not work", () => {
  const b = bench();
  const id = prepared(b);
  const zero = "Gemini Models\tWeekly Limit Remaining\t0%\tx\nGemini Models\tFive Hour Limit Remaining\t100%\tx\n";
  assert.equal(send(b, id, [], { FAKE_AGY_USAGE: zero }).error, "quota");
  fs.rmSync(path.join(b.home, "gemini.json")); // the cached quota
  const late = send(b, id, [], { FAKE_AGY_MODE: "timeout" });
  assert.equal(late.ok, false);
  assert.equal(late.truncated, true);
  assert.equal(b.cli(["sessions"]).reviews.length, 1);
  assert.equal(send(b, id, [finding()]).findings.length, 1);
  assert.deepEqual(b.jobs(), []);
});

test("cli send: the guard must start again on a second try", () => {
  const b = bench();
  const id = prepared(b);
  send(b, id, [], { FAKE_AGY_MODE: "timeout" });
  const r = send(b, id, [finding()], { FAKE_AGY_HOOKS: "0" });
  assert.equal(r.ok, false);
  assert.equal(r.error, "guard-not-running");
  assert.ok(!("findings" in r));
  assert.equal(b.cli(["review", "send", id]).error, "review not found");
  assert.ok(fs.existsSync(r.jobDir));
});

// ---------- findings ----------
function answer(response, files = { "a.js": "one\n  const bad = 1;\nthree\n" }, diff = "") {
  const inDir = mkTmp("gemini-find-");
  put(path.join(inDir, "files"), files);
  if (diff) put(inDir, { "changes.diff": diff });
  return parseFindings(typeof response === "string" ? response : JSON.stringify(response), { files: Object.keys(files), context: [] }, inDir);
}

test("findings: line ends and indentation do not matter, a wrong line number is corrected", () => {
  const r = answer([finding({ line: 40, quote: "    const bad = 1;  " })], { "a.js": "const bad = 1;\r\nx\r\n\tconst bad = 1;\r\n" });
  assert.deepEqual([r.findings[0].located, r.findings[0].line], [true, 3]);
  assert.equal(answer([finding({ quote: "bad = 1" })]).findings[0].located, false, "a short piece proves nothing");
  assert.equal(answer([finding({ quote: "const bad = " })]).findings[0].located, true, "a longer piece does");
});

test("findings: an invented quote or file is not located", () => {
  assert.equal(answer([finding({ quote: "eval(userInput)" })]).findings[0].located, false);
  assert.equal(answer([finding({ quote: "" })]).findings[0].located, false);
  for (const file of ["other.js", "../../etc/passwd", "C:/x"]) assert.equal(answer([finding({ file })]).findings[0].located, false, file);
});

test("findings: a removed line is located through the diff", () => {
  const r = answer([finding({ quote: "checkPassword(user);" })], undefined, "--- a/a.js\n+++ b/a.js\n@@ -1,2 +1 @@\n-  checkPassword(user);\n one\n");
  assert.equal(r.findings[0].located, true);
});

test("findings: fenced, wrapped and surrounded answers are parsed", () => {
  const json = JSON.stringify([finding()]);
  for (const t of ["```json\n" + json + "\n```", `I looked at [a.js] and found:\n${json}\nThat is all.`, `{"findings": ${json}}`, "Let me check.\n" + json]) {
    const r = answer(t);
    assert.equal(r.parsed, true, t);
    assert.equal(r.findings.length, 1, t);
  }
  assert.deepEqual(answer("[]"), { parsed: true, findings: [] });
});

test("findings: unreadable answers and odd entries", () => {
  assert.deepEqual(answer("There is a bug in a.js [line 2]."), { parsed: false, findings: [] });
  assert.deepEqual(answer(""), { parsed: false, findings: [] });
  const r = answer([finding({ severity: "critical!!", kind: "style", file: "in/files/a.js", line: "2" }), "text", null, { file: "a.js" }, { problem: "no file" }]);
  assert.equal(r.findings.length, 1);
  assert.deepEqual([r.findings[0].severity, r.findings[0].kind, r.findings[0].file, r.findings[0].line], ["medium", "bug", "a.js", 2]);
});

test("cli send: an unreadable answer is returned raw, a sentence about plans inside JSON is not a cut-off", () => {
  const b = bench();
  const id = prepared(b);
  const raw = send(b, id, "Bug in a.js.\nLine 2 is wrong.\nFix it.");
  assert.deepEqual([raw.ok, raw.parsed, raw.response], [true, false, "Bug in a.js.\nLine 2 is wrong.\nFix it."]);
  assert.deepEqual(b.jobs(), [id], "kept, so it can be sent again");
  b.cli(["end", id]);
  const r = send(b, prepared(b), [finding({ problem: "Let me in: no login check" })]);
  assert.deepEqual([r.ok, r.truncated, r.findings.length], [true, false, 1]);
  assert.deepEqual(b.jobs(), []);
});

// ---------- found by the final review ----------
test("findings: a cut-off or prose answer is never an empty list", () => {
  for (const t of ['[{"file":"a.js","line":1,"quote":"let a = []","problem":"lost da', "I found a serious bug: `items = []` is never filled.",
    "The bug:\n```js\n[]\n```\nis never filled.", '[{"path":"a.js","description":"bad"}]']) assert.deepEqual(answer(t), { parsed: false, findings: [] }, t);
  assert.equal(answer("```json\n[]\n```").parsed, true);
  assert.equal(answer(" [ ] \n").parsed, true);
  assert.equal(answer([finding(), { path: "x" }]).dropped, 1);
});

test("cli send: a cut-off answer keeps the copy and shows the text", () => {
  const b = bench(), id = prepared(b);
  const r = send(b, id, '[{"file":"a.js","quote":"let a = []","problem":"lost da');
  assert.equal(r.parsed, false);
  assert.match(r.response, /lost da/);
  assert.deepEqual(b.jobs(), [id]);
});

test("findSecrets finds the usual forms in other languages", () => {
  const v = "Zk39" + "fjQ2!", jwt = "eyJ" + "hbGciOiJIUzI1NiJ9.eyJ" + "zdWIiOiIxMjM0NTY3ODkwIn0.abc";
  for (const t of [`#define SECRET_PASS "${v}"`, `const char* pass = "${v}";`, `char password[32] = "${v}";`, `const char WIFI_PASS[] = "${v}";`, `String wifiPass = "${v}";`, "DB_PASS=correcthorse", `SECRET_KEY = '${v}'`,
    `const password: string = "${v}"`, `password: str = "${v}"`, `os.environ["DB_PASSWORD"] = "${v}"`, `"password" => "${v}"`, "const token = `" + v + "`", `<password>${v}</password>`,
    `token = "${"a1B2".repeat(80)}"`, `password="example-Real-91x"`, "password=pa$$w0rd99x", `if (password == "${v}")`, "password: hunter2024", `dbpassword = "${v}"`, "mysql --password=Zk39fjQ277ab"]) assert.equal(findSecrets(t)[0]?.kind, "password", t);
  const kinds = { "url-password": ["postgres://app:" + "Zk39fj@db.local/x", "mongodb+srv://u:" + "s3cr3tpw@c.example.net"], "jwt": [`Authorization: Bearer ${jwt}`],
    "bearer-token": ["Authorization: Bearer " + "a1B2".repeat(8)], "gitlab-token": ["glpat-" + "a1B2".repeat(5)], "npm-token": ["npm_" + "a1B2".repeat(9)] };
  for (const [kind, list] of Object.entries(kinds)) for (const t of list) assert.ok(findSecrets(t).some((h) => h.kind === kind), t);
});

test("findSecrets leaves ordinary code and translations alone", () => {
  for (const t of ['"password": "Passwort"', '"password": "Şifrenizi girin"', 'password: "Forgot password?"', 'token: "access_token"', 'TOKEN = "csrf-token"', 'private_key="/etc/ssl/key1"',
    "token: Token1234Type", "token = parser->next1", 'bypass = "lane-42-x"', 'compass: "north-east-1"', "password=password_field", "postgres://user:password@localhost/db", "postgres://${USER}:${PW}@host",
    "https://example.com:8080/a@b", 'token = f"{prefix}-{n}"', "pass", 'secret: "./secrets/file1.txt"', "def login(user, password=None):", 'tokens = "a1-b2-c3"', "const token = tokens[12345678];"]) assert.deepEqual(findSecrets(t), [], t);
});

test("gather: --all from a subfolder stays in it", () => {
  const root = repo({ "sub/a.js": "1\n", "lib/b.js": "2\n" });
  put(root, { "sub/new.js": "n\n" });
  assert.deepEqual(names(gather(path.join(root, "sub"), { all: true }).files), ["sub/a.js", "sub/new.js"]);
});

test("gather: a linked folder is not followed", () => {
  const root = repo({ "a.js": "1\n", "lib/b.js": "2\n" }), other = mkTmp("gemini-linked-");
  put(other, { "b.js": "outside\n", "new.js": "outside\n" });
  put(root, { "a.js": "2\n" });
  fs.rmSync(path.join(root, "lib"), { recursive: true });
  fs.symlinkSync(other, path.join(root, "lib"), "junction");
  for (const scope of [{}, { all: true }]) {
    const r = gather(root, scope);
    assert.deepEqual(names(r.files), ["a.js"]);
    assert.doesNotMatch(r.diff, /outside/);
    assert.ok(r.skipped.some((s) => s.file.startsWith("lib") && s.reason === "link"));
  }
});

test("gather: allow means one file, named from the project root, and stays visible", () => {
  const root = repo({ "x.js": "1\n" });
  put(root, { "cfg.py": pw, "sub/cfg.py": pw });
  const r = gather(path.join(root, "sub"), { allow: ["cfg.py"] });
  assert.deepEqual(names(r.files), ["cfg.py"]);
  assert.deepEqual(r.secrets, [{ file: "sub/cfg.py", line: 1, kind: "password" }]);
  assert.deepEqual(r.allowed, [{ file: "cfg.py", line: 1, kind: "password" }]);
});

test("gather: the default scope also checks what is staged", () => {
  const root = repo({ "a.py": "x\n", "b.py": "b\n" });
  put(root, { "a.py": pw, "new.py": "n\n", "b.py": "b2\n" }); git(root, "add", "-A");
  put(root, { "a.py": "ok\n", "b.py": "b3\n" }); fs.rmSync(path.join(root, "new.py"));
  const r = gather(root, {});
  assert.deepEqual(r.secrets, [{ file: "a.py", line: 1, kind: "password", staged: true }]);
  assert.deepEqual(names(r.files), ["b.py"]);
  assert.deepEqual(r.stagedDiffers.sort(), ["a.py", "b.py", "new.py"]);
  assert.equal(reason(r, "new.py"), "staged, but missing on disk");
});

test("gather: a deleted UTF-16 file does not slip into the diff", () => {
  const root = repo({ ".gitattributes": "*.txt diff\n", "a.js": "1\n", "old.txt": Buffer.from("\ufeff" + pw, "utf16le") });
  fs.rmSync(path.join(root, "old.txt"));
  put(root, { "a.js": "2\n" });
  const r = gather(root, {});
  assert.equal(reason(r, "old.txt"), "binary");
  assert.doesNotMatch(r.diff, /old\.txt/);
});

test("gather: a git program inside the project is never run", { skip: process.platform !== "win32" }, () => {
  const root = repo({ "a.js": "1\n" });
  put(root, { "a.js": "2\n" });
  fs.copyFileSync(path.join(process.env.SystemRoot, "System32", "whoami.exe"), path.join(root, "git.exe"));
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (/^NoDefaultCurrentDirectoryInExePath$/i.test(k)) delete env[k];
  const script = `import { gather } from ${JSON.stringify(new URL("../scripts/gemini/review.mjs", import.meta.url).href)}; console.log(gather(".", {}).files.map((f) => f.file).join());`;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", script], { cwd: root, env, encoding: "utf8" });
  assert.match(r.stdout, /a\.js/, r.stderr);
});

test("cli review refuses unknown options and stray words", () => {
  const b = bench();
  const error = (...args) => b.cli(["review", "prepare", ...args]).error;
  assert.equal(error("--stagd"), "unknown option: --stagd");
  assert.equal(error("--files", "a.js", "b.js"), "unexpected: b.js (separate files with commas)");
  assert.equal(error("no-such-folder"), "folder not found: no-such-folder");
  assert.equal(b.cli(["review", "prepare", "--security", b.project]).ok, true, "the folder may come last");
  assert.equal(b.cli(["review", "send", "x", "--model", "y"]).error, "unknown option: --model");
});

test("cli send: a secret in the prompt is refused without showing it", () => {
  const b = bench(), id = prepared(b);
  const r = send(b, id, [], {}, ["--prompt", `uses\n${pw}`]);
  assert.equal(r.error, "secret in the prompt: line 2 (password)");
  assert.ok(!JSON.stringify(r).includes(PASS));
  assert.deepEqual(b.calls(), []);
  assert.deepEqual(b.jobs(), [id]);
});
