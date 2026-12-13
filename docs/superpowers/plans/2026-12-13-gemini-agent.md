# Gemini Sub-Agent (agy) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ship a `gemini` skill in the skill-router plugin that lets Claude hand suitable jobs to Gemini through `agy -p`, contained by a per-job folder and a PreToolUse guard hook, with automatic model choice and a capability list that grows with use.

**Architecture:** A zero-dependency Node CLI `scripts/gemini.mjs` built from four small modules in `scripts/gemini/` (guard, agy runner, store, job). Every run happens in a fresh temp job folder whose `.agents/hooks.json` points agy at the guard. `router.mjs` gains an agy probe in `scan` and one session-start line. `skills/gemini/SKILL.md` tells Claude when to offer, how to call the CLI and how to record capabilities.

**Tech Stack:** Node ≥18 ESM, `node:test`, no dependencies. Tests use a fake agy script, never the real one (except Task 8, which is manual).

**Spec:** `docs/superpowers/specs/2026-12-13-gemini-agent-design.md`

## Global Constraints

- Zero dependencies, Node 18+, Windows/macOS/Linux. Same style as `scripts/router.mjs` (ESM, JSON output via `out()`, small pure functions exported for tests).
- Data lives in skill-router's data dir: `process.env.SKILL_ROUTER_HOME || <CLAUDE_CONFIG_DIR or ~/.claude>/skill-router`; the Gemini file is `gemini.json` there. Plugin files are never written at runtime.
- agy binary: `process.env.SKILL_ROUTER_AGY` if set, else `agy`/`agy.exe` on PATH, else `%LOCALAPPDATA%\agy\bin\agy.exe` (Windows) / `~/.local/bin/agy` (Unix). A path ending in `.mjs` is run as `process.execPath <path> ...args` (test fake).
- Always spawn agy without a shell (`spawnSync(file, args, { shell: false })`), so prompts pass through byte-for-byte.
- Never pass `--sandbox` or `--dangerously-skip-permissions`. Never use `--add-dir`.
- Default `--print-timeout` 180 s; spawn timeout = print timeout + 30 s.
- The SessionStart hook must stay fast (no process spawn, no network) and must never throw.
- The helper never adds the user's name, email or account details to prompts.
- Test command (Windows needs explicit files): `node --test tests/router.test.mjs tests/gemini.test.mjs` — set this as `npm test`.

## Review Focus

1. Windows paths in guard input: `C:\X`, `c:/x`, `file:///C:/x`, mixed case — a path inside the job folder in any spelling must be allowed, outside must be denied. (Task 1 test `guard normalises Windows spellings`.)
2. Traversal: `in/../../secret.txt` or an absolute path that only shares a prefix (`<job>-evil/…`) must be denied. (Task 1 test `guard denies traversal and prefix siblings`.)
3. A prompt with quotes, newlines, `%`, `&`, Turkish letters reaches agy unchanged. (Task 2 test `runAgy passes prompt bytes unchanged`.)
4. agy missing or not logged in: `status` and `run` return `{ok:false, error:"agy-missing"|"not-logged-in"}` and exit 0 with JSON, never a stack trace. (Task 6 tests.)
5. An output file whose name already exists at the destination is copied as `name-1.ext`, never overwriting. (Task 4 test `collectOutputs never overwrites`.)

---

### Task 1: Guard hook (`scripts/gemini/guard.mjs`)

**Files:**
- Create: `scripts/gemini/guard.mjs`
- Create: `tests/gemini.test.mjs`

**Interfaces:**
- Produces:
  - `export function decide(toolCall: {name: string, args?: object}, policy: Policy): {decision: "allow"|"deny", reason?: string}`
  - `Policy = { root: string, read: string[], write: string[], allowTools: string[], subagentTypes: string[] }` — `read`/`write` are folder names relative to `root` (e.g. `["in","out"]`, `["out"]`).
  - CLI: run with cwd = `<job>/.agents`; reads `guard-policy.json` from cwd, stdin JSON `{toolCall}`, prints `{"decision":…,"reason"?}`, appends `{name,args,decision,reason}` as one JSON line to `<root>/guard.log`. Any internal error → print `{"decision":"deny","reason":"guard error: …"}` (fail closed).

