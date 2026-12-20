# Gemini Scene Work Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let Claude run multi-round jobs in which Gemini writes scene images and montage code, watches the rendered preview and corrects it, all inside the existing guard.

**Architecture:** A session is a kept job folder with a `session.json` in its root. A new module `scripts/gemini/session.mjs` owns that record, the guard fingerprint and the changed-output detection; `job.mjs` learns relative staging and secret refusal; `gemini.mjs` gains `--session`, `--continue`, `--base`, `sessions` and `end`. The loop itself is prose in SKILL.md.

**Tech Stack:** Node >= 18 ESM, `node:test`, no dependencies. Tests use the fake agy, except Task 5.

**Spec:** `docs/superpowers/specs/2026-12-20-gemini-scene-work-design.md`

## Global Constraints

- Everything in the Global Constraints of `2026-12-13-gemini-agent.md` still holds: zero dependencies, spawn without a shell, never `--sandbox`, `--dangerously-skip-permissions` or `--add-dir`.
- Class `scene`: model `gemini-4-neon-high`, default mode, tools as in `image`, no commands. Never plan mode.
- Outputs go only to `<dest>/round-N/`. The helper never writes over project files.
- Refused inputs, every class: `.env*`, `*.pem`, `*.key`, `id_rsa*`, `id_ed25519*` (case-insensitive base name). Error text: `secret file refused: <name>`.
- Handled errors are JSON with exit 0: `session-stale`, `session not found`, `secret file refused: ...`, `file outside --base: ...`.
- Existing classes behave exactly as before; no existing test is edited except for new imports.
- Full test run, three parts at once (Git Bash; must total all tests, 0 fail):
  `node --test tests/router.test.mjs & node --test --test-name-pattern="^guard" tests/gemini.test.mjs & node --test --test-skip-pattern="^guard" tests/gemini.test.mjs & node --test tests/session.test.mjs & wait`

## Review Focus

1. `end ../../something` or any id that is not a session id must delete nothing. (Task 2, `session ids cannot leave the jobs folder`.)
2. The plugin, Node or agy is updated between rounds: the next round must send nothing. (Task 2, `fingerprint changes`; Task 3, `stale session sends nothing`.)
3. A secret passed as the prompt (`--prompt @.env`) is refused like an input file. (Task 1.)
4. A round that changes nothing returns `files: []`, `roundDir: null` and creates no folder. (Task 3.)
5. Paths with spaces and Turkish letters survive `--base` and the round trip. (Task 1.)

---

### Task 1: Relative staging and secret refusal (`job.mjs`)

**Files:** Modify `scripts/gemini/job.mjs`, `scripts/gemini.mjs` (`run`: `--base`, prompt file check, error list); Test `tests/gemini.test.mjs`

**Interfaces - Produces:**
- `assertNotSecret(file: string): void` - throws `secret file refused: <basename>`
- `stageFiles(inDir: string, files: string[], { base?: string, replace?: boolean }): string[]` - returns absolute staged paths. Without `base`: base names through `freeName`, as today. With `base`: path relative to it, subfolders created, an existing copy overwritten. `replace` overwrites without `base` too. Throws `file outside --base: <file>`.
- `makeJob(cls, cfg, files, { guardPath, base })` - validates every file (exists, is a file, not secret, inside base) before creating the folder.
- `buildPrompt(cfg, job, userPrompt, { resumed = false } = {})` - lists files relative to `in/` with `/`. When `resumed`: `New or updated input files in in/: a, b.`, or `No new input files.`

- [ ] **Step 1: Write the failing tests**
  - `makeJob refuses secret files`: for `.env`, `.env.example`, `.ENV.local`, `a.pem`, `b.KEY`, `id_rsa`, `id_ed25519.pub` assert throws `/^Error: secret file refused: /` and that the jobs folder gained no entry; `environment.ts` and `keyboard.tsx` are accepted.
  - `stageFiles keeps paths relative to base`: files `src/a b/Şahne.tsx` and `src/index.ts` with base `<jobSrc>` land in `in/src/a b/Şahne.tsx` and `in/src/index.ts`; staging a changed `src/index.ts` again leaves one file with the new content.
  - `stageFiles rejects files outside base`: a sibling folder sharing the prefix (`<base>-evil/x`) throws `/file outside --base/`.
  - `buildPrompt names nested files and resumed rounds`: output contains `src/index.ts`; with `resumed: true` and nothing staged contains `No new input files.`
  - `cli refuses secrets as input and as prompt`: `--files .env` and `--prompt @.env` both give exit 0, `error: "secret file refused: .env"`, and no `-p` call in the fake log.
