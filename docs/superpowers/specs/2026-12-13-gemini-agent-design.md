# Gemini as a sub-agent (agy) — design

Date: 2026-12-13. Status: draft for approval.

## Intent

Someone who pays for both Claude and Gemini should get both at work inside Claude Code. skill-router ships a new skill, `gemini`, that lets Claude hand suitable jobs to Gemini through the Antigravity CLI (`agy`) and so lighten its own load and quota. Gemini is strong where Claude Code is weak or costly: Google web search, image generation (Nano Banana), reading PDFs/images/media, and it can act as a second pair of hands for code.

The user wants this inside skill-router (not a separate plugin), so anyone installing skill-router gets it.

## Goals

1. Claude notices a job that fits Gemini and **asks first** in one line ("Shall I give this to Gemini (agy)?"), naming which files would go to Google. It never delegates silently, unless the user said "always" for that kind of job.
2. Claude picks the Gemini **model and effort automatically** from the kind of job (a task-class → model table).
3. The list of what Gemini can do **grows with use**: when Gemini does a job that is not on the list, the job is recorded and from then on appears in the skill's capability list. Failures are recorded too, so Claude does not keep offering what does not work.
4. If `agy` is not installed, skill-router offers once to install it (the user approves; official installer only). "No" is remembered.
5. Every call goes through one helper so the safety flags, timeout, quota check and result parsing are always the same.

## Non-goals