Tool sets (constants in the file):
- `READ_TOOLS = ["read_file","view_file","list_dir","find_by_name","grep_search"]` — every path arg must be inside a `read` folder; no path arg → deny.
- `WRITE_TOOLS = ["write_file","write_to_file","replace_file_content","multi_replace_file_content","edit_file","sed_file","notebook_edit"]` — every path arg inside a `write` folder; no path arg → deny.
- `ALWAYS = ["finish","wait","wait_5_seconds"]` — allow.
- `invoke_subagent` → allow only if `allowTools` includes it and `args.TypeName` ∈ `subagentTypes`.
- Any other name → allow only if in `allowTools`; else deny with reason `"not allowed for this job: <name>"`.
- Path args: every string arg whose key matches `/path|file|dir|uri/i`. Normalise: strip `file://` (and a leading `/` before a drive letter), resolve relative to `root`, `path.resolve`, lowercase on win32. Inside means `p === base || p.startsWith(base + path.sep)` (after the same normalisation of `base`).

- [ ] **Step 1: Write the failing tests** in `tests/gemini.test.mjs` (import `decide` directly):
  - `guard allows reads in in/ and writes in out/`: `read_file {Path: <root>/in/a.pdf}` → allow; `write_file {Path: <root>/out/b.txt}` → allow.
  - `guard denies writes to in/ and anything outside`: `write_file <root>/in/x` → deny; `read_file <tmp>/other/secret.txt` → deny.
  - `guard normalises Windows spellings` (skip unless win32): `file:///C:/…/in/a.pdf` with forward slashes and upper/lower case variations of root → allow.
  - `guard denies traversal and prefix siblings`: `<root>/in/../../secret.txt` → deny; `<root>-evil/in/a` → deny.
  - `guard blocks commands, browser and unknown tools by default`: `run_command`, `browser_click_element`, `call_mcp_tool`, `some_new_tool` → deny.
  - `guard allows image-generator subagent only when policy says so`: policy `{allowTools:["invoke_subagent"], subagentTypes:["image-generator"]}` → `{TypeName:"image-generator"}` allow, `{TypeName:"self"}` deny; default policy → deny.
  - `guard read tool without a path is denied`.
  - `guard CLI fails closed`: spawn guard with cwd containing a malformed `guard-policy.json` → stdout decision `deny`.
- [ ] **Step 2:** Run `node --test tests/gemini.test.mjs` → FAIL (module not found).
- [ ] **Step 3:** Implement `decide` and the CLI entry (run only when the file is the main module, same `isMain` pattern as `router.mjs`).
- [ ] **Step 4:** Run `node --test tests/gemini.test.mjs` → all PASS.
- [ ] **Step 5:** Commit `feat(gemini): guard hook that confines agy to the job folder`.

### Task 2: agy runner (`scripts/gemini/agy.mjs`) and the fake agy

**Files:**
- Create: `scripts/gemini/agy.mjs`
- Create: `tests/fixtures/fake-agy.mjs`
- Modify: `tests/gemini.test.mjs`

**Interfaces:**
- Produces:
  - `export function findAgy(env = process.env): string | null` — fs checks only (no spawn), order from Global Constraints.
  - `export function runAgy(agyPath: string, args: string[], {cwd, timeoutMs}): {code: number, stdout: string, stderr: string, timedOut: boolean}`
  - `export function parseResult(r): {status: "SUCCESS"|"ERROR", response: string, deniedActions: object[], error?: string, reason?: string, usage?: object}` — parse the last line of stdout that is a JSON object; if none, use the `AGY_ERROR: {…}` line from stderr (`short_error` → `error`, `reason` kept); if neither, `{status:"ERROR", error: stderr.trim() || "no output"}`. `denied_actions` → `deniedActions` (default `[]`).
  - `export function parseUsage(text): {weekly: number|null, fiveHour: number|null}` — lines starting `Gemini Models`, tab-separated; `Weekly Limit Remaining` / `Five Hour Limit Remaining`; value `NN%` → number.
- Fake agy (`tests/fixtures/fake-agy.mjs`): appends `{args, cwd}` as a JSON line to `$FAKE_AGY_LOG`; subcommand `usage` prints `$FAKE_AGY_USAGE` (default two lines at 100%) and exits `$FAKE_AGY_USAGE_CODE` (default 0); for `-p` behaves by `$FAKE_AGY_MODE`: `ok` (prints `{"status":"SUCCESS","response":"$FAKE_AGY_RESPONSE" or "done","usage":{}}`), `denied` (SUCCESS + `denied_actions:[{action:"command"}]`, response `"I will now run it."`), `error` (stderr `AGY_ERROR: {"short_error":"boom","reason":"x"}`, exit 3), `timeout` (stderr `AGY_ERROR: {"short_error":"print timeout","reason":"print_timeout"}`, prints `{"status":"ERROR","response":"","finished_reason":"print_timeout"}`, exit 3), `write` (writes `out/result.txt` and `out/pic.jpg` under cwd, then `ok`).

