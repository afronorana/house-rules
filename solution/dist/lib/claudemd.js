// What the plugin writes into CLAUDE.md, and what it reads from the person's own lines.
//
// Writing: one marked section per file, rewritten whole each time, never appended to.
//  - Root CLAUDE.md: rules that apply everywhere, one line each with why, who and when.
//  - <folder>/CLAUDE.md: rules for that folder only. Claude Code loads it only when it works there.
//  - Rules for a file pattern or a kind of task go in no file: the hooks bring them up when they apply.
//
// Reading the person's own lines (outside the section):
//  - "never run `X`" lines become blocks, so a written rule can be enforced.
//  - Paths and scripts a line names that no longer exist are reported as stale.
//  - A new rule that changes an existing line is reported, so that line gets edited, not contradicted.
import { readFileSync, writeFileSync, existsSync, mkdirSync, unlinkSync } from "node:fs";
import { join, dirname } from "node:path";
import { active, newId } from "./store.js";
import { globFolder } from "./glob.js";
import { KNOWN_CLI, commandMatches } from "./extract.js";
import { overlap, shared } from "./util.js";
export const START = "<!-- house-rules:start -->";
export const END = "<!-- house-rules:end -->";
const MAX_LINES = 30;
export function describe(r) {
    let line = r.text.replace(/\s+/g, " ").replace(/[.\s]+$/, "") + ".";
    if (r.why)
        line += ` Why: ${r.why.replace(/[.\s]+$/, "")}.`;
    const meta = [r.who, r.when.slice(0, 10)];
    if (r.source === "failure")
        meta.push("learned from a failed command");
    if (r.until)
        meta.push(r.until.raw.replace(/^(until|till)\s+/i, "until "));
    if (r.guard)
        meta.push("enforced by a hook");
    return `${line} (${meta.join(", ")})`;
}
function sectionFor(rules, root, folder) {
    if (!rules.length)
        return null;
    const sorted = [...rules].sort((a, b) => (b.broken || 0) - (a.broken || 0) || b.when.localeCompare(a.when));
    const shown = sorted.slice(0, MAX_LINES);
    const lines = [START, root ? "## House rules" : `## House rules for ${folder}/`];
    lines.push(root
        ? "_Kept by the house-rules plugin from what was agreed in past sessions. Full history and folder-specific rules: `.claude/house-rules/rules.json`._"
        : "_Kept by the house-rules plugin. These apply only in this folder._");
    for (const r of shown)
        lines.push(`- ${describe(r)}`);
    if (sorted.length > shown.length)
        lines.push(`- …and ${sorted.length - shown.length} older rules in \`.claude/house-rules/rules.json\`.`);
    lines.push(END);
    return lines;
}
/** Rewrites every house-rules section so CLAUDE.md matches the active rules. Returns the files changed. */
export function sync(root, store) {
    const live = active(store).filter((r) => r.source !== "CLAUDE.md" && !r.claudeMdLine);
    const global = live.filter((r) => !r.where?.length && !r.task?.length);
    const byFolder = new Map();
    for (const r of live) {
        if (r.task?.length || !r.where?.length)
            continue;
        const folders = r.where.map(globFolder);
        if (folders.some((f) => !f))
            continue; // file patterns: hooks only
        for (const f of folders) {
            if (!byFolder.has(f))
                byFolder.set(f, []);
            byFolder.get(f).push(r);
        }
    }
    const changed = [];
    const created = new Set(store.createdFiles || []);
    const targets = new Map();
    targets.set("CLAUDE.md", sectionFor(global, true));
    for (const [f, rules] of byFolder)
        targets.set(`${f}/CLAUDE.md`, sectionFor(rules, false, f));
    // folders that had a section before but have no rules now
    for (const f of created)
        if (!targets.has(f))
            targets.set(f, null);
    for (const f of findSections(root, store))
        if (!targets.has(f))
            targets.set(f, null);
    for (const [rel, lines] of targets) {
        const file = join(root, rel);
        if (!existsSync(file) && !lines)
            continue;
        if (lines && !existsSync(dirname(file)))
            continue; // the folder is gone: the rule is stale, don't recreate it
        const before = existsSync(file) ? readFileSync(file, "utf8") : "";
        let after = replaceSection(before, lines);
        if (!before && lines) {
            created.add(rel);
            after = after.replace(/^\n+/, "");
        }
        if (after === before)
            continue;
        if (!after.trim() && created.has(rel)) {
            unlinkSync(file);
            created.delete(rel);
        }
        else {
            mkdirSync(dirname(file), { recursive: true });
            writeFileSync(file, after);
        }
        changed.push(rel);
    }
    store.createdFiles = [...created];
    return changed;
}
function findSections(root, store) {
    // Folders any rule ever pointed at: their CLAUDE.md may still hold an old section.
    const out = new Set();
    for (const r of store.rules)
        for (const g of r.where || []) {
            const f = globFolder(g);
            if (f && existsSync(join(root, f, "CLAUDE.md")))
                out.add(`${f}/CLAUDE.md`);
        }
    return [...out];
}
export function replaceSection(text, lines) {
    const s = text.indexOf(START);
    const e = text.indexOf(END);
    const block = lines ? lines.join("\n") : "";
    if (s !== -1 && e > s) {
        const before = text.slice(0, s).replace(/\n+$/, "");
        const after = text.slice(e + END.length).replace(/^\n+/, "");
        const parts = [before, block, after].filter((p) => p.trim());
        return parts.length ? parts.join("\n\n") + "\n" : "";
    }
    if (!block)
        return text;
    return (text.replace(/\n+$/, "") + "\n\n" + block + "\n").replace(/^\n+/, "");
}
/** The person's own CLAUDE.md lines, outside the plugin's section, with their line numbers. */
export function ownLines(root, rel = "CLAUDE.md") {
    const file = join(root, rel);
    if (!existsSync(file))
        return [];
    const out = [];
    let inside = false;
    let fence = false;
    readFileSync(file, "utf8")
        .split("\n")
        .forEach((line, i) => {
        if (line.includes(START))
            inside = true;
        if (!inside && /^\s*```/.test(line))
            fence = !fence;
        if (!inside && !fence && line.trim() && !/^\s*<!--/.test(line))
            out.push({ n: i + 1, text: line });
        if (line.includes(END))
            inside = false;
    });
    return out;
}
/**
 * Turns "never run `X`" lines the person wrote into blocks, so a written rule can be enforced.
 * Lines that are gone from CLAUDE.md end their block.
 */
export function importWrittenRules(root, store, who) {
    const lines = ownLines(root);
    const texts = new Set(lines.map((l) => l.text.trim()));
    for (const r of store.rules) {
        if (r.source === "CLAUDE.md" && r.status === "active" && r.claudeMdLine && !texts.has(r.claudeMdLine)) {
            r.status = "ended";
            r.endedAt = new Date().toISOString();
            r.endedReason = "the line was removed from CLAUDE.md";
        }
    }
    for (const { text } of lines) {
        const t = text.trim();
        if (store.rules.some((r) => r.claudeMdLine === t && r.source === "CLAUDE.md"))
            continue;
        const m = /\b(?:never|don'?t|do not|must not|mustn'?t|avoid|no)\b[^`]*`([^`]+)`/i.exec(t);
        if (!m)
            continue;
        const cmd = m[1].trim();
        const first = cmd.split(/\s+/)[0].toLowerCase();
        if (!KNOWN_CLI.has(first))
            continue;
        store.rules.push({
            id: newId(t),
            text: t.replace(/^[-*]\s+/, ""),
            who: `CLAUDE.md (written by ${who} or the team)`,
            when: new Date().toISOString(),
            source: "CLAUDE.md",
            status: "active",
            guard: { tool: "Bash", pattern: cmd },
            claudeMdLine: t,
        });
    }
}
/** CLAUDE.md lines that name a path or script that no longer exists. */
export function staleLines(root) {
    const out = [];
    const scripts = packageScripts(root);
    const makeTargets = makefileTargets(root);
    for (const { n, text } of ownLines(root)) {
        const problems = [];
        for (const m of text.matchAll(/`([^`]+)`/g)) {
            const tok = m[1].trim();
            const path = tok.replace(/^@/, "").replace(/^\.\//, "").replace(/\/$/, "");
            if (/^[\w@.-]+(?:\/[\w@.-]+)+$|^[\w-]+\.(?:md|json|ya?ml|toml|tsx?|jsx?|py|sh|sql|env\.example)$/.test(path) && !/^https?:/.test(path) && !path.includes("*")) {
                if (!existsSync(join(root, path)))
                    problems.push(`\`${tok}\` no longer exists`);
                continue;
            }
            const run = /^(?:npm|pnpm|yarn|bun)(\s+run)?\s+([\w:.-]+)/.exec(tok);
            // "npm run X" always names a script; "pnpm X" may be a built-in command like install.
            if (run && scripts && (run[1] || !BUILTIN.has(run[2])) && !scripts.has(run[2]) && !(run[2] === "run"))
                problems.push(`there is no "${run[2]}" script in package.json`);
            const mk = /^make\s+([\w.-]+)/.exec(tok);
            if (mk && makeTargets && !makeTargets.has(mk[1]))
                problems.push(`the Makefile has no "${mk[1]}" target`);
        }
        if (problems.length)
            out.push({ n, text: text.trim(), why: problems.join("; ") });
    }
    return out;
}
// Package-manager commands that are not scripts.
const BUILTIN = new Set(["install", "i", "add", "remove", "test", "start", "ci", "exec", "dlx", "run", "publish", "update", "upgrade", "init", "create", "link", "why", "outdated", "audit"]);
function packageScripts(root) {
    try {
        const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
        return new Set(Object.keys(pkg.scripts || {}));
    }
    catch {
        return null;
    }
}
function makefileTargets(root) {
    try {
        const mk = readFileSync(join(root, "Makefile"), "utf8");
        return new Set([...mk.matchAll(/^([\w.-]+)\s*:/gm)].map((m) => m[1]));
    }
    catch {
        return null;
    }
}
/** The person's own CLAUDE.md line that a new rule updates, if any. */
export function conflictingLine(root, rule) {
    let top;
    let score = 0.5;
    for (const l of ownLines(root)) {
        if (/^#/.test(l.text.trim()))
            continue;
        // A line that tells Claude to run a command the new rule blocks is out of date.
        if (rule.guard?.tool === "Bash" && !/\b(never|don'?t|do not|avoid|not)\b/i.test(l.text)) {
            const cmds = [...l.text.matchAll(/`([^`]+)`/g)].map((m) => m[1]);
            if (cmds.some((c) => commandMatches(c, rule.guard.pattern)))
                return { ...l, kind: "uses-blocked" };
        }
        const s = overlap(l.text, rule.text);
        if (s >= score && shared(l.text, rule.text) >= 2 && l.text.trim().replace(/^[-*]\s+/, "").toLowerCase() !== rule.text.toLowerCase()) {
            score = s;
            top = { ...l, kind: "same-topic" };
        }
    }
    return top;
}
