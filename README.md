# skill-router

English | [Türkçe](README.tr.md)

**Load only the Claude Code skills a project actually needs.**

Claude Code puts the description of every installed skill into every session. Install a few skill packs and you end up with 100+ descriptions in context in every project: an Arduino library session carries React animation skills, a docs site carries Swift concurrency rules. That costs tokens and makes it harder for Claude to pick the right skill.

skill-router keeps a categorized catalog of everything you have installed and gives each project its own profile, so only the relevant skills load there.

## What you can say

| It can | Say |
|---|---|
| Loads only the skills a project needs and hides the rest | "Set up skills for this project" <!-- feature:profiles --> |
| Sorts every installed skill into categories and points out overlaps | "Categorize my skills" <!-- feature:categorize --> |
| Offers fitting skills when the project gets a new language or framework | "Which of my skills fit this project now?" <!-- feature:growth --> |
| Gives a web search to your Gemini subscription; Claude checks the sources ★ | "Have Gemini research this" <!-- feature:gemini-research --> |
| Gemini reads or watches a file and answers questions about it ★ | "Let Gemini watch this video and summarize it" <!-- feature:gemini-media --> |
| Gemini draws or edits a picture; Claude checks it ★ | "Have Gemini make a picture of this" <!-- feature:gemini-images --> |
| Gemini makes a Word, Excel or PowerPoint file with a script, after you confirm ★ | "Have Gemini make a Word file from this" <!-- feature:gemini-documents --> |
| Gemini writes scene images and montage code, Claude checks and renders, Gemini watches and corrects ★ | "Make this video with Gemini" <!-- feature:gemini-scenes --> |
| Gemini looks for bugs in your uncommitted changes, Claude verifies each finding and suggests fixes ★ | "Have Gemini review this before I commit" <!-- feature:gemini-review --> |
| The same for security holes, in the changes or a whole folder ★ | "Have Gemini check this folder for security problems" <!-- feature:gemini-security --> |
| Shows what the plugin can do and what is missing to use it | "What can skill-router do?" <!-- feature:features --> |

★ needs a Gemini subscription and Google's `agy`, see [Gemini as a sub-agent](#gemini-as-a-sub-agent). In Claude Code, `/skill-router:features` shows this list and what is missing on your machine.

## How it works

1. **Catalog.** `scan` reads every user skill (`~/.claude/skills`) and every enabled plugin, and stores name, description, size and a content hash in `~/.claude/skill-router/catalog.json`.
2. **Categorize.** Claude assigns each skill one category from a fixed [taxonomy](skills/skill-router/references/taxonomy.md) (workflow, language, frontend-design, security, …) plus tags: languages, frameworks, project types, and a scope (`always`, `project`, `on-demand`). Only new or changed skills are re-categorized; the hash tells which.
3. **Detect.** `detect` reads the project: file extensions, marker files (`package.json`, `platformio.ini`, `pyproject.toml`, …), dependencies and the README.
4. **Select and apply.** Claude matches the catalog against the project, shows you the proposal, and `apply` writes the profile.
5. **Stay current.** A `SessionStart` hook re-scans (fast, no model call). If you installed a new skill it tells Claude to categorize it; if you open a project without a profile it suggests setting one up, once.
6. **Grow with the project.** Each profile stores a snapshot of the project's languages, frameworks and project types. When the project gains something new (Python files, a React dependency, a Dockerfile…), or you install a skill that fits it, the hook finds the matching hidden skills and Claude offers to add them. Say no and they are not offered again. Skills installed later that don't fit are hidden on the next `refresh`. With `growth: "auto"` matching skills are added without asking.
7. **Use them without being asked.** In a profiled project the hook also gives Claude a short playbook: which kept skill to invoke for which kind of task. Claude invokes them itself; you don't have to name skills.

### What it changes

Only two documented Claude Code settings, in the project's `.claude/settings.local.json` (personal, git-ignored by Claude Code) or, with `--shared`, `.claude/settings.json`:

| Setting | Effect |
|---|---|
| `skillOverrides` | Hides user skills the project doesn't need. Default value `user-invocable-only`: hidden from Claude's context but still callable as `/name`. `--mode off` hides them completely. Keys are skill **folder** names. |
| `enabledPlugins` | Turns unneeded plugins off for this project only (`"plugin@marketplace": false`), and turns on a plugin you keep that is disabled in your user settings (`true`). Claude Code cannot hide single skills inside a plugin, so plugins are kept or dropped whole. |

Nothing is moved or deleted. Values you set by hand are never overwritten. `reset` removes exactly what `apply` wrote, and a record of it lives in `.claude/skill-router.json`.

### What it reads and writes

- **Reads:** `SKILL.md` frontmatter of user skills and plugin skills, `plugins/installed_plugins.json`, and the `enabledPlugins` key of your user settings (to know which plugins are off globally; they are cataloged too, so a project can turn one on). In a project: file names, marker files, `package.json` dependencies and the first 800 characters of the README.
- **Writes:** `~/.claude/skill-router/` (catalog and config) and, in a project, `.claude/settings.local.json` (or `settings.json` with `--shared`) plus `.claude/skill-router.json`.
- **Never:** network access, model calls from the script, changes to user-level settings or to any skill's files.
- **Hook:** one `SessionStart` hook (`startup`, `clear`, `compact`) that runs `router.mjs hook`. It exits silently on any error.

## Install

Requires Claude Code and Node.js 18+.

```bash
claude plugin marketplace add byrmeng/skill-router
claude plugin install skill-router@skill-router
```

Or from a local clone:

```bash
git clone https://github.com/byrmeng/skill-router
claude plugin marketplace add ./skill-router
claude plugin install skill-router@skill-router
```