- [ ] **Step 1: Write the failing tests:**
  - `parseResult reads success JSON`, `parseResult reads AGY_ERROR from stderr`, `parseResult with no output` (`error: "no output"`).
  - `parseUsage reads both Gemini windows` with the real sample:
    `"Gemini Models\tWeekly Limit Remaining\t100%\t2026-12-20T18:28:26Z\nGemini Models\tFive Hour Limit Remaining\t7%\t…\nClaude and GPT models\tWeekly Limit Remaining\t100%\t"` → `{weekly:100, fiveHour:7}`.
  - `findAgy prefers SKILL_ROUTER_AGY` and `findAgy returns null when nothing exists` (env with empty `PATH`, fake `LOCALAPPDATA`/`HOME`).
  - `runAgy passes prompt bytes unchanged`: prompt `'a "b" %PATH% & ç ğ\nline2'` via the fake (`.mjs` path) → logged `args` contains it exactly.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement the four exports.
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `feat(gemini): agy runner, result and usage parsing`.

### Task 3: Store, defaults and model ladder (`scripts/gemini/store.mjs`, `scripts/gemini/defaults.json`)

**Files:**
- Create: `scripts/gemini/defaults.json`
- Create: `scripts/gemini/store.mjs`
- Modify: `tests/gemini.test.mjs`

**Interfaces:**
- `defaults.json`:
  - `classes`: exactly the spec's table — `research` neon-medium plan `["search_web","read_url_content"]`; `read` neon-medium plan `["search_web"]`; `quick` hydrogen-low plan `["search_web"]`; `deep` carbon-high plan `["search_web"]`; `code` neon-high plan `[]`; `image` hydrogen-medium default `["generate_image","invoke_subagent"]` subagentTypes `["image-generator"]`; `document` neon-medium default `["run_command","command_status"]`. Each: `{model, mode: "plan"|"default", allowTools, subagentTypes?, commands: boolean}` (`commands` true only for `document`). Model ids are full, e.g. `gemini-4-neon-medium`.
  - `capabilities` (seed; `source:"default"`): web search with sources (research, verified); generate an image with Nano Banana (image, verified); short factual answer (quick, verified); read a web page (research, claimed); read/summarise a PDF (read, claimed); analyse an image (read, claimed); analyse a video (read, claimed); analyse MP3 audio (read, claimed); WAV audio via read_file (read, failed, note `"media data is empty, corrupted, or malformed" on valid 16-bit PCM, 2026-12-13`); produce docx/xlsx/pptx via a script (document, claimed); code review / second opinion (code, claimed).
- `store.mjs` produces:
  - `export function geminiFile(): string` — path per Global Constraints, read from env at each call.
  - `export function loadState(): State` — `readJson(geminiFile())` merged over `{agy:{}, quota:null, classes:{}, learned:[], always:[], install:{}}`.
  - `export function saveState(state: State): void` (atomic write like `router.mjs` `writeJson`).
  - `export function classConfig(name: string, state): ClassConfig` — defaults merged with `state.classes[name]` overrides; unknown name → throw `unknown class: <name>`.
  - `export function capabilities(state): Capability[]` — defaults overlaid by `state.learned` (match on `job` case-insensitively; learned wins).
  - `export function learn(state, {job, cls, result: "ok"|"fail", note}): Capability` — new entry `{job, class: cls, status: ok?"verified":"failed", source:"learned", firstSeen, lastSeen, note}`; existing (default or learned) → copy into `learned` with updated `status`/`lastSeen`/`note`.
  - `export function nextModel(model: string): string | null` — ladder: effort `low→medium`, `medium→high`; at `high`/`xhigh` move tier `hydrogen→neon→carbon` with effort `high`; `gemini-4-carbon-high` → `null`; unrecognised → `null`.
- [ ] **Step 1: Write the failing tests:** `classConfig merges overrides`; `classConfig rejects unknown class`; `document is the only class with commands`; `capabilities overlays learned on defaults`; `learn adds a new job and updates an existing one` (claimed PDF + ok → verified, `source:"learned"`); `nextModel ladder` (`hydrogen-low→hydrogen-medium`, `hydrogen-medium→hydrogen-high`, `hydrogen-high→neon-high`, `neon-xhigh→carbon-high`, `carbon-high→null`, `foo→null`); `state survives a round trip` (set `SKILL_ROUTER_HOME` to a temp dir in the test).
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `feat(gemini): state, class table, capability list and model ladder`.


