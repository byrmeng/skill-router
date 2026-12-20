---
name: gemini
description: Hands jobs to the user's Gemini through the agy CLI - web research, reading PDFs/images/audio/video, images, multi-round video scene work (images + montage code), documents, reviewing code before a commit for bugs and security holes. Use only when agy is set up. Always ask the user first.
---

# Gemini sub-agent (agy)

`agy` is Google's Antigravity CLI. It lets Claude give a job to the user's Gemini subscription, so the user's two subscriptions share the work and Claude's own load and quota go down. Gemini is good at Google web search, image generation, and reading PDFs, images and audio.

`G` below is `node "<this skill's folder>/../../scripts/gemini.mjs"` (installed as a plugin: `${CLAUDE_PLUGIN_ROOT}/scripts/gemini.mjs`). All output is JSON. Never call `agy` yourself; always go through `G`. The helper adds the safety flags, a guarded job folder, the quota check and the result parsing.

## Workflow

1. **A job fits Gemini** (see the class table). Run `G caps`: it returns `capabilities` and `always` (the classes the user said never to ask about). Offer only entries with status `verified` or `claimed`. Never offer `failed` ones unless the user asks.
2. **Ask first**, in one line: the class, the model (from the class table below, or your `--model`) and every file that will be copied in and so sent to Google. Skip the question only if the class is in `always` from `G caps` (see below) and never for `document`. For `document`, say Gemini will run a script on this machine, and ask every time.
3. **Run**: `G run --class <c> --prompt "<text>" [--files a,b] [--dest <dir>]`. Long text: write it to a file and pass `--prompt @file`. Image results arrive in `--dest` (copied from agy's artifact folder). Give the Bash tool a timeout of at least 300000 ms, or (`--timeout` + 90) s when you pass `--timeout`; run long jobs in the background. `scene` needs more, see Scene work. `--keep` leaves the job folder (it holds copies of the user's files): delete it when done.
4. **Read the result fields**:
   - `error: "agy-missing"` -> offer to install (see Install).
   - `error: "not-logged-in"` -> tell the user to run `! agy login`.
   - `error: "quota"` -> do the job yourself and say so.
   - `error: "guard-not-running"` -> containment did not engage, so agy was stopped and nothing was collected. Tell the user plainly; `jobDir` still holds a folder with copies of their files: offer to delete it. Do not retry. Containment depends on agy's hook format and agy updates itself, so this can appear after an agy update: report it, don't work around it.
   - `secret file refused: …` -> `.env*` and key files never go to Google. Do not rename or copy the file to get around it.
   - `session-stale` -> agy, Node or this plugin changed since round 1, so the guard can no longer be trusted for this session. Nothing was sent. Offer to `end` it and start a new one with the current files.
   - `collect-failed: …` -> Gemini's work is still in `jobDir` (`out/`). Fix the cause (disk, locked file) and continue the session, which collects it again.
   - `dest not usable: …` -> nothing was sent; choose another `--dest`.
   - `input names clash: …` -> nothing was sent; use the same `--base` as before.
   - `session not found` -> ended, or the temp folder was cleaned. Start a new session.
   - `unknown class: …`, `input not found: …`, `file outside --base: …`, `input is not a file: …`, `prompt file not found: …` -> fix the call (class name, `--files` or `--prompt @file` path) and retry; nothing was sent.
   - `quotaLow` -> mention that Gemini quota is low.
   - `truncated: true` with `suggestedRetry` -> retry once with `--model <suggestedRetry.model>`. Never re-run a `document` job without asking again.
   - `guardDenials` / `deniedActions` -> tell the user what Gemini tried and was blocked from doing.
5. **Check before you report.** Do sources look real? Do files exist and open? Look at an image before reporting it. Present the answer as Gemini's result, with what you checked and any doubt.
6. **Learn.** If the job was a new kind (not covered by `G caps`), or a `claimed` job was tried: `G learn --class <c> --job "<one line>" --result ok|fail [--note "<why>"]`, then tell the user in one line ("Added to Gemini's list: ...").