Start a new session. The first session-start note will ask Claude to categorize your installed skills; say yes.

## Update

Claude Code does not update plugins from third-party marketplaces on its own by default. To turn that on, once: `/plugin` → **Marketplaces** → `skill-router` → enable auto-update. To update by hand:

```bash
claude plugin marketplace update skill-router
claude plugin update skill-router@skill-router
```

Then start a new session or run `/reload-plugins`. New versions are listed under [tags](https://github.com/byrmeng/skill-router/tags).

## Use

Just talk to Claude:

- "Categorize my skills" — after installing new skills (the hook also reminds Claude).
- "Set up skills for this project" — detect, propose, confirm, apply.
- "Add the security-audit skill here" / "why can't you see X here?"
- "Use all skills again in this project" — reset.
- Nothing to say when the project grows: at session start Claude offers the skills that now fit.

The CLI also works directly (`node scripts/router.mjs <command>`):

| Command | Purpose |
|---|---|
| `scan` | Refresh the catalog, list uncategorized skills |
| `pending` | Skills that need (re)categorizing |
| `categorize --file cats.json` | Store categories (`[{"id","category","tags","summary"}]`) |
| `catalog --compact` | Categorized catalog |
| `detect [dir]` | Project signals |
| `apply [dir] --keep a,b --plugins x,y [--shared] [--mode off]` | Write the profile |
| `status [dir]` · `reset [dir]` · `ignore [dir]` | Inspect, undo, mute suggestions |
| `suggest [dir]` | What the project gained since its profile; hidden skills that now fit |
| `add [dir] --skills a,b [--plugins x]` · `decline [dir] --skills a,b` | Add to the profile / never offer again here |
| `refresh [dir]` | Re-apply the profile (hides skills installed after it) |
| `features` | What the plugin can do, and what is missing to use it |
| `config` | `~/.claude/skill-router/config.json`: `core` (always kept), `hideMode`, `suggestOnNewProject`, `growth` (`ask`/`auto`/`off`), `playbook` |

Changes take effect in the next session (`/clear` or restart). Check with `/context` (Skills row) or `/doctor`.

## Gemini as a sub-agent

If you also pay for Gemini, Claude can hand it suitable jobs through Google's Antigravity CLI (`agy`): web research, reading PDFs, images and audio, image generation, Office documents, a second opinion on code. This lightens Claude's own load and quota. It needs `agy` installed and logged in to your Gemini account; if `agy` is missing, Claude offers once to install it (the official installer, after you confirm) and remembers a "no".

- Claude always asks first, naming the files that will be sent to Google. Say "always give research to Gemini" to skip the question for one kind of job (never for documents).
- Claude picks the Gemini model from the kind of job, checks the answer, and presents it as Gemini's result.
- What Gemini can do is a list that grows: new kinds of jobs, and failures, are recorded in `~/.claude/skill-router/gemini.json`.
- Video scenes in several rounds: Gemini writes the scene images and the montage code, Claude checks the code, runs it and renders, Gemini watches the preview and corrects. You talk only to Claude. Rendering runs Gemini's code on your machine outside the guard, so Claude reads it first.
- Review before a commit: Gemini looks for bugs and security holes in your uncommitted changes, or in a whole folder. You see the file list first. Claude then checks every finding in your code and tells you which are confirmed, uncertain or false alarms. Nothing is changed or committed without your yes. "Nothing found" does not mean the code is safe.
- `.env*` and key files are never sent. For reviews the content is scanned too, and a file that seems to hold a password or token is left out. The scan knows common patterns, not all.
- Containment: every job runs in a fresh temporary folder that holds only the files you approved, with a guard hook that denies reads and writes outside it and any tool the job does not need. Only `document` jobs may run commands (Gemini writes and runs a script on your machine); Claude says so and asks each time. The guard is a best-effort layer, not a sandbox.

`node scripts/gemini.mjs <command>` (JSON output):

| Command | Purpose |
|---|---|
| `status` | agy installed? logged in? quota left |
| `run --class <c> --prompt <text\|@file> [--files a,b] [--base dir] [--model m] [--timeout s] [--dest dir] [--keep]` | Hand a job to Gemini. Classes: `research` `read` `quick` `deep` `code` `image` `scene` `document` |
| `run --continue <session> --prompt <text\|@file> [--files a,b]` | Next round of a `scene` job, in the same Gemini conversation |
| `review prepare [dir] [--staged \| --files a,b \| --all] [--context a,b] [--security] [--allow a,b]` | Gather and scan what a review would send (default: everything uncommitted); sends nothing |
| `review send <id> [--prompt <text\|@file>]` | Send that prepared copy, return the findings |
| `sessions`, `end <id>` | List open scene sessions and prepared reviews; delete one |
| `caps` | What Gemini is known to do (defaults plus learned) |
| `learn --class <c> --job "<text>" --result ok\|fail [--note t]` | Record a capability or a failure |
| `always --class <c> [--off]` | Stop asking before delegating this class |
| `install-answer yes\|no` | Remember the answer to "install agy?" |

## Limits

- Plugins are all-or-nothing per project; this is a Claude Code limit.
- Account-synced skills (claude.ai) and skills defined by managed policy are listed only if they live in `~/.claude/skills`; they are not managed.
- Categorization is done by Claude from skill descriptions, so it is as good as those descriptions. You can correct any entry by re-running `categorize` with your own JSON.
- Size estimates are character counts of descriptions, not exact tokens.

## Development

```bash
npm test
```

Zero dependencies. The tests run the CLI against a throwaway `CLAUDE_CONFIG_DIR`, so they never touch your real setup.

## License

MIT
