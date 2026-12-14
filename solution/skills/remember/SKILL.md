---
name: remember
description: Use when the user states a rule, decision, convention or correction that should outlast this session ("always…", "never…", "we agreed…", "from now on…", "don't touch X until Y", "use A, not B"), asks Claude to remember or forget something about the project, or says an earlier rule no longer applies.
---

# Keep a house rule

The house-rules plugin keeps project rules in `.claude/house-rules/rules.json` and writes the ones that apply everywhere into a marked section of `CLAUDE.md`. Its hooks read the end of your reply, so you record a rule by writing one line per rule there. Don't edit `rules.json` or the `house-rules` section of `CLAUDE.md` by hand.

At the end of your reply, write:

```
house-rule: <the rule, as a short instruction> | why: <the reason the user gave> | who: <only if someone other than the user decided it> | where: <folder or glob, only if it applies only there> | task: <kind of task, only if it applies only to that task> | until: <end condition, if any> | block: <command or path, only if doing it must be stopped> | replaces: <the earlier rule it updates, if any>
```

- Leave out any field you don't know. Never invent a reason; if none was given, leave `why` out.
- `where` is a folder (`src/checkout`) or a glob (`**/*.test.ts`). Without it the rule applies everywhere.
- `until` uses the user's words: `the redesign branch is merged`, `v2.0 ships`, `2026-12-31`, `Friday`, `the next release`. The plugin checks git and the date and ends the rule by itself.
- `block` is for "never run `X`" (a command) or "don't touch `path`" (a path). The plugin then blocks it with a hook.
- `replaces` is for a rule that changes an earlier one, so the old one is retired instead of contradicted.
- Never put a secret, key, token, password or `.env` value in a record.

To end a rule, write: `house-rule-ended: <the rule> | why: <reason>`

To see what is kept, run `/house-rules:rules`.

## Examples

User: "Don't touch anything in src/checkout until the redesign branch is merged, Maria's team is rewriting it."

```
house-rule: Don't edit src/checkout | why: Maria's team is rewriting it on the redesign branch | where: src/checkout | until: the redesign branch is merged | block: src/checkout
```

User: "We use pnpm here, never npm — the lockfile is pnpm-lock.yaml."

```
house-rule: Use pnpm, never npm | why: the lockfile is pnpm-lock.yaml | block: npm
```

User: "Actually tests run with vitest now, not jest."

```
house-rule: Run tests with vitest | why: the project moved from jest to vitest | replaces: jest
```