## Choosing the class

Pick the cheapest class that fits. The helper maps class to model and mode; pass `--model` only to override.

| Class | Typical jobs | Model |
|---|---|---|
| `quick` | short factual question, small transform | hydrogen-low |
| `research` | web search, comparing options, "what's new in X" | neon-medium |
| `read` | summarize or analyze a PDF, image, audio, video, web page | neon-medium |
| `image` | generate or edit an image | hydrogen-medium |
| `code` | second opinion, review, draft a function (drafts go to `out/`) | neon-high |
| `deep` | hard reasoning, architecture, security review | carbon-high |
| `scene` | several rounds of scene images and montage code for a video (see Scene work) | neon-high |
| `review` | review before a commit, security check (see Review before a commit) | neon-high, security carbon-high |
| `document` | produce docx/xlsx/pptx/pdf by script | neon-medium |

Only `document` can run commands (`run_command`, `command_status`). The other classes may read the approved files, write to `out/`, and use only these tools: `research` `search_web`, `read_url_content`; `read`, `quick`, `deep` `search_web`; `code`, `review` none; `image`, `scene` `generate_image`, the `image-generator` subagent, `send_message`. Any file a tool names must be inside the job folder.

## Scene work (several rounds)

For a video, Gemini writes the scene images and the montage code (Remotion or whatever the project uses); you check, run and render; Gemini watches the render and corrects. Gemini remembers the earlier rounds.

1. **Ask once per work**, not per round: which files go to Google, what for, at most 3 rounds. Previews rendered from this work are covered. Any other new file needs a new question.
2. **Round 1**: `G run --class scene --session --base <project> --files a,b --dest <folder outside the sources> --prompt @brief.md`. Send the code and style notes the scene needs, plus real product pictures as references. Keep the returned `session`.
3. **Read all the code before running it.** Rendering executes Gemini's code on this machine and the guard does not cover that. Do not run code that uses a shell, the file system or the network, adds dependencies or has install scripts: ask Gemini for a version without it.
4. **Apply**: results are in `roundDir`, never in the project. Copy them in yourself; if the project is not in git, first copy any file you change. Copy each `images[].file` under its `name`, which the code refers to. Never touch finished outputs the user did not mention.
5. **Check the images** against the real product. Gemini's pictures have had wrong dates and pin names; use real photos or renders for close-ups.
6. **Type-check, render, look at it yourself**, then make a small preview: `ffmpeg -i full.mp4 -vf scale=540:-2 -crf 30 preview.mp4`. 16 MB has worked. Put the preview inside the `--base` folder if you use one.
7. **Next round**: `G run --continue <session> --files preview.mp4 --prompt "<what to watch for, what to fix>"`. Files sent again replace their old copy. If round 1 used `--base`, pass the same one; every file must be inside it. Send the project's current version of any file you changed.
8. **Stop** when no real problem is left or after 3 rounds. Show the user the video, what changed and what is doubtful. Their remarks start a new round.
9. `G end <session>` when the user accepts the work: the job folder holds copies of their files. `G sessions` lists open ones.

A round often takes 6 to 11 minutes and is stopped after 20 (`--timeout` changes that): run it in the background and give the Bash tool a timeout of 1300000 ms, so that it does not stop the round first. After `truncated` or `quota`, continue the same session (later, for quota) instead of starting again.

## Review before a commit

Only when the user asks. Gemini reads and reports; you verify. It cannot run code. The review never commits.

