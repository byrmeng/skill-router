# Categories

Pick exactly one per skill: the one that best answers "what job does this skill do?". Tags carry the rest (languages, frameworks, project types).

| category | Use for | Examples |
|---|---|---|
| `workflow` | End-to-end development process: brainstorm → plan → execute, TDD loops, subagent orchestration, finishing branches | superpowers:*, to-spec, to-tickets |
| `principles` | Always-on coding behavior and style rules not tied to one language | karpathy-guidelines, ponytail |
| `language` | Idioms, patterns and testing for one language or runtime | typescript-patterns, python-testing, cpp-coding-standards, write-swift |
| `framework` | One framework or platform (React, Django, Electron, Flutter, Expo…) | react-patterns, nextjs-* |
| `frontend-design` | Visual design, layout, typography, color, design systems, UI critique and polish | impeccable, design-taste-frontend, ui-ux-pro-max |
| `animation` | Motion: building, reviewing, performance, choreography | animate, review-animations, choreograph |
| `mobile` | Native or mobile-web feel, iOS/Android specifics | mobile-native, animate-expo, ios-* |
| `testing-qa` | E2E, QA passes, breaking UI with edge data, test strategy beyond one language | e2e-testing, qa, break-ui |
| `debugging` | Root-cause investigation | systematic-debugging, investigate |
| `code-review` | Reviewing diffs, PRs, architecture quality | code-review, review, ponytail-review |
| `security` | Security review, audits, scanning skills/dependencies | security-audit, skill-inspector, cso |
| `architecture` | Codebase design, domain modeling, ADRs, refactoring strategy | codebase-design, domain-modeling |
| `docs-writing` | Docs, READMEs, release notes, prose for humans or agents | document-generate, writing-for-agents |
| `office-docs` | Producing .docx/.xlsx/.pptx/.pdf files or editable docs | docx, xlsx, pdf |
| `data-viz` | Charts, dashboards, data presentation | dataviz |
| `media` | Image, video, logo or brand asset generation | brandkit, imagegen-* |
| `devops-release` | Shipping, deploying, CI, canaries, versioning | ship, land-and-deploy, canary |
| `browser-automation` | Driving a real browser, scraping, screenshots | browse, scrape |
| `research` | Research, learning, teaching, investigating a topic | research, teach |
| `planning-product` | Product/CEO/design plan reviews, specs, office hours | plan-ceo-review, office-hours |
| `agent-tooling` | Building or configuring agents, skills, hooks, MCP, Claude Code itself | skill-creator, claude-api, plugin-authoring |
| `productivity` | Session handoff, context save/restore, memory, scheduling, misc utilities | handoff, context-save |
| `domain` | Industry- or org-specific (grants, HR, finance, healthcare…) | claude-for-nonprofits:* |

If nothing fits, use the closest category and add a `note` tag; do not invent new categories silently. Propose a new category to the user if several skills share the gap.

## scope tag

- `always`: useful in every coding project regardless of stack (a handful at most).
- `project`: useful when the project matches its languages/frameworks/types.
- `on-demand`: called by name, rarely needed, or `modelInvocable: false`.