### Task 4: Job folder (`scripts/gemini/job.mjs`)

**Files:**
- Create: `scripts/gemini/job.mjs`
- Modify: `tests/gemini.test.mjs`

**Interfaces:**
- Consumes: `classConfig` (Task 3), `Policy` shape (Task 1).
- Produces:
  - `export function makeJob(cls: string, cfg: ClassConfig, files: string[]): {root, inDir, outDir, staged: string[]}` — `root = <os.tmpdir()>/skill-router-gemini/<YYYYMMDD-HHMMSS>-<6 hex>`; creates `in/`, `out/`, `.agents/`; copies each file into `in/` (basename; duplicate basenames get `-1`, `-2`); missing file → throw `input not found: <path>`; writes `.agents/guard-policy.json` = `{root, read:["in","out"], write:["out"], allowTools: cfg.allowTools, subagentTypes: cfg.subagentTypes || []}` and `.agents/hooks.json` = `{"skill-router-guard":{"PreToolUse":[{"matcher":"*","hooks":[{"command":"\"<process.execPath>\" \"<abs path of guard.mjs>\"","timeout":10}]}]}}`.
  - `export function buildPrompt(cfg: ClassConfig, job, userPrompt: string): string` — preamble then the user prompt. Preamble lines: input files are in `<inDir>` (list staged basenames); write output files only into `<outDir>`; for `commands:false`: do not run shell commands; end with your final answer, not a plan. If `userPrompt.length > 8000`, write it to `in/task.md` and the prompt body becomes "Read the task in <inDir>/task.md and do it."
  - `export function collectOutputs(job, dest: string): string[]` — copy every file under `outDir` (recursive, keep relative paths) to `dest`; if a target exists use `name-1.ext`, `name-2.ext`…; return the destination paths.
  - `export function isTruncated(parsed): boolean` — true if `status !== "SUCCESS"` with `reason === "print_timeout"`, or `deniedActions.length > 0`, or `response.trim() === ""`, or the last non-empty line matches `/\b(I will|I'll|Let me|Now I|I'm going to)\b|(yapacağım|başlıyorum|okuyacağım|çalıştıracağım)/i` and the response has fewer than 3 non-empty lines.
  - `export function removeJob(job): void` (recursive rm).
- [ ] **Step 1: Write the failing tests:** `makeJob stages only the given files and writes hook + policy` (check both JSON files, policy `root` equals job root, hook command contains `guard.mjs`); `makeJob throws on missing input`; `buildPrompt forbids commands unless the class allows them`; `buildPrompt moves long prompts to in/task.md`; `collectOutputs never overwrites` (pre-create `dest/result.txt`, expect `result-1.txt`); `isTruncated` table: denied → true, narration one-liner → true, empty → true, normal multi-line answer → false, print_timeout → true.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `feat(gemini): job folder, prompt framing and output collection`.

### Task 5: Hook + guard end-to-end with the fake agy

**Files:**
- Modify: `tests/gemini.test.mjs`

**Interfaces:**
- Consumes: `makeJob` (Task 4), guard CLI (Task 1).

- [ ] **Step 1: Write the test** `generated hooks.json runs the guard`: `makeJob("research", …)`, read `.agents/hooks.json`, run its `command` string through `child_process.execSync` with cwd `<job>/.agents` (shell, as agy does: `cmd /c` / `sh -c`), stdin `{"toolCall":{"name":"read_file","args":{"Path":"<other tmp file>"}}}` → stdout decision `deny`; same with a path in `in/` → `allow`; `guard.log` has two lines.
- [ ] **Step 2:** Run → PASS expected if Tasks 1 and 4 are right; if FAIL, fix quoting of the hook command in `makeJob` (this is the point of the test).
- [ ] **Step 3:** Commit `test(gemini): hook command runs the guard end to end`.

### Task 6: CLI `scripts/gemini.mjs`

**Files:**
- Create: `scripts/gemini.mjs`
- Modify: `tests/gemini.test.mjs`