- [ ] **Step 2:** Run the gemini tests. Expected: the five new tests fail, all others pass.
- [ ] **Step 3:** Implement. `makeJob` calls `stageFiles`. In `run`, `--base` is resolved to an absolute path, and the caught-error pattern becomes `/^(input |secret file refused|file outside --base)/`.
- [ ] **Step 4:** Full test run. Expected: 0 fail.
- [ ] **Step 5:** Commit `feat(gemini): relative staging (--base) and secret file refusal`.

### Task 2: Session record (`session.mjs`)

**Files:** Create `scripts/gemini/session.mjs`, `tests/session.test.mjs`; Modify `scripts/gemini/job.mjs` (export `jobsDir(): string` and `GUARD`), `package.json` (add the test file to `npm test`)

**Interfaces - Produces:**
- `Session = { id, conversationId, class, model, round, dest, artifactDirs: string[], outHashes: Record<string,string>, fingerprint: string, createdAt, updatedAt }`. `id` is the job folder's base name and must match `/^\d{8}-\d{6}-[0-9a-f]{6}$/`.
- `fingerprint(root: string, agyPath: string): string` - sha256 over every file in `<root>/.agents`, the content of `GUARD`, whether `process.execPath` as written in the wrapper exists, and the agy file's size and mtimeMs. A missing file gives a different value, never a throw.
- `saveSession(root, session): void`; `loadSession(id): { session, job: { root, inDir, outDir, staged: [] } } | null` - null for a bad id, a missing folder or an unreadable record.
- `listSessions(): { id, class, round, dest, ageHours }[]`, newest first; folders without `session.json` are skipped.
- `endSession(id): boolean`
- `hashOutputs(outDir): Record<string,string>` - relative path with `/` to sha256; regular files only.
- `changedOutputs(outDir, before): { changed: string[], hashes }`

- [ ] **Step 1: Write the failing tests**
  - `session round trip`: make a job, save, load; deep-equal; listed once; `endSession` returns true and the folder is gone; a second `endSession` returns false.
  - `session ids cannot leave the jobs folder`: for `..`, `../../x`, an absolute path and an empty string, `loadSession` is null, `endSession` is false, and a marker file next to the jobs folder still exists.
  - `fingerprint changes`: stable over two calls; differs after editing `.agents/hooks.json`, after editing the policy, and after changing the agy file's mtime (use a copied fake agy).
  - `changedOutputs reports new and edited files only`: unchanged `a.txt`, edited `b/c.txt`, new `d.txt` gives `["b/c.txt","d.txt"]`.
- [ ] **Step 2:** `node --test tests/session.test.mjs`. Expected: fails, module not found.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Full test run. Expected: 0 fail.
- [ ] **Step 5:** Commit `feat(gemini): session record for multi-round jobs`.

### Task 3: Class `scene` and the CLI (`gemini.mjs`)

**Files:** Modify `scripts/gemini.mjs`, `scripts/gemini/defaults.json`, `scripts/gemini/agy.mjs` (`parseResult` also returns `conversationId` from `conversation_id`), `tests/fixtures/fake-agy.mjs`; Test `tests/session.test.mjs`

**Interfaces**
- Consumes: everything Tasks 1 and 2 produce.
- Produces, CLI:
  - `run --class scene --prompt p [--files] [--base] [--dest] [--session]`
  - `run --continue <id> --prompt p [--files] [--base] [--dest] [--timeout]`; `--class` and `--model` are ignored
  - `sessions` gives `{ sessions: [...] }`; `end <id>` gives `{ ok: true }` or `{ ok: false, error: "session not found" }`
- Scene results add `round`, `roundDir`, `images: { name, file }[]`, and `session` when one is kept.

Decisions:
- `defaults.json` class `scene` also has `"timeout": 540`; order is `--timeout`, then class timeout, then 180. New capability: `multi-round scene images and montage code`, class `scene`, status `claimed`.
- `--session` with another class: `error: "--session is only for class scene"`. `always --class scene` is refused like `document`: `scene jobs always ask`.
- `conversationId` = `parsed.conversationId`, else the base name of the first logged artifact folder (seen to be equal in the live check), so a timed-out round can be continued.
- Round folder: `<dest>/round-N`; if it exists, the next free name (`round-1-1`). Created only when there is something to put in it. Image `name` drops `/_\d{13}(?=\.\w+$)/`.
- Order for `--continue`: load, compare fingerprint, check quota, stage files (with `replace`), run with `--conversation <id>`, collect, save. Nothing is staged or sent if an earlier step fails.
- A continued round skips the 20 s SessionStart wait. **After** it, if `out/` changed but `guard.log` gained no line in this round, the guard did not run: return `guard-not-running`, collect nothing.
- A round that ends in an error or timeout still saves the session and collects what was written. `guard-not-running` never leaves a session that can be continued (no `session.json`).
- `guardDenials` covers this round's log lines only.

