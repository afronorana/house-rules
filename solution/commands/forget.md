---
description: End a house rule by its id or a few of its words (it stays in history)
argument-hint: <rule id or words>
allowed-tools: Bash(node:*)
---

!`node "${CLAUDE_PLUGIN_ROOT}/dist/main.js" forget $ARGUMENTS`

Tell the user in one line what was ended.