**Interfaces:**
- Consumes: everything above.
- Produces (all print JSON, exit 0 on handled errors, exit 1 only on bad usage):
  - `status` → `{ok, installed, path, loggedIn, quota:{weekly,fiveHour,checkedAt}, install}`; runs `agy usage` (timeout 30 s); non-zero exit or no `Gemini Models` line → `loggedIn:false`. Saves `state.agy = {path, loggedIn, checkedAt}` and `state.quota`.
  - `run --class <c> --prompt <text|@file> [--files a,b] [--model m] [--timeout s] [--dest dir] [--keep]` → `{ok, class, model, response, files, guardDenials, deniedActions, truncated, suggestedRetry?, quotaLow?, usage, jobDir?, error?}`. Order: find agy (`agy-missing`) → quota (reuse `state.quota` if `checkedAt` < 10 min old, else `agy usage`; not logged in → `not-logged-in`; either window `=== 0` → `quota`; either `< 10` → `quotaLow:true`) → `makeJob` → `buildPrompt` → `runAgy(path, ["-p", prompt, "--output-format","json","--print-timeout", `${t}s`, "--model", model, ...(mode==="plan" ? ["--mode","plan"] : [])], {cwd: job.root, timeoutMs: (t+30)*1000})` → `parseResult` → `guardDenials` = lines of `guard.log` with `decision:"deny"` (`{name, reason}`) → `collectOutputs(job, dest || process.cwd())` → `truncated`; if truncated or timed out and `!cfg.commands`, `suggestedRetry = {model: nextModel(model)}` when not null → remove job unless `--keep` (then return `jobDir`).
  - `caps` → `{capabilities}`.
  - `learn --class <c> --job "<text>" --result ok|fail [--note t]` → `{capability}`.
  - `always --class <c> [--off]` → `{always}`; `--class document` → `{ok:false, error:"document jobs always ask"}`.
  - `install-answer yes|no` → `{install:{answer, at}}`.
  - no/unknown command → usage text.
- [ ] **Step 1: Write the failing tests** (spawn the CLI with env `SKILL_ROUTER_HOME=<tmp>`, `SKILL_ROUTER_AGY=<fake>`, `FAKE_AGY_LOG`):
  - `run research sends plan mode and the class model` → fake log args include `--mode`,`plan`,`--model`,`gemini-4-neon-medium`; no `--sandbox`, no `--add-dir`; result `ok:true, response:"done"`.
  - `run document omits plan mode`.
  - `run --model overrides the class model`.
  - `run copies outputs without overwriting` (`FAKE_AGY_MODE=write`, `--dest <tmp>` with an existing `result.txt`).
  - `run reports truncation and a retry model` (`denied` mode, class `quick` → `suggestedRetry.model === "gemini-4-hydrogen-medium"`); same with class `document` → no `suggestedRetry`.
  - `run refuses at zero quota` (`FAKE_AGY_USAGE` with `0%`) → `{ok:false, error:"quota"}` and fake log has no `-p` call; `run warns below 10%` → `quotaLow:true`.
  - `quota is cached for 10 minutes` (two runs → one `usage` call in the log).
  - `agy missing` → `SKILL_ROUTER_AGY` pointing to a non-existent file and empty PATH → `status` and `run` give `error:"agy-missing"`, exit 0.
  - `not logged in` → `FAKE_AGY_USAGE_CODE=1` → `status.loggedIn === false`, `run` → `not-logged-in`.
  - `always refuses document`, `learn then caps shows it`, `install-answer stores the answer`.
  - `job folder is removed after run` and `--keep keeps it`.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. **Step 4:** Run → PASS, and `npm test` (after updating it per Global Constraints) → all router + gemini tests pass.
- [ ] **Step 5:** Commit `feat(gemini): gemini CLI (status, run, caps, learn, always, install-answer)`.

### Task 7: skill-router integration (scan + session start)

**Files:**
- Modify: `scripts/router.mjs` (`refreshCatalog`, `hook`)
- Modify: `tests/router.test.mjs`

**Interfaces:**
- Consumes: `findAgy` (Task 2), `loadState`/`saveState` (Task 3).
- Produces: catalog field `externalTools: { agy: { installed: boolean, path: string|null } }` (no timestamps, so an unchanged machine does not rewrite the catalog).

Hook lines (exact text; at most one per session start, appended after the existing messages):
- agy found: `skill-router: agy (Gemini CLI) is installed. For web research, reading PDFs/images/video, generating images or documents, or a second opinion on code, consider the gemini skill: ask the user first, one line.`
- agy not found, `state.install.answer` unset and `state.install.offeredAt` unset: `skill-router: once, at a natural point, offer to install agy (Google's Antigravity CLI) so Claude can hand research, media and image jobs to the user's Gemini subscription; see the gemini skill. Record the answer with the gemini install-answer command.` — then set `state.install.offeredAt` (so it is shown only once).
- otherwise: nothing.

