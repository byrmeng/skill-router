// Fake agy for tests. Behaviour is chosen with FAKE_AGY_MODE; FAKE_AGY_HOOKS=1 runs the job's hooks;
// FAKE_AGY_DELAY_MS sleeps (with a child process alive) before answering.
import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";

const args = process.argv.slice(2);
const delay = Number(process.env.FAKE_AGY_DELAY_MS || 0);
// With a delay, also start a child that lives as long, so tests can check that the whole tree is killed.
// win32: detached, so it leaves Node's job object and would outlive this process unless the tree is killed
// (like a real agy's children). Unix: same process group, so a group kill reaches it.
const child = delay > 0 && args[0] !== "usage"
  ? spawn(process.execPath, ["-e", `setTimeout(() => {}, ${delay})`], { stdio: "ignore", windowsHide: true, detached: process.platform === "win32" })
  : null;
child?.unref();
if (process.env.FAKE_AGY_LOG) {
  fs.appendFileSync(process.env.FAKE_AGY_LOG, JSON.stringify({ args, cwd: process.cwd(), pid: process.pid, childPid: child?.pid }) + "\n");
}

if (args[0] === "usage") {
  if (process.env.FAKE_AGY_UPDATES) fs.appendFileSync(process.argv[1], "\n"); // agy updates itself when started
  const dflt = "Gemini Models\tWeekly Limit Remaining\t100%\t2026-12-20T18:28:26Z\nGemini Models\tFive Hour Limit Remaining\t100%\t2026-12-13T23:00:00Z\n";
  process.stdout.write(process.env.FAKE_AGY_USAGE ?? dflt);
  process.exit(Number(process.env.FAKE_AGY_USAGE_CODE || 0));
}

// Like agy: run the job's hooks through a shell (SessionStart, then one PreToolUse read of an input file).
// As seen with the real agy, a resumed conversation does not fire SessionStart. FAKE_AGY_NO_PRETOOL=1: no PreToolUse.
let preTool = () => {};
if (process.env.FAKE_AGY_HOOKS === "1") {
  const agents = path.join(process.cwd(), ".agents");
  const hooks = JSON.parse(fs.readFileSync(path.join(agents, "hooks.json"), "utf8"))["skill-router-guard"];
  const fire = (command, payload) => spawnSync(command, { shell: true, cwd: agents, input: JSON.stringify(payload), encoding: "utf8" });
  if (process.env.FAKE_AGY_NO_PRETOOL !== "1") preTool = (toolCall) => fire(hooks.PreToolUse[0].hooks[0].command, { hookEventName: "PreToolUse", toolCall });
  if (!args.includes("--conversation")) fire(hooks.SessionStart[0].command, { hookEventName: "SessionStart", artifactDirectoryPath: process.env.FAKE_AGY_ARTIFACT_DIR });
  const inDir = path.join(process.cwd(), "in");
  const first = fs.existsSync(inDir) ? fs.readdirSync(inDir)[0] : null;
  if (first) preTool({ name: "read_file", args: { Path: path.join(inDir, first) } });
}

if (child) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay);

if (process.env.FAKE_AGY_BREAK_DEST) {
  fs.rmSync(process.env.FAKE_AGY_BREAK_DEST, { recursive: true, force: true });
  fs.writeFileSync(process.env.FAKE_AGY_BREAK_DEST, "in the way");
}

const mode = process.env.FAKE_AGY_MODE || "ok";
const ok = (extra = {}) => {
  console.log(JSON.stringify({ status: "SUCCESS", response: process.env.FAKE_AGY_RESPONSE || "done", usage: {}, ...(process.env.FAKE_AGY_NO_ID === "1" ? {} : { conversation_id: process.env.FAKE_AGY_CONVERSATION || "conv-1" }), ...extra }));
  process.exit(0);
};

if (mode === "denied") ok({ response: "I will now run it.", denied_actions: [{ action: "command" }] });
if (mode === "error") {
  console.error('AGY_ERROR: {"short_error":"boom","reason":"x"}');
  process.exit(3);
}
if (mode === "timeout") {
  console.error('AGY_ERROR: {"short_error":"print timeout","reason":"print_timeout"}');
  console.log(JSON.stringify({ status: "ERROR", response: "", finished_reason: "print_timeout" }));
  process.exit(3);
}
if (mode === "artifact") {
  fs.mkdirSync(process.env.FAKE_AGY_ARTIFACT_DIR, { recursive: true });
  fs.writeFileSync(path.join(process.env.FAKE_AGY_ARTIFACT_DIR, "plane.jpg"), "jpg");
  fs.writeFileSync(path.join(process.env.FAKE_AGY_ARTIFACT_DIR, "notes.md"), "md");
}
if (mode === "scene") {
  const scene = path.join(process.cwd(), "out", "src", "Scene.tsx");
  preTool({ name: "write_file", args: { Path: scene, Content: "x" } });
  if (process.env.FAKE_AGY_DENIED) preTool({ name: "write_file", args: { Path: "../escape.txt", Content: "x" } });
  fs.mkdirSync(path.dirname(scene), { recursive: true });
  fs.writeFileSync(scene, process.env.FAKE_AGY_CONTENT || "one");
  if (process.env.FAKE_AGY_ARTIFACT_DIR) {
    fs.mkdirSync(process.env.FAKE_AGY_ARTIFACT_DIR, { recursive: true });
    fs.writeFileSync(path.join(process.env.FAKE_AGY_ARTIFACT_DIR, process.env.FAKE_AGY_IMAGE || "hero_1797755264467.jpg"), "jpg");
  }
  if (process.env.FAKE_AGY_HANG === "1") Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60000); // work done, answer never comes
}
if (mode === "write") {
  const out = path.join(process.cwd(), "out");
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, "result.txt"), "result");
  fs.writeFileSync(path.join(out, "pic.jpg"), "jpg");
}
ok();
