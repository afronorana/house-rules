# house-rules

A Claude Code plugin that gives Claude a project memory. You say something once ("we use pnpm, never npm, the lockfile is pnpm"), and from then on Claude knows it, and knows why, who said it and when. Claude sees each rule only where it applies, the rule ends by itself when its time is up, and a hook stops it from being broken again.

Plain Node.js (TypeScript compiled to readable JavaScript, committed in `solution/dist/`). **No model calls, no network calls, no dependencies at runtime.**

**[See how it works, with diagrams →](https://claude.ai/artifact/SHWsHNiCrdAjXQR4YjHMvQ)** An illustrated walkthrough of one rule's life: how it's kept, where it goes, how it's enforced and how it ends.

## Install

```
/plugin marketplace add afronorana/house-rules
/plugin install house-rules@house-rules
```

Or try it from a checkout without installing: `claude --plugin-dir /path/to/house-rules/solution`. It needs Node.js 18 or later on `PATH`, which Claude Code users usually have.

## What it does: the six jobs

| Job | How |
|---|---|
| **Remember what was agreed, and why** | When you state a rule, Claude ends its reply with a one-line record: `house-rule: Use pnpm, never npm \| why: the lockfile is pnpm-lock.yaml \| block: npm`. The `Stop` hook reads the record and keeps the rule with **who** said it (your git name), **when**, **why**, and your exact words. If Claude writes no record, the hook falls back to spotting "always / never / from now on / don't… because…" in your own message. Next session, the `SessionStart` hook loads the rules again. |
| **Know when a rule stops applying** | A rule can have an end: `until the redesign branch is merged`, `until v2.0 ships`, `until the next release`, `until 2026-12-31`, `until Friday`, `until src/new-api exists`. The plugin checks git (merge commits, branches, tags) and the date at session start, before each guarded action and after each reply, then ends the rule and tells Claude. It also notices instructions that went **stale because the code moved**: rules whose folder is gone, and `CLAUDE.md` lines that name a path that no longer exists or an `npm run` / `make` target that isn't there. It asks Claude to raise those with you. |
| **Apply a rule only where it belongs** | A rule can be scoped to a folder or glob (`where: src/api`) or to a kind of task (`task: migration`). Folder rules go in that folder's own `CLAUDE.md`, which Claude Code loads only when working there. The `PreToolUse` hook also shows the rule once, the first time Claude edits a file in scope. Task rules are shown by the `UserPromptSubmit` hook only when your prompt is about that task. Neither kind is in the root `CLAUDE.md`, so they cost nothing elsewhere. |
| **Learn from what went wrong** | When a shell command fails (`PostToolUseFailure`) and a related command then works (`PostToolUse`), the plugin keeps a lesson: "Use `pnpm test:unit`, not `npm test`, which fails here (why: Cannot connect to Docker daemon)". A command that fails twice is kept even without a fix. Next session, running the failing command again is stopped with the command that worked. If a command that used to fail now works, its lesson ends. |
| **Keep the instructions clean** | The plugin writes into one marked section of `CLAUDE.md` and rewrites that section whole every time, never appending. A new rule on the same topic **replaces** the old one, which stays in history marked as replaced. If a new rule makes a line *you* wrote in `CLAUDE.md` out of date, the `Stop` hook asks Claude to edit that line in place instead of adding a contradicting one. Duplicates are dropped, and the section is capped at 30 lines. |
| **Stop a rule being broken again** | Rules with `block:` are enforced by the `PreToolUse` hook. A command (`npm`, `git push --force`) is denied, and so is an edit to a path (`src/checkout/**`). The deny message gives Claude the rule, why it exists and who agreed it, so it can do the right thing instead. Lines you already wrote in `CLAUDE.md` such as "Never run `git push --force`" become blocks too, so a written rule is enforced, not just repeated. Each block is counted. |

**It never keeps a secret.** Every string is filtered before it is written: API key shapes, tokens, `Bearer …`, `user:pass@` URLs, private keys, `NAME_KEY=value` and `.env`-style assignments, and long random strings. The plugin never reads `.env` files.

## What it writes, and where

All of it is in the project you use it in. Nothing goes in your home folder.

| Path | What | Commit it? |
|---|---|---|
| `.claude/house-rules/rules.json` | Every rule: text, why, who, when, your words, where, task, until, block, status (active / ended / replaced, with the reason), how often it was blocked, and failure lessons. Readable JSON. | Yes, it's the team's memory |
| `CLAUDE.md` (root) | A section between `<!-- house-rules:start -->` and `<!-- house-rules:end -->` with the rules that apply everywhere, one line each: rule, why, who, date, until. | Yes |
| `<folder>/CLAUDE.md` | The same kind of section, with the rules for that folder only. The plugin removes the section again, and the file if it created it, when the rules end. | Yes |
| `.claude/house-rules/.state/` | Per-session scratch: which scoped rules Claude has already seen, commands that failed and wait for a fix, and an error log. Gitignored by a `.gitignore` the plugin writes. Files are cleared after 7 days. | No |

The plugin edits `CLAUDE.md` only inside its own markers. Your lines are changed only by Claude, at the plugin's request, in the normal way you approve edits.

## Commands

- `/house-rules:rules` lists the rules with why, who, when, where, until, blocks and stale warnings.
- `/house-rules:forget <id or words>` ends a rule. It stays in history.
- The `remember` skill teaches Claude the record format. It triggers when you state a rule or ask Claude to remember or forget something.

## How it is built

```
solution/
  .claude-plugin/plugin.json
  hooks/hooks.json        SessionStart, UserPromptSubmit, PreToolUse, PostToolUse, PostToolUseFailure, Stop, PreCompact
  skills/remember/        the record format, with examples
  commands/               /rules, /forget
  src/main.ts             one entry point per hook, plus the CLI for the commands
  src/lib/                store, extraction, end conditions, CLAUDE.md sync, globs, secret filter, transcript reader
  dist/                   compiled JavaScript, the code that runs
  test/hooks.test.mjs     drives every hook against a throwaway git repo
```

Choices, following Proxify's Agentic Engineering guides:
- **Each rule lives in exactly one place.** Rules that apply everywhere go in the root `CLAUDE.md`, folder rules in that folder's `CLAUDE.md`, and file-pattern and task rules are shown by hooks only. `rules.json` is the history behind them.
- **Learning happens in `Stop`, not `UserPromptSubmit`.** It runs once per reply and adds no delay to your prompts. `UserPromptSubmit` only shows task rules, which is a cheap match. `PreCompact` saves lessons before compaction, and `SessionStart` loads everything again.
- **Remind, then block.** A rule is advice in `CLAUDE.md` until it says `block`, and then a `PreToolUse` hook enforces it.
- **Command hooks only.** No prompt or agent hooks, so no model calls. Claude does the understanding when it writes the record, as part of a reply it was writing anyway.
- **Fail open.** If a hook hits an error, it logs to `.state/errors.log` and lets Claude carry on.

Build and test:

```bash
cd solution
npm install       # TypeScript, for building only
npm run build     # src/ → dist/
npm test          # 12 tests, against a temporary git repo
```

## Extensions

- **Turn a command that keeps failing into an instruction**, not only what the person types: failure lessons, with the command that worked.
- **Enforce rules you already wrote**: "never run `X`" lines in your own `CLAUDE.md` become hook blocks.
- **Retire instructions that stopped being true**: a "this command fails" lesson ends by itself once the command works again.
- **Stale-instruction check for `CLAUDE.md`**: missing paths, `npm run` scripts and `make` targets.

## Network and model calls

None. The plugin runs `git` locally, read-only (`rev-parse`, `log`, `for-each-ref`, `tag`, `config user.name`), and reads and writes files in the project. That's all.