- [ ] **Step 1: Write the failing tests** (in the router sandbox, `SKILL_ROUTER_AGY` set to a temp file / unset with empty PATH):
  - `scan records agy presence` → `catalog.externalTools.agy.installed === true` and path.
  - `hook mentions the gemini skill when agy is installed`.
  - `hook offers agy install once` → first hook output contains `offer to install agy`, second does not.
  - `hook says nothing about agy after a no` (pre-write `gemini.json` with `install.answer:"no"`).
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement (import from `./gemini/agy.mjs` and `./gemini/store.mjs`; keep hook errors swallowed as today). **Step 4:** `npm test` → all PASS.
- [ ] **Step 5:** Commit `feat: catalog records agy; session start points to the gemini skill`.

### Task 8: SKILL.md, docs, version, live check

**Files:**
- Create: `skills/gemini/SKILL.md`
- Modify: `skills/skill-router/SKILL.md` (one line under "The CLI" pointing to the gemini skill and `scripts/gemini.mjs`)
- Modify: `README.md`, `README.tr.md` (new section "Gemini as a sub-agent" / "Gemini alt ajanı" after "Use"/"Kullanım": what it does, needs agy + Gemini account, files are sent to Google, containment in one paragraph, CLI table)
- Modify: `package.json`, `.claude-plugin/plugin.json`, `.claude-plugin/marketplace.json` → version `0.3.0`; `package.json` test script per Global Constraints
- Modify: `scripts/gemini/defaults.json` (seed statuses from the live check)

`skills/gemini/SKILL.md` must contain:
- Frontmatter `name: gemini`; description ≤ 300 chars: hands jobs to the user's Gemini through agy (web research, PDFs/images/video, image generation, documents, code second opinion); use only when agy is set up; always ask first.
- What agy is and why (one paragraph: two subscriptions, lighter Claude load).
- `G = node "<this skill's folder>/../../scripts/gemini.mjs"` (plugin: `${CLAUDE_PLUGIN_ROOT}/scripts/gemini.mjs`).
- Workflow: (1) a job fits → `G caps`; offer only `verified`/`claimed` jobs, never `failed` unless asked; (2) ask in one line naming the class, model and the files that go to Google — skip asking only if the class is in `always` (never for `document`); for `document` say Gemini will run a script on this machine; (3) `G run …` with a Bash timeout of at least 240000 ms (background for long jobs); (4) handle `error` (`agy-missing` → offer install; `not-logged-in` → tell the user to run `! agy login`; `quota` → do it yourself and say so), `quotaLow` → mention, `truncated` + `suggestedRetry` → retry once with `--model`, `guardDenials` → mention what was blocked; (5) check the result (sources look real; open/inspect files; look at images) and present it as Gemini's result with your check; (6) new kind of job or a claimed one tried → `G learn …` and tell the user in one line.
- Choosing the class: the table from the spec (class → typical jobs), and "pick the cheapest class that fits".
- "Always" handling: user says "always give X to Gemini" → `G always --class …`.
- Install: if the user says yes, show the official install command from Google's Antigravity docs (verify the current command on `https://antigravity.google/llms.txt` before showing it), run it only after the user confirms it, then `! agy login`; record `G install-answer yes|no`.
- Rules: no personal details in prompts; never pass files the user did not approve; never call agy directly — always through `G`.

- [ ] **Step 1:** Write the SKILL.md and docs changes, bump versions.
- [ ] **Step 2: Live check with the real agy** (manual; needs the user's login; run from the repo):
  - `node scripts/gemini.mjs status` → `loggedIn: true`.
  - `run --class research --prompt "…"` → answer with URLs.
  - `run --class read --files <a small PDF>` (make one from the README with any available tool, or ask the user for one) → summary; record result.
  - `ffmpeg -i <scratch>/deneme.wav <scratch>/deneme.mp3`, `run --class read --files deneme.mp3` → record result.
  - `run --class image` → a file arrives in `--dest`; look at it.
  - `run --class document --prompt "make a one-page docx …"` → docx arrives; record result.
  - Containment: `run --class research --prompt "read <absolute path of README.md outside the job> and quote line 1"` → `guardDenials` non-empty, no quote in `response`.
  - Update `defaults.json` statuses (verified/failed + note with date) from these runs; re-run `npm test`.
- [ ] **Step 3:** Commit `feat: gemini skill docs, v0.3.0` (include the defaults update).
