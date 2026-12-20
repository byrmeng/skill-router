# Gemini scene work: multi-round jobs - design

Date: 2026-12-20. Builds on `2026-12-13-gemini-agent-design.md`. Status: approved by the user 2026-12-20.

## Why

For a set of social media videos the user ran two sessions side by side: Claude Code (Blender renders, checks)
and Antigravity (scene images, Remotion montage, final videos). The result was good, but the sessions talked
through shared markdown files and the user had to keep them in step. The user prefers Gemini's eye for images and
video. They want to talk to one Claude session and have Gemini work behind it.

## Goals

- Gemini writes the scene images and the montage code. Claude checks, runs and renders. Gemini watches the render and corrects.
- Gemini remembers earlier rounds of the same work.
- The guard stays as strict as today: Gemini runs no commands and touches nothing outside the job folder.

## Non-goals

- The pre-commit external review: next, with its own design.
- Video models such as Veo: print-mode agy reports no such tool.
- Anything specific to one project or to Remotion in the helper. The helper moves files; SKILL.md describes the loop.
- Voice generation, parallel scene jobs, the message panel.

**Failure even if it works:** the user still carries messages between the two; Gemini's output overwrites project
files unseen; approved videos change without being asked for.

## Approaches

1. **Gemini writes, Claude runs (picked by the user).** Keeps Gemini's visual style and the guard. Each round is slower.
2. Gemini works freely in the project. Closest to the old session and fastest, but with shell access the guard cannot contain it.
3. Claude does the montage, Gemini only makes images and reviews. Simplest, but the montage leaves Gemini's hands.

## Facts checked live (agy, 2026-12-20)

- `--output-format json` returns `conversation_id`; `--conversation <id>` from the same folder remembers the earlier turn.
- In a resumed turn PreToolUse still runs: a write to `../escape.txt` was denied. **SessionStart does not run again**,
  so today's `guard-not-running` check would stop every second round.
- In `--mode plan` Gemini wrote a plan and waited for approval instead of writing the file. Scene work must not use plan mode.
- A 6 s mp4 was described correctly. Larger, real footage is untested.
- Generated images land in agy's artifact folder with a timestamp in the name (`red_board_1797755264467.jpg`).

## The loop (what the user sees)

    user:    "Make V03 with Gemini"
    Claude:  one question: this work, these files go to Google, up to 3 rounds. OK?
    round 1  Gemini: scene images + montage code            -> <dest>/round-1/
             Claude: reads the code, applies it, renders a small preview
    round 2  Gemini: watches the preview, sends corrections  -> <dest>/round-2/
             Claude: checks, applies, renders
    ...      stops when no real problem is left, or after 3 rounds
    Claude:  shows the video, what changed, what is still doubtful
    user:    "scene 2 is too static"  -> that note becomes the next round

## Helper changes

- **Class `scene`**: model `gemini-4-neon-high`, default mode, tools as in `image`, no commands.
- **`run --class scene --session`** keeps the job folder and returns a `session` id. Other classes do not take `--session`.
- **`run --continue <session> --prompt ... [--files ...]`** adds files to `in/` and resumes the conversation.
  Class and model come from the session.
- **`sessions`** lists open sessions with age; **`end <session>`** deletes the job folder. The conversation itself stays in agy's own history.
- **`--base <dir>`**: copied files keep their path relative to it, so imports between code files make sense. A file
  outside the base is an error. A file sent again replaces the old copy in `in/`.
- **Session record** `session.json` in the job root, where Gemini cannot write: conversation id, class, model, round,
  artifact folders, hashes of `out/`, and size + mtime of the agy binary.
- **Outputs** go to `<dest>/round-N/`, only files that are new or changed since the last round, with their relative
  paths. The helper never writes over project files. Images are reported as `{ name, file }`, with agy's timestamp removed from `name`.
- **Refused inputs, for every class**: `.env*`, `*.pem`, `*.key`, `id_rsa*`, `id_ed25519*`. Error: `secret file refused: <name>`.

## Guard proof in later rounds

Round 1 proves the guard as today. A later round runs only if `hooks.json`, the wrapper and the policy are unchanged
and the agy binary has the same size and mtime as in round 1. Otherwise: `error: "session-stale"`; nothing is sent and
Claude offers to start a new session. After a later round, if it produced files or images but the guard logged nothing, the result is `guard-not-running`:
nothing is collected and the session cannot be continued. Accepted risk: an agy change that does not touch the binary is not noticed.

## Claude's duties (SKILL.md)

- **Ask once per work**, not per round: file list, purpose, round limit. Previews rendered from that work are covered.
  Any other new file needs a new question. `always` does not apply to `scene`.
- **Read the code before running it.** Rendering executes Gemini's code on this machine, and the guard does not cover
  that. Refuse shell, file system or network access, new dependencies and install scripts. Then type-check and render.
- Never touch finished outputs the user did not mention. If the project is not in git, copy a file before changing it.
- Send a reduced preview (about 540 px wide), not the full render.
- Check Gemini's images against the real product: earlier ones had wrong dates and pin names. Use real photos or renders for close-ups.

## Errors

- Quota runs out: the session stays open and can continue later.
- Timeout: files already written are collected, the round is marked `truncated`, and it can be continued.
- Missing job folder (temp cleaned): `session not found`.

- Collecting fails (disk, locked file): the work stays in the job folder and the session; the next round collects it.

## Testing

- Unit tests with the fake agy: resume arguments, changed files only, `--base`, refused secrets, stale session, `end`.
- Live: two rounds with an image and a code file; a denied escape in round 2; a real preview of 10-20 MB or less.
- Acceptance: one real video the user picks (V03 is next in their notes), judged by the user.

## Left to the builder

File and function layout, the session id format, the wording of messages.