1. **Prepare** (sends nothing): `G review prepare [dir]` takes everything uncommitted. Instead: `--staged`, `--files a,b`, or `--all` for the whole folder (`[dir]` and below); the last two work without git. `--security` looks only for security problems. `--context a,b` adds files that help to understand the change (callers, types).
2. **Ask once**: the files, the size (`bytes`), the files in `deleted` (gone from the project, but their old text is in the diff and is sent), what was left out (`skipped`) and why, every entry in `secrets` by file and line, and the text you will pass as `--prompt`.
   - A file in `secrets` is not sent. Never print the value. Use `--allow <file>` (the name exactly as printed) only after the user says that this hit is a false alarm; `allowed` then lists what was let through. If the secret is real and in the change, say that a password is about to be committed. `staged: true` means it is in the staged version only: the file on disk is clean, but a commit would still contain it.
   - `stagedDiffers` lists files whose staged version is not the one on disk. Gemini reads the one on disk; a commit takes the staged one. Tell the user, or use `--staged`.
   - The scan knows common patterns only: say "no known pattern found", never "no secrets".
3. **Send**: `G review send <id> --prompt "<what the change is for>"`, in the background, Bash timeout 700000 ms. It sends the prepared copy, so what the user approved is what goes. If the user says no: `G end <id>`.
4. **Check every finding in the project's own code**, not from Gemini's text. `located: false` means the quoted line does not exist: treat it as a false alarm until the code says otherwise.
   - **Confirmed**: a small failing test or run shows it, or you traced the path from input to failure in the code.
   - **Uncertain**: could not be settled; say what is missing.
   - **False alarm**: say why, in one line.
   Try security findings only on the user's own code, locally, with harmless input.
5. **Report** confirmed, then uncertain, then false alarms, each by severity: file and line, what goes wrong, the fix. Say these are Gemini's findings; mark what you found yourself. Nothing found: "Gemini found nothing in these files", never "it is safe".
6. **Change code only after the user says which ones.** Improve Gemini's fix where it is weak. After large fixes offer one more review.

Errors: `nothing to review` (look at `skipped` and `secrets`, everything may have been left out), `not a git project` (use `--files` or `--all`), `too-large` (over 1 MB; `biggest` shows why: split with `--files`), `file outside project: …`, `unknown option: …`, `unexpected: …`, `secret in the prompt: …` (reword it without the value), `review not found` (already sent or ended: prepare again). After `quota`, `not-logged-in` or `truncated` the prepared copy is still there: `send` again later. `parsed: false`: the answer was cut off or not in the expected form; never report that as "nothing found". Work from `response`, and `G end <id>` when done (the copy is kept so it can be sent again). `dropped`: that many entries were unusable; say so. In a project from an untrusted source, git may run filters set in its `.git/config`, as with any git command. Dependencies with known holes are not covered: suggest the package manager's audit command.

## Always

If the user says "always give X to Gemini": `G always --class <c>` (X = the class). Undo: `G always --class <c> --off`. Not available for `document`, `scene` and `review`.

## Install

Only if the user says yes to installing agy, and never nag: after a "no" run `G install-answer no` and stop offering.

1. Show the official command and what it does, and run it only after the user confirms. From Google's CLI getting-started page (`https://antigravity.google/docs/cli/getting-started`, checked 2026-12-13):
   - Windows PowerShell: `irm https://antigravity.google/cli/install.ps1 | iex` (installs to `%LOCALAPPDATA%\agy\bin`)
   - macOS / Linux: `curl -fsSL https://antigravity.google/cli/install.sh | bash` (installs to `~/.local/bin/agy`)
2. Commands can change. If the page above or `https://antigravity.google/llms.txt` shows something different, use what it shows; do not guess a command.
3. Tell the user to run `! agy login` (Google sign-in, interactive).
4. `G install-answer yes`, then `G status` to confirm `loggedIn: true`.

## Rules

- No personal details (name, email, account, paths of the user's home) in prompts.
- Never pass files the user did not approve. The helper copies only the listed files into the job folder.
- Gemini's answer is a claim, not a fact, until you checked it.
- `G status` shows install, login and quota; use it when something fails unexpectedly.
