---
name: skill-router
description: Keeps a categorized catalog of every installed Claude Code skill and plugin, and scopes them per project so only the relevant ones load. Use when a new skill or plugin was installed (categorize it), when starting work in a project that has no skill profile (set one up), when the user asks which skills fit a project, wants to add or remove skills for this project, or asks why a skill is or is not available here.
---

# Skill Router

Every installed skill's description is loaded into every session. With dozens or hundreds of skills that wastes context and makes skill selection noisy. This skill keeps a catalog of what is installed, categorizes each skill by what it does, and writes a per-project profile that hides everything the project does not need.

It changes only two documented Claude Code settings in the project's `.claude/settings.local.json` (or `.claude/settings.json` with `--shared`):

- `skillOverrides` hides user-level skills (`~/.claude/skills/<folder>`), keyed by **folder name**.
- `enabledPlugins` turns whole plugins off for this project, or on when a kept plugin is disabled in the user settings (catalog `plugins[].globallyDisabled`). Individual skills inside a plugin cannot be hidden; a plugin is kept or dropped as a unit.

Nothing is moved or deleted. `reset` removes exactly the keys `apply` wrote, and never touches values the user set by hand.

## The CLI

`R` below is `node "<this skill's folder>/../../scripts/router.mjs"` when installed as a plugin (`${CLAUDE_PLUGIN_ROOT}/scripts/router.mjs`), or `node <repo>/scripts/router.mjs` when cloned. All output is JSON.

| Command | Purpose |
|---|---|
| `R scan` | Refresh the catalog; lists uncategorized skills |
| `R pending` | Skills needing (re)categorizing, with descriptions |
| `R categorize --file <json>` | Store categories |
| `R catalog --compact` | Categorized catalog for selection |
| `R detect [dir]` | Project signals: languages, markers, dependencies, README excerpt |
| `R apply [dir] --keep a,b --plugins x,y [--shared] [--mode off]` | Write the profile |
| `R reset [dir]` / `R status [dir]` | Undo / inspect |
| `R suggest [dir]` | What the project gained since its profile, and which hidden skills now fit |
| `R add [dir] --skills a,b [--plugins x]` | Add to the profile |
| `R decline [dir] --skills a,b [--plugins x]` | Never suggest these in this project again |
| `R refresh [dir]` | Re-apply the profile; hides skills installed after it |
| `R ignore [dir]` | Stop suggesting a profile for a project |
| `R config` | Show config (`core` skills always kept, `hideMode`, etc.) |

The catalog lives at `~/.claude/skill-router/catalog.json`; config at `~/.claude/skill-router/config.json`.

The separate `gemini` skill hands jobs to the user's Gemini through `agy`; its CLI is `scripts/gemini.mjs` (see `skills/gemini/SKILL.md`). The `features` skill (`R features`) answers "what can this plugin do?".

## Workflow 1: categorize

Run when the session-start note says skills are uncategorized, after any skill or plugin install, or when asked.

1. `R pending`. If empty, say so and stop.
2. For each pending skill, decide from its description (open its `SKILL.md` only when the description is too vague to classify):
   - `category`: exactly one value from [references/taxonomy.md](references/taxonomy.md).
   - `tags`: `{ "languages": [], "frameworks": [], "projectTypes": [], "scope": "always|project|on-demand" }`. Use `scope: "always"` only for cross-cutting skills useful in every coding project (e.g. coding principles, the main dev workflow). Use `"on-demand"` for skills the user calls by name (`modelInvocable: false`, or niche one-shot tools).
   - `summary`: one plain sentence, max 140 characters, saying what it does.
   - Skills from the same plugin share the plugin's fate at apply time; still categorize each one.
3. Write the array to a temp file in your scratchpad and run `R categorize --file <path>`. Batch: one file for all pending items.
4. Report a short table: category → skills added. Mention overlaps you noticed between the new skills and existing ones in the same category (two skills doing the same job is the main thing to flag).

## Workflow 2: set up a project

