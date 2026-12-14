// The plugin's memory: .claude/house-rules/rules.json in the project.
// One list of rules; each keeps what it says, why, who said it, when, where it applies,
// when it ends, and what to block. Ended and replaced rules stay, marked, as history.
import { readFileSync, writeFileSync, renameSync, mkdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { storeDir, overlap, sameText } from "./util.js";
import { redact } from "./redact.js";
export function storePath(root) {
    return join(storeDir(root), "rules.json");
}
export function load(root) {
    try {
        const s = JSON.parse(readFileSync(storePath(root), "utf8"));
        if (s && Array.isArray(s.rules))
            return { version: 1, ...s };
    }
    catch {
        /* first run, or unreadable: start empty */
    }
    return { version: 1, rules: [] };
}
export function save(root, store) {
    const dir = storeDir(root);
    mkdirSync(dir, { recursive: true });
    const ignore = join(dir, ".gitignore");
    if (!existsSync(ignore))
        writeFileSync(ignore, "# per-session scratch state, not project memory\n.state/\n");
    for (const r of store.rules)
        scrub(r);
    const tmp = `${storePath(root)}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(store, null, 2) + "\n");
    renameSync(tmp, storePath(root));
}
/** Last line of defence: no secret is ever written. */
function scrub(r) {
    for (const k of ["text", "why", "quote", "error", "failed", "worked", "claudeMdLine", "endedReason"]) {
        if (typeof r[k] === "string")
            r[k] = redact(r[k]);
    }
    if (r.guard?.tool === "Bash")
        r.guard.pattern = redact(r.guard.pattern);
}
export function newId(seed) {
    return createHash("sha1").update(seed + Date.now() + Math.random()).digest("hex").slice(0, 8);
}
export const active = (s) => s.rules.filter((r) => r.status === "active");
function sameScope(a, b) {
    const key = (r) => [...(r.where || [])].sort().join(",") + "|" + [...(r.task || [])].sort().join(",");
    return key(a) === key(b);
}
const CHANGE_WORDS = /\b(instead|not|no longer|anymore|any more|actually|switch(?:ed)?|now|replace[sd]?|changed?|rather)\b/i;
/**
 * Adds a rule. A rule about the same thing as an active one replaces it instead of sitting
 * next to it, so the memory never holds two lines that contradict each other.
 */
export function addRule(store, rule, replacesHint) {
    const live = active(store).filter((r) => r.source !== "CLAUDE.md");
    for (const r of live) {
        if (r.text.trim().toLowerCase() === rule.text.trim().toLowerCase() || (sameText(r.text, rule.text) && sameScope(r, rule))) {
            return { kind: "duplicate", rule: r };
        }
    }
    let old;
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
function best(rules, text, min) {
    let top;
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
export function endRule(rule, reason) {
    rule.status = "ended";
    rule.endedAt = new Date().toISOString();
    rule.endedReason = reason;
}