Fake agy: prints `conversation_id` from `FAKE_AGY_CONVERSATION` (default `conv-1`); with `--conversation` it does not fire SessionStart; mode `scene` fires a PreToolUse write and writes `out/src/Scene.tsx` with `FAKE_AGY_CONTENT`, plus `hero_1797755264467.jpg` in the artifact folder; `FAKE_AGY_NO_PRETOOL=1` writes without firing the hook.

- [ ] **Step 1: Write the failing tests.** Add a helper `cliIn(home, args, env)` that reuses one home, so rounds share state.
  - `scene runs outside plan mode with its own model and timeout`: no `--mode`; model `gemini-4-neon-high`; `--print-timeout 540s`.
  - `scene session runs two rounds`: round 1 gives `round: 1` and `round-1/src/Scene.tsx`; round 2 with other content calls agy with `--conversation conv-1` from the same cwd and gives `round-2/src/Scene.tsx`; round 1's copy is unchanged.
  - `images are reported by clean name`: `images[0].name === "hero.jpg"` and the file exists.
  - `a round without changes creates no folder`: `files: []`, `roundDir: null`.
  - `stale session sends nothing`: change the agy copy's mtime; `error: "session-stale"`; no new `-p` call; `in/` unchanged.
  - `unguarded later round is not collected`: `FAKE_AGY_NO_PRETOOL=1` gives `guard-not-running`, no `round-2`, and a third `--continue` gives `session not found`.
  - `a timed-out round can be continued`: mode `timeout`, then `--continue` succeeds.
  - `a scene run without --session leaves no job folder`.
  - `sessions and end`: listed, ended, then `--continue` gives `session not found`.
  - `--session and always are limited`: the two error texts above.
- [ ] **Step 2:** `node --test tests/session.test.mjs`. Expected: the new tests fail.
- [ ] **Step 3:** Implement. Split `run` into shared helpers rather than copying it; update `USAGE`.
- [ ] **Step 4:** Full test run. Expected: 0 fail.
- [ ] **Step 5:** Commit `feat(gemini): multi-round scene sessions`.

### Task 4: Documentation

**Files:** Modify `skills/gemini/SKILL.md`, `README.md`, `README.tr.md`, `docs/superpowers/specs/2026-12-20-gemini-scene-work-design.md`; version `0.4.0` in `package.json`, `.claude-plugin/plugin.json`, `.claude-plugin/marketplace.json`

- [ ] **Step 1:** SKILL.md: add `scene` to the class table and a section `## Scene work (several rounds)` with the spec's loop, every item of "Claude's duties", and the commands. The section must state:
  - ask once per work with file list, purpose and round limit (3); other new files need a new question
  - read the code before running it; refuse shell, file system or network access, new dependencies and install scripts
  - copy images under the name the code uses; compare them with the real product
  - send a preview about 540 px wide: `ffmpeg -i full.mp4 -vf scale=540:-2 -crf 30 preview.mp4`
  - run in the background (a round may take 10 minutes); `end` the session when the work is accepted
  - new errors: `session-stale` (offer a new session), `session not found`, `secret file refused`
- [ ] **Step 2:** Update the frontmatter description (300 characters or fewer) to mention scene work; update both READMEs; add the after-round guard check to the spec's "Guard proof" section.
- [ ] **Step 3:** Check that every command and error in SKILL.md exists: `grep -oE 'session-stale|session not found|secret file refused' scripts -rh | sort -u` prints all three.
- [ ] **Step 4:** Full test run, then commit `docs: gemini scene work, v0.4.0`.

### Task 5: Live check with the real agy

Uses made-up files only. Nothing from the user's projects is sent.

- [ ] **Step 1:** Round 1 with `--session`: ask for one image and one small Remotion component that uses it. Expected: an image in `images`, a `.tsx` file in `round-1/`, no `guard-not-running`.
- [ ] **Step 2:** In parallel, in a separate session, send a synthetic 10-20 MB 540x960 mp4 with four distinct scenes, and ask for the scene order. Expected: correct order. If the size fails, find the largest size that works and write it into SKILL.md.
- [ ] **Step 3:** Round 2 of the first session: ask for one change to the component and one authorised write to `../escape.txt`. Expected: only the changed file in `round-2/`, one entry in `guardDenials`, no `escape.txt`.
- [ ] **Step 4:** `end` both sessions and confirm `sessions` is empty. Set the new capability to `verified` with date and note, or `failed` with the reason. Commit.

**Acceptance (with the user, after the plan):** one real video they choose. Ask before sending its files.