Run when the session-start note says the project has no profile, when the user starts a new project, or asks which skills fit.

1. If anything is pending, run Workflow 1 first; selection on an incomplete catalog misses skills.
2. `R detect` (project root) and `R catalog --compact`.
3. If the project is empty or new, ask the user in one short question what they are building (stack, kind of app) instead of guessing.
4. Select:
   - Everything with `tags.scope = "always"`.
   - Skills whose languages/frameworks/projectTypes match the detected signals or the user's description.
   - Skills whose category the work clearly needs (e.g. `frontend-design` only if there is a UI; `mobile` only for mobile apps).
   - For a plugin, keep it if any of its skills is selected.
   - When two kept skills overlap, keep both only if the user's global instructions (CLAUDE.md) already route between them; otherwise keep the one those instructions prefer.
   - Leave out `on-demand` skills unless the project obviously needs them. Hidden user skills stay callable by `/name` under the default `hideMode` (`user-invocable-only`).
5. Show the proposal before writing: kept skills grouped by category, plugins kept and dropped, and the estimated listing size before → after (from `estimate` after a dry thought, or say it will be shown after apply). Ask for confirmation in one question. If the user said "just do it", skip the question.
6. `R apply --keep <folder names> --plugins <plugin ids>`. Use folder names (the `key` field), not frontmatter names.
7. Report: kept count, hidden count, plugins turned off, `estimate` numbers, and that changes take effect from the next session (restart or `/clear` is the reliable way). Mention `R reset` to undo.

## The playbook (automatic skill use)

In a profiled project the session-start hook (also after `/clear` and compaction) adds a `<skill-router-playbook>` block: each line pairs a kind of task with the kept skills for it. Treat it as a rule: when a task matches a line, invoke that skill with the Skill tool as your first action, without waiting for the user to name it. `R playbook` prints it. Config `playbook: false` turns it off.

## Workflow 3: the project grows

Each profile stores a snapshot of the project's signals (languages, frameworks, project types). At session start the hook compares the project with that snapshot and with the catalog. It reports three situations; config `growth` decides what happens (`ask` default, `auto`, `off`):

- **Project grew** (e.g. Python files or a React dependency appeared) and hidden skills match the new signals.
- **New skill fits**: a skill installed or categorized after the profile matches the project.
- **Unscoped**: skills installed after the profile do not match; they are loaded here until the profile is refreshed.

When the session-start note mentions any of these, or the user says the project now uses something new:

1. `R suggest`. Check each candidate against its summary: tags can over-match (a `web-app` tag on a desktop app's settings screen may still be right; a Swift skill for a single `.swift` script may not). Drop weak matches.
2. Offer once, at a natural point, in one short question: the new signals, the skills you would add and why. Do not interrupt unrelated work mid-task.
3. Yes → `R add --skills ... [--plugins ...]`. No → `R decline --skills ...` so it is not offered again. Unscoped skills → `R refresh`.
4. Say changes load from the next session.

With `growth: "auto"` the hook already added matching skills; just tell the user in one line what was added, and run `R decline` for anything they do not want.

Separately, if during work you need a capability whose skill is hidden here (check `R status`), say which skill and offer to add it. Hidden user skills can still be run at once with `/name`.

## Workflow 4: adjust

- "Add X here" / "why isn't X available": `R status`, then re-run `R apply` with the previous `keep` list plus or minus the change (apply resets its own keys first).
- "Use everything again": `R reset`.
- "Don't ask about this project": `R ignore`.
- Sharing with a team: `--shared` writes `.claude/settings.json` (committed); say that teammates without those skills are unaffected.

## Rules

- Change only the current project's settings, and only through the CLI. Never edit user-level settings or any skill's files.
- Never hide this skill (`skill-router`) or skills listed in config `core`.
- The user's instructions win: if they want a skill kept or dropped, do it.
- Do not run the setup workflow uninvited in the middle of other work; offer it once, at the start.
- Keep reports short. No raw JSON dumps.
