// The plugin's memory: .claude/house-rules/rules.json in the project.
// One list of rules; each keeps what it says, why, who said it, when, where it applies,
// when it ends, and what to block. Ended and replaced rules stay, marked, as history.
import { readFileSync, writeFileSync, renameSync, mkdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { storeDir, overlap, sameText } from "./util.js";
import { redact } from "./redact.js";

export type UntilKind = "date" | "merged" | "tag" | "next-tag" | "exists" | "gone" | "text";

export interface Until {
  kind: UntilKind;
  /** branch name, version, date (YYYY-MM-DD) or path, depending on kind */
  value: string;
  /** the words the person used, e.g. "until the redesign branch is merged" */
  raw: string;
  /** for "merged": how many commits the branch was ahead when the rule was made */
  aheadAtStart?: number;
}

export type Guard = { tool: "Bash"; pattern: string } | { tool: "Edit"; glob: string };

export type Source = "conversation" | "failure" | "CLAUDE.md";

export interface Rule {
  id: string;
  /** the rule as an instruction, one line */
  text: string;
  why?: string;
  who: string;
  /** ISO time it was kept */
  when: string;
  source: Source;
  /** the person's own words it came from */
  quote?: string;
  /** globs, relative to the project root; empty means everywhere */
  where?: string[];
  /** words for the kind of task it is for ("migration", "release"); empty means any task */
  task?: string[];
  until?: Until;
  guard?: Guard;
  status: "active" | "ended" | "replaced";
  endedAt?: string;
  endedReason?: string;
  replacedBy?: string;
  /** set when a path the rule names is gone: the rule may have gone stale */
  stale?: string;
  /** times the rule was about to be broken (and was blocked) */
  broken?: number;
  lastBroken?: string;
  /** the rule is a line the person wrote in CLAUDE.md, kept here only to enforce or check it */
  claudeMdLine?: string;
  /** failure lessons: the command that failed, its error, how often, and what worked instead */
  failed?: string;
  error?: string;
  fails?: number;
  worked?: string;
}

export interface Store {
  version: 1;
  rules: Rule[];
  /** CLAUDE.md files this plugin created, so it can remove them again when they empty */
  createdFiles?: string[];
}

export function storePath(root: string): string {
  return join(storeDir(root), "rules.json");
}

export function load(root: string): Store {
  try {
    const s = JSON.parse(readFileSync(storePath(root), "utf8"));
    if (s && Array.isArray(s.rules)) return { version: 1, ...s };
  } catch {
    /* first run, or unreadable: start empty */
  }
  return { version: 1, rules: [] };
}

export function save(root: string, store: Store): void {
  const dir = storeDir(root);
  mkdirSync(dir, { recursive: true });
  const ignore = join(dir, ".gitignore");
  if (!existsSync(ignore)) writeFileSync(ignore, "# per-session scratch state, not project memory\n.state/\n");
  for (const r of store.rules) scrub(r);
  const tmp = `${storePath(root)}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(store, null, 2) + "\n");
  renameSync(tmp, storePath(root));
}

/** Last line of defence: no secret is ever written. */
function scrub(r: Rule): void {
  for (const k of ["text", "why", "quote", "error", "failed", "worked", "claudeMdLine", "endedReason"] as const) {
    if (typeof r[k] === "string") (r as any)[k] = redact(r[k] as string);
  }
  if (r.guard?.tool === "Bash") r.guard.pattern = redact(r.guard.pattern);
}

export function newId(seed: string): string {
  return createHash("sha1").update(seed + Date.now() + Math.random()).digest("hex").slice(0, 8);
}

export const active = (s: Store) => s.rules.filter((r) => r.status === "active");

function sameScope(a: Rule, b: Rule): boolean {
  const key = (r: Rule) => [...(r.where || [])].sort().join(",") + "|" + [...(r.task || [])].sort().join(",");
  return key(a) === key(b);
}

const CHANGE_WORDS = /\b(instead|not|no longer|anymore|any more|actually|switch(?:ed)?|now|replace[sd]?|changed?|rather)\b/i;

export type AddResult =
  | { kind: "added"; rule: Rule; replaced?: Rule }
  | { kind: "duplicate"; rule: Rule };

/**
 * Adds a rule. A rule about the same thing as an active one replaces it instead of sitting
 * next to it, so the memory never holds two lines that contradict each other.
 */
export function addRule(store: Store, rule: Rule, replacesHint?: string): AddResult {
  const live = active(store).filter((r) => r.source !== "CLAUDE.md");
  for (const r of live) {
    if (r.text.trim().toLowerCase() === rule.text.trim().toLowerCase() || (sameText(r.text, rule.text) && sameScope(r, rule))) {
      return { kind: "duplicate", rule: r };
    }
  }
  let old: Rule | undefined;
  if (replacesHint) {
    old = best(live, replacesHint, 0.3);
  }
  if (!old) {
    const threshold = CHANGE_WORDS.test(rule.text) || CHANGE_WORDS.test(rule.quote || "") ? 0.4 : 0.6;
    old = best(live.filter((r) => sameScope(r, rule) || threshold === 0.4), rule.text, threshold);
  }
  if (old) {
    old.status = "replaced";
    old.replacedBy = rule.id;
    old.endedAt = rule.when;
    old.endedReason = `replaced by "${rule.text}"`;
  }
  store.rules.push(rule);
  return { kind: "added", rule, replaced: old };
}

function best(rules: Rule[], text: string, min: number): Rule | undefined {
  let top: Rule | undefined;
  let score = min;
  for (const r of rules) {
    const s = overlap(r.text, text);
    if (s >= score) {
      score = s;
      top = r;
    }
  }
  return top;
}

export function endRule(rule: Rule, reason: string): void {
  rule.status = "ended";
  rule.endedAt = new Date().toISOString();
  rule.endedReason = reason;
}