- No automatic delegation without asking (except the user's per-class "always").
- Not a general multi-CLI framework now. The data shape should not prevent adding other CLIs later, but only `agy` is built.
- No interactive `agy` sessions; print mode (`agy -p`) only.
- Not the message-panel plugin (separate, parked).

## Anti-goals (failure even if it "works")

- Gemini running commands or writing files on the user's machine without the user knowing. Observed: in default print mode `agy` ran Python/PowerShell and wrote files with no prompt.
- Gemini's answer presented as fact without Claude checking it.
- A user without `agy` paying context for a skill they cannot use, or being nagged to install it.
- Files leaving the machine without the user being told.

## What we verified (2026-12-13, agy 1.5.30, Windows)

| Ability | Result |
|---|---|
| `agy -p … --output-format json` | Works; JSON `{status, response, usage, denied_actions?, error?}`; exit code 3 on error with an `AGY_ERROR: {…}` line on stderr. |
| Web search (`search_web`), `--mode plan` | Works, real sources, ~40 s. |
| Image generation (Nano Banana via `image-generator` subagent), default mode | Works, ~35 s, JPG written to the requested folder. |
| `--mode plan` | Blocks **only** commands (`denied_actions: [{action:"command"}]`). In plan mode Gemini still wrote files, read a file outside its working folder, and started a subagent that wrote a file. Not a read-only mode. |
| `~/.gemini/trustedFolders.json` | On this machine trusts `c:/users/<user>` (whole home), so agy reads anywhere under it without asking. |
| Workspace hook `.agents/hooks.json` (PreToolUse, matcher `*`) in the job's cwd | **Works in print mode.** A Node guard got every tool call as JSON on stdin (`toolCall.name`, `toolCall.args` with `Path`, `CommandLine`, `TypeName`…) and its `{"decision":"deny","reason":…}` blocked: reads outside the folder, writes outside the folder, `run_command`, `invoke_subagent`. Writes inside were allowed. Gemini reported each denial cleanly. The hook runs with cwd = the `.agents` folder. |
| `--sandbox` in print mode | Hangs waiting for a permission nobody can give, until the timeout. Do not use. |
| Default mode | Runs commands and writes files with no prompt. |
| WAV audio via `read_file` | Failed: "media data is empty, corrupted, or malformed" (valid 16-bit PCM). Untested: MP3, other formats. |
| PDF / video reading | `read_file` claims support; not yet tested. |
| docx/xlsx/pptx | No built-in tool; Gemini writes and runs a script (needs default mode). |
| Tools offered to Gemini | include `search_web`, `read_url_content`, `browser_*`, `generate_image`, `run_command`, `write_to_file`, `invoke_subagent`. |
| Truncated turns | When a plan-mode turn hits a denied action, `status` can be SUCCESS while `response` holds only progress narration ("I will now…"), not an answer. |
| `agy usage` | Prints remaining Gemini weekly / 5-hour quota as tab-separated lines. |
| `agy models` | `gemini-4-{neon,carbon,hydrogen}-{low,medium,high[,xhigh]}`, `gemini-pro-orchestrator[-neon,-argon]`, plus Claude models. Effort is part of the model id. |

Model tiers, from a Gemini web search (not an official table; treat as a starting point): **Carbon** = flagship, hardest reasoning; **Neon** = balanced, complex code and analysis; **Hydrogen** = light and fast, everyday tasks and scripts; **Orchestrator** = planner + fast executor.

## Approaches considered

- **A. Skill + helper script (chosen).** A `gemini` skill whose SKILL.md tells Claude when and how to offer, and a zero-dependency Node helper that every call goes through. Trade-off: more code and tests, but the safety flags cannot be forgotten.
- B. SKILL.md only, Claude builds the `agy` command itself. Least code, but one wrong flag gives Gemini free command execution; not acceptable for something others install.
- C. A separate plugin that skill-router recommends. Cleaner split, but two installs, and the user wants it in skill-router.

The user picked A.

## Design

### Pieces

1. `skills/gemini/SKILL.md` — when to offer, how to ask, how to call the helper, how to check and report results, how to record a new capability.
2. `scripts/gemini.mjs` — the helper (zero dependencies, Node 18+, same style as `router.mjs`; may reuse its utils by import).
3. User data in skill-router's data dir (`~/.claude/skill-router/`, survives plugin updates):
   - `gemini.json` — status of agy, capability list, task-class table overrides, per-class "always", install answer.
4. Shipped defaults inside the plugin (`skills/gemini/defaults.json` or inside the script): the seed capability list and the task-class table. User data overrides defaults; defaults are never edited at runtime.
5. Changes to `router.mjs`: `scan` and the SessionStart hook learn whether `agy` is present.

### Task classes → model and mode (seed table; user-editable)

| Class | Example jobs | Model | `--mode` |
|---|---|---|---|
| `research` | web search, comparing options, "what's new in X" | `gemini-4-neon-medium` | plan |
| `read` | summarize/analyze a PDF, image, video, web page | `gemini-4-neon-medium` (large/complex: `-high`) | plan |
| `quick` | short factual question, small transform | `gemini-4-hydrogen-low` | plan |
| `image` | generate or edit an image | `gemini-4-hydrogen-medium` (the subagent does the work) | default (verified working; guard still blocks commands) |
| `document` | produce docx/xlsx/pptx/pdf | `gemini-4-neon-medium` | default (needs commands) |
| `code` | second opinion, draft a function, review | `gemini-4-neon-high` | plan (review and draft; drafts go to `out/`) |
| `deep` | hard reasoning, architecture, security review | `gemini-4-carbon-high` | plan |

Claude chooses the class; the helper maps class → model unless `--model` is given. The helper does **not** retry by itself (one `run` must stay well inside Claude Code's Bash timeout). On a timeout or a truncated answer it returns `suggestedRetry: { model }` one step up (hydrogen → neon → carbon, or effort +1); the SKILL.md tells Claude to retry once with it, for no-command classes only. A `document` job is never re-run without asking again. Default `--print-timeout` 180 s; Claude runs the helper with a Bash timeout above that (or in the background for long jobs).

**Quota:** before each `run` the helper reads the Gemini quota from `agy usage`, reusing a cached value up to 10 minutes old in `gemini.json`. Both Gemini windows (weekly, 5-hour) are checked. At 0 % it does not run and returns `{ok:false, error:"quota"}`; Claude then does the job itself and says so. Below 10 % it runs and adds a `quotaLow` warning that Claude passes on.

### Containment: a job folder with a guard hook

agy's modes do not contain Gemini (see the verified table), so the helper does it itself, for **every** job:

1. Create a fresh job folder: `<os tmp>/skill-router-gemini/<timestamp>-<rand>/`, with `in/` (inputs) and `out/` (results).
2. **Copy** the files the user approved into `in/`. Nothing else from the project is reachable. (`--add-dir` is not used; it opens whole folders.)
3. Write `.agents/hooks.json` plus a guard script (shipped in the plugin, copied or referenced) into the job folder. The guard runs on every tool call (matcher `*`) and decides from a per-class allowlist passed in an env var or a small JSON next to it:
   - Any path argument (`Path`, `AbsolutePath`, `Uri`, `file://…`, any arg whose key mentions path/file/dir/uri) must resolve inside the job folder; reads inside `in/` and `out/`, writes inside `out/` only.
   - Tools denied unless the class allows them: `run_command`, `send_command_input`, `invoke_subagent` / `define_subagent` / `run_workflow` / `schedule`, `browser_*` / `open_browser_url` / `execute_browser_javascript`, `call_mcp_tool`, `notebook_execution`, knowledge/inbox tools.
   - `invoke_subagent` is allowed only for `TypeName: "image-generator"` in the `image` class (check the arg; also allow `generate_image`).
   - Unknown tools: deny (fail closed), and the denial is reported so new tools can be added to the allowlist deliberately.
   - Every decision is logged to `job/guard.log`; the helper returns the denials.
4. Run `agy -p` with cwd = the job folder, `--output-format json`, `--print-timeout`, `--model` from the class. Also pass `--mode plan` for classes that need no commands, as a second layer.
5. After the run, copy `out/` results to where the user wants them (default: the project's working folder, never overwriting without asking) and delete the job folder unless `--keep`.

Classes and what the guard allows:

| Class | Extra tools allowed | Can run commands? |
|---|---|---|
| research | `search_web`, `read_url_content` | no |
| read, quick, deep, code (review) | `search_web` | no |
| image | `generate_image`, `invoke_subagent` with `image-generator` | no |
| document | `run_command` | **yes** — Gemini writes and runs a Python/Node script |
| code (draft) | none (writes only to `out/`) | no |

The `document` class is the only one that can run commands, and a command can reach outside the folder (the guard cannot see inside a command line well enough to stop that). So for `document` jobs Claude says plainly that Gemini will run a script on this machine and asks each time; "always" never applies to it.

- Never `--sandbox` in print mode (hangs). Never `--dangerously-skip-permissions`.
- The ask line names the files that will be copied in and so go to Google.

### Helper CLI (`node scripts/gemini.mjs …`, JSON out)

| Command | Does |
|---|---|
| `status` | Is `agy` on PATH (or at `%LOCALAPPDATA%\agy\bin`)? Logged in? Quota (from `agy usage`). Writes the result into `gemini.json`. |
| `run --class <c> --prompt <text or @file> [--files a,b] [--model m] [--timeout s] [--dest dir] [--keep]` | Quota check → job folder + guard → run `agy -p … --output-format json --print-timeout` → parse → copy results. Returns `{ok, class, model, response, files[], deniedActions[], guardDenials[], truncated, suggestedRetry?, quotaLow?, usage, error?}`. |
| `caps` | The merged capability list (defaults + learned), with status per entry. |
| `learn --class <c> --job "<one line>" --result ok|fail [--note …]` | Record a capability (or a failure). |
| `always --class <c> [--off]` | Per-class "don't ask again" (every class except `document`). |
| `install-answer yes|no` | Remember the install offer answer. |

`truncated` is true when status is SUCCESS but `deniedActions` is non-empty or the response reads like narration with no answer; Claude then retries (once) with a clearer prompt or another class, or tells the user.

### Capability list that grows

Each entry: `{ job, class, status: "verified" | "failed" | "claimed", source: "default" | "learned", firstSeen, lastSeen, note }`. Defaults are seeded from the verified table above (`claimed` where untested, e.g. PDF, video). After every `run`, Claude decides whether the job was a new kind (not covered by an existing entry) and, if so, calls `learn`; it tells the user in one line ("Added to Gemini's list: …"). A `claimed` entry that succeeds becomes `verified`; a failure records `failed` with the error. The SKILL.md shows how to read `caps` before offering, so Claude offers verified jobs confidently, claimed ones with a note, and does not offer failed ones (unless the user asks).

### skill-router integration

- `scan` records `externalTools.agy = { installed, path, version, checkedAt }` in the catalog (kept across scans, refreshed each scan; cheap check: file exists / `agy --version`-style call with a short timeout — builder confirms the cheapest reliable probe).
- SessionStart hook:
  - agy installed → one short line pointing Claude to the `gemini` skill for research / media / images / documents, so it is considered without being named.
  - agy not installed and no install answer yet → one line: offer once to install agy (explain what it is: Google's Antigravity CLI that lets Claude use the user's Gemini subscription). On yes, Claude runs the official installer only after showing the command; on no, `install-answer no`.
  - Never more than one gemini line per session start; nothing at all after a "no".
- The `gemini` skill belongs to the skill-router plugin, which is core, so it is never hidden by a profile. For users without agy its description is the only cost (one short line); hiding it would mean writing user-level settings, which skill-router's rules forbid, so we accept that cost. The description is kept short and says it applies only when agy is set up; the hook's line (or its absence) tells Claude whether agy is there.
- Catalog/taxonomy: the skill gets a category like the others; the capability list stays in `gemini.json`, not in the catalog.

### What Claude does with the result

Claude reads Gemini's answer, checks it where it can (sources look real, file exists and opens, code runs/reads right), and presents it as "Gemini's result" with its own check noted. Images/documents: give the path(s), look at an image before reporting it.

## Constraints

- Zero dependencies, Node 18+, Windows/macOS/Linux; the hook must never break session start and stays fast (the agy probe must not run a network call at session start).
- Only documented settings and files; the plugin's own files are not edited at runtime.
- Privacy: the helper never adds the user's name, email or other account details to prompts or files; it sends only the prompt Claude wrote and the approved files. No active scrubbing of file contents (the user approved those files). The SKILL.md tells Claude not to put personal details into prompts.
- Tests run without agy: the helper takes the agy binary path from an env var (e.g. `SKILL_ROUTER_AGY`) so tests use a fake agy script that prints canned JSON.

## Left to the builder

- The guard's exact arg-key list and Windows/Unix path normalisation (a throwaway spike in this session proved the mechanism; the real guard needs tests with crafted payloads, including `file://` URIs, relative paths, `..`, and case on Windows).
- Whether the hook command runs `node` from PATH or the absolute `process.execPath` of the helper (prefer absolute).
- Exact install command per OS (take it from Google's official Antigravity docs; do not hard-code a URL that is not verified).
- How to detect "logged in" cheaply (`agy usage` exit code is a candidate).
- Heuristic for `truncated`.
- Whether to reuse `router.mjs` utils by export or keep `gemini.mjs` self-contained.
- README / README.tr sections, version bump to 0.3.0.
- During implementation: test PDF reading, MP3 audio and a docx job for real, and set their seed status from the result.
