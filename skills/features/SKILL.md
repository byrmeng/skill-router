---
name: features
description: Lists what the skill-router plugin can do, with sentences to say and what is missing. Use when the user asks what skill-router offers.
---

# What can skill-router do?

1. Run `node "${CLAUDE_PLUGIN_ROOT}/scripts/router.mjs" features` (in a clone: `<this skill's folder>/../../scripts/router.mjs`).
2. Show the list as one short table in the user's language: what it does, and the sentence to say (translate both).
3. Put what is `ready` first. For the rest say once, below the table, what is missing:
   - `agy not installed`: these need a Gemini subscription and Google's `agy` command. Offer to install it (see the `gemini` skill).
   - `agy not logged in`: the user runs `! agy login`.
4. With `agy`, add one line: files you give to Gemini go to Google, and Claude asks first.
5. End with one suggestion that fits what the user is doing now. Do not start anything unasked.
