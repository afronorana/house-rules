// house-rules: one entry point for every hook, plus a small CLI for the slash commands.
//   node dist/main.js <session-start|user-prompt|pre-tool|post-tool|post-tool-failure|stop|pre-compact>
//   node dist/main.js list | forget <id or words>
// Every hook fails open: if something goes wrong, it logs to .claude/house-rules/.state/errors.log
// and lets Claude carry on.
import { readInput, respond, projectRoot, logError, whoAmI, overlap } from "./lib/util.js";
import { load, save, addRule, endRule, active } from "./lib/store.js";
import { evaluate } from "./lib/conditions.js";
import { parseRecords, heuristicDrafts, toRule, pathsIn, commandMatches } from "./lib/extract.js";
import { sync, importWrittenRules, staleLines, conflictingLine, describe } from "./lib/claudemd.js";
import { matchesAny, relPath, globBaseExists, toGlob } from "./lib/glob.js";
import { loadState, saveState, sweepState } from "./lib/session.js";
import { lastTurn } from "./lib/transcript.js";
import { redact } from "./lib/redact.js";
/** Ends rules whose condition is met, flags rules whose folder is gone, and rewrites CLAUDE.md. */
function refresh(root, store) {
    importWrittenRules(root, store, whoAmI(root));
    const ended = [];
    const stale = [];
    for (const r of active(store)) {
        const v = evaluate(root, r);
        if (v.ended) {
            endRule(r, v.reason || "its condition was met");
            ended.push({ rule: r, reason: r.endedReason });
            continue;
        }
        const globs = [...(r.where || []), ...(r.guard?.tool === "Edit" ? [r.guard.glob] : [])];
        const gone = globs.filter((g) => !globBaseExists(root, g));
        if (gone.length) {
            if (!r.stale)
                stale.push(r);
            r.stale = `${gone.join(", ")} no longer exists`;
        }
        else if (r.stale) {
            delete r.stale;
        }
    }
    const changed = sync(root, store);
    return { ended, stale, changed };
}
function short(r) {
    return `"${r.text}"`;
}
const RECORD_HELP = "house-rule: <the rule, as an instruction> | why: <the reason given> | who: <only if someone other than the user decided it> | where: <folder or glob, only if it applies there only> | task: <kind of task, only if it applies to that task only> | until: <end condition, if any> | block: <command or path, only if it must never happen> | replaces: <the old rule it updates, if any>";
// ---------------------------------------------------------------- SessionStart
function sessionStart(input, root) {
    const store = load(root);
    sweepState(root);
    const state = loadState(root, input.session_id);
    if (input.source !== "resume")
        state.shown = []; // new context: scoped rules may be shown again
    saveState(root, input.session_id, state);
    const { ended, stale } = refresh(root, store);
    save(root, store);
    const live = active(store);
    const everywhere = live.filter((r) => !r.where?.length && !r.task?.length && r.source !== "CLAUDE.md");
    const scoped = live.filter((r) => r.where?.length || r.task?.length);
    const guards = live.filter((r) => r.guard);
    const textConds = live.filter((r) => r.until?.kind === "text");
    const staleAll = live.filter((r) => r.stale);
    const lines = staleLines(root);
    const ctx = [];
    ctx.push("# house-rules: project memory");
    ctx.push(`This project's agreed rules are kept by the house-rules plugin: ${everywhere.length} apply everywhere (in CLAUDE.md), ${scoped.length} apply only in certain folders or tasks (shown to you when you work there), ${guards.length} are enforced by a hook.`);
    ctx.push("");
    ctx.push("When the user states something that should outlast this session — a rule, a decision, a convention, a correction of something you did, or \"don't do X until Y\" — end your reply with one line per rule, exactly in this form (leave out fields you don't know, never invent a reason):");
    ctx.push(RECORD_HELP);
    ctx.push("If the user says a rule no longer applies, write: house-rule-ended: <the rule> | why: <reason>");
    ctx.push("Don't record one-off task instructions. Never put a secret, key, token or .env value in a record.");
    if (ended.length) {
        ctx.push("");
        ctx.push("Rules that ended since the last session (they no longer apply):");
        for (const e of ended)
            ctx.push(`- ${short(e.rule)}: ${e.reason}`);
    }
    if (staleAll.length || lines.length) {
        ctx.push("");
        ctx.push("These instructions may have gone stale because the code moved. Mention them to the user and offer to update or remove them:");
        for (const r of staleAll)
            ctx.push(`- house rule ${short(r)}: ${r.stale}`);
        for (const l of lines)
            ctx.push(`- CLAUDE.md line ${l.n} "${l.text}": ${l.why}`);
    }
    if (textConds.length) {
        ctx.push("");
        ctx.push("These rules end on a condition the plugin cannot check. If you learn it is met, write a house-rule-ended line:");
        for (const r of textConds)
            ctx.push(`- ${short(r)} ${r.until.raw}`);
    }
    const notes = [];
    if (ended.length)
        notes.push(`${ended.length} rule(s) ended: ${ended.map((e) => short(e.rule)).join(", ")}`);
    if (stale.length || lines.length)
        notes.push(`${stale.length + lines.length} instruction(s) may be stale`);
    respond({
        ...(notes.length ? { systemMessage: `house-rules: ${notes.join("; ")}` } : {}),
        hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: ctx.join("\n") },
    });
}
// ---------------------------------------------------------------- UserPromptSubmit
/** Brings up task rules when the prompt is about that task, and folder rules when it names a path there. */
function userPrompt(input, root) {
    const prompt = String(input.prompt || "");
    if (!prompt.trim())
        return;
    const store = load(root);
    const state = loadState(root, input.session_id);
    const lower = prompt.toLowerCase();
    const paths = (pathsIn(prompt) || []).map((p) => (toGlob(root, p) || p).replace(/\/\*\*$/, "/x"));
    const hits = active(store).filter((r) => {
        if (state.shown.includes(r.id))
            return false;
        if (r.task?.length && r.task.some((t) => lower.includes(t)))
            return !r.where?.length || paths.some((p) => matchesAny(p, r.where));
        if (!r.task?.length && r.where?.length)
            return paths.some((p) => matchesAny(p, r.where));
        return false;
    });
    if (!hits.length)
        return;
    state.shown.push(...hits.map((r) => r.id));
    saveState(root, input.session_id, state);
    respond({
        hookSpecificOutput: {
            hookEventName: "UserPromptSubmit",
            additionalContext: ["House rules for this task (house-rules plugin):", ...hits.map((r) => `- ${describe(r)}${r.where ? ` [applies to ${r.where.join(", ")}]` : ""}`)].join("\n"),
        },
    });
}
// ---------------------------------------------------------------- PreToolUse
const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
function deny(reason) {
    respond({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } });
}
function preTool(input, root) {
    const tool = input.tool_name || "";
    const ti = input.tool_input || {};
    const store = load(root);
    let dirty = false;
    const stillOn = (r) => {
        const v = evaluate(root, r);
        if (!v.ended)
            return true;
        endRule(r, v.reason || "its condition was met");
        dirty = true;
        return false;
    };
    const finish = () => {
        if (dirty) {
            sync(root, store);
            save(root, store);
        }
    };
    const blocked = (r, what) => {
        r.broken = (r.broken || 0) + 1;
        r.lastBroken = new Date().toISOString();
        dirty = true;
        finish();
        const from = r.source === "CLAUDE.md" ? "written in CLAUDE.md" : `agreed by ${r.who} on ${r.when.slice(0, 10)}`;
        deny(`Blocked by house-rules: ${what} breaks the house rule "${r.text}" (${from}${r.why ? `; why: ${r.why}` : ""}${r.until ? `; holds ${r.until.raw}` : ""}). ` +
            `Do it another way that follows the rule, or ask the user whether the rule still applies.`);
    };
    if (tool === "Bash") {
        const cmd = String(ti.command || "");
        for (const r of active(store)) {
            if (r.guard?.tool === "Bash" && commandMatches(cmd, r.guard.pattern) && stillOn(r))
                return blocked(r, `\`${r.guard.pattern}\``);
        }
        for (const r of active(store)) {
            if (!r.failed || normalize(cmd) !== normalize(r.failed))
                continue;
            if (r.worked || (r.fails || 0) >= 3) {
                r.broken = (r.broken || 0) + 1;
                dirty = true;
                finish();
                return deny(`house-rules: \`${r.failed}\` has failed in this project before (${r.error || "error"})` +
                    (r.worked ? `; what worked was \`${r.worked}\`. Use that instead.` : `, ${r.fails} times. Find out why before running it again.`));
            }
        }
        return finish();
    }
    if (EDIT_TOOLS.has(tool)) {
        const file = String(ti.file_path || ti.notebook_path || "");
        if (!file)
            return finish();
        const rel = relPath(root, file);
        if (rel.startsWith("..") || rel.startsWith(".claude/house-rules/"))
            return finish();
        for (const r of active(store)) {
            if (r.guard?.tool === "Edit" && matchesAny(rel, [r.guard.glob]) && stillOn(r))
                return blocked(r, `editing ${rel}`);
        }
        const state = loadState(root, input.session_id);
        const hits = active(store).filter((r) => !r.guard && r.where?.length && !state.shown.includes(r.id) && matchesAny(rel, r.where) && stillOn(r));
        finish();
        if (!hits.length)
            return;
        state.shown.push(...hits.map((r) => r.id));
        saveState(root, input.session_id, state);
        respond({
            hookSpecificOutput: {
                hookEventName: "PreToolUse",
                additionalContext: [`House rules for ${rel} (house-rules plugin):`, ...hits.map((r) => `- ${describe(r)}`)].join("\n"),
            },
        });
        return;
    }
    finish();
}
// ---------------------------------------------------------------- learning from failures
const READ_ONLY = new Set(["ls", "cat", "head", "tail", "grep", "rg", "find", "fd", "test", "[", "diff", "which", "command", "type", "echo", "pwd", "wc", "stat", "file", "true", "false", "sleep", "cd"]);
function normalize(cmd) {
    return cmd.trim().replace(/\s+/g, " ").replace(/\s*2>&1$/, "");
}
function mainTokens(cmd) {
    const GENERIC = new Set(["npm", "npx", "pnpm", "yarn", "bun", "run", "exec", "node", "python", "python3", "uv", "poetry", "sudo", "env", "cd", "and", "the", "dlx"]);
    return cmd
        .toLowerCase()
        .split(/[\s:]+/)
        .filter((t) => t && !t.startsWith("-") && !GENERIC.has(t) && t.length >= 3 && !/^[|&;><]/.test(t));
}
function related(a, b) {
    const A = new Set(mainTokens(a));
    return mainTokens(b).some((t) => A.has(t));
}
function readOnly(cmd) {
    const first = cmd.trim().split(/\s+/)[0]?.replace(/^.*\//, "") || "";
    if (READ_ONLY.has(first))
        return true;
    return /^git\s+(status|diff|log|show|branch|rev-parse|ls-files|grep|blame|remote)\b/.test(cmd.trim());
}
function firstError(error) {
    const lines = String(error || "")
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l && !/^exit code \d+$/i.test(l) && !/^>/.test(l) && !/^npm (?:err!|error) (?:a complete log|code|path|command|errno|cwd)\b/i.test(l));
    const pick = lines.find((l) => /error|not found|cannot|can't|failed|refused|missing|denied|unknown|no such|requires?|invalid/i.test(l)) || lines[0] || "";
    return redact(pick.slice(0, 200));
}
function lessonFor(store, cmd) {
    return active(store).find((r) => r.failed && normalize(r.failed) === normalize(cmd));
}
/** A failure that has a fix, or that keeps happening, becomes a lesson in rules.json and CLAUDE.md. */
function learn(store, root, f, worked) {
    const existing = lessonFor(store, f.command);
    if (existing) {
        existing.fails = Math.max(existing.fails || 0, f.count);
        if (worked) {
            existing.worked = worked;
            existing.text = `Use \`${worked}\`, not \`${f.command}\`, which fails here`;
        }
        return existing;
    }
    const rule = {
        id: Math.random().toString(16).slice(2, 10),
        text: worked ? `Use \`${worked}\`, not \`${f.command}\`, which fails here` : `\`${f.command}\` fails in this project; find out why before running it again`,
        why: f.error ? `it failed with: ${f.error}` : undefined,
        who: "house-rules, from a failed command",
        when: new Date().toISOString(),
        source: "failure",
        status: "active",
        failed: f.command,
        error: f.error,
        fails: f.count,
        worked,
    };
    // A lesson never replaces a rule someone agreed on: it only sits next to it.
    store.rules.push(rule);
    return rule;
}
function postToolFailure(input, root) {
    if (input.tool_name !== "Bash" || input.is_interrupt)
        return;
    const cmd = normalize(String(input.tool_input?.command || ""));
    const error = String(input.error || "");
    if (!cmd || readOnly(cmd) || /house-rules|blocked by hook|hook (?:denied|blocked)/i.test(error))
        return;
    const state = loadState(root, input.session_id);
    let f = state.failures.find((x) => x.command === cmd);
    if (f) {
        f.count++;
        f.at = new Date().toISOString();
    }
    else {
        f = { command: cmd, error: firstError(error), at: new Date().toISOString(), count: 1 };
        state.failures.push(f);
    }
    const store = load(root);
    const lesson = lessonFor(store, cmd);
    let note = "";
    if (lesson) {
        lesson.fails = (lesson.fails || 0) + 1;
        note = lesson.worked ? `house-rules: this command failed before in this project too. What worked then: \`${lesson.worked}\`.` : `house-rules: this command has now failed ${lesson.fails} times in this project.`;
    }
    else if (f.count >= 2) {
        learn(store, root, f);
        note = `house-rules: \`${cmd}\` failed twice; kept as a lesson so the next session doesn't repeat it. If you find the command that works, run it and it will be kept too.`;
    }
    saveState(root, input.session_id, state);
    if (lesson || f.count >= 2) {
        sync(root, store);
        save(root, store);
    }
    if (note)
        respond({ hookSpecificOutput: { hookEventName: "PostToolUseFailure", additionalContext: note } });
}
function postTool(input, root) {
    if (input.tool_name !== "Bash")
        return;
    const cmd = normalize(String(input.tool_input?.command || ""));
    if (!cmd || readOnly(cmd))
        return;
    const state = loadState(root, input.session_id);
    const store = load(root);
    let dirty = false;
    // The command works now: an old "this fails" lesson about it is no longer true.
    const old = lessonFor(store, cmd);
    if (old) {
        endRule(old, `\`${cmd}\` works again`);
        dirty = true;
    }
    const recent = Date.now() - 20 * 60 * 1000;
    const fixed = state.failures.filter((f) => f.command !== cmd && new Date(f.at).getTime() > recent && related(f.command, cmd));
    for (const f of fixed)
        learn(store, root, f, cmd);
    if (fixed.length) {
        state.failures = state.failures.filter((f) => !fixed.includes(f));
        saveState(root, input.session_id, state);
        dirty = true;
    }
    if (dirty) {
        sync(root, store);
        save(root, store);
    }
    if (fixed.length) {
        respond({
            hookSpecificOutput: {
                hookEventName: "PostToolUse",
                additionalContext: `house-rules: kept a lesson — ${fixed.map((f) => `use \`${cmd}\`, not \`${f.command}\``).join("; ")}.`,
            },
        });
    }
}
// ---------------------------------------------------------------- Stop
function stop(input, root) {
    const store = load(root);
    const who = whoAmI(root);
    const turn = lastTurn(input.transcript_path, input.last_assistant_message);
    const kept = [];
    const conflicts = [];
    // Rules the user ended
    for (const m of `${turn.assistant}\n${turn.user}`.matchAll(/^[\s>*-]*`?house[- ]rule[- ]ended:\s*(.+?)`?\s*$/gim)) {
        const [what, ...rest] = m[1].split(/\s+\|\s+/);
        const why = rest.map((p) => p.replace(/^why:\s*/i, "")).join("; ");
        let top;
        let score = 0.5;
        for (const r of active(store)) {
            const s = overlap(r.text, what);
            if (s >= score) {
                score = s;
                top = r;
            }
        }
        if (top) {
            endRule(top, why ? redact(why) : "the user said it no longer applies");
            kept.push(`ended ${short(top)}`);
        }
    }
    // New rules: Claude's records first; the person's own words only when there are none.
    let drafts = [...parseRecords(turn.assistant), ...parseRecords(turn.user)];
    let source = "records";
    if (!drafts.length) {
        drafts = heuristicDrafts(turn.user).filter(strongEnough);
        source = "words";
    }
    for (const d of drafts) {
        if (source === "words")
            d.quote = d.quote || d.text;
        else
            d.quote = d.quote || bestQuote(turn.user, d.text);
        const rule = toRule(d, { root, who, source: "conversation" });
        const res = addRule(store, rule, d.replaces);
        if (res.kind === "duplicate")
            continue;
        kept.push(`kept ${short(rule)}${res.replaced ? ` (replaces ${short(res.replaced)})` : ""}`);
        if (!rule.where?.length && !rule.task?.length) {
            const line = conflictingLine(root, rule);
            if (line) {
                // Same topic: the edited line becomes the rule's home, so the section doesn't repeat it.
                if (line.kind === "same-topic")
                    rule.claudeMdLine = `(updates CLAUDE.md line ${line.n})`;
                conflicts.push({ rule, line });
            }
        }
    }
    const { ended } = refresh(root, store);
    for (const e of ended)
        kept.push(`ended ${short(e.rule)}: ${e.reason}`);
    save(root, store);
    const out = {};
    if (kept.length)
        out.systemMessage = `house-rules: ${kept.join("; ")}`;
    if (conflicts.length && !input.stop_hook_active) {
        out.decision = "block";
        out.reason =
            "house-rules: the rule just agreed makes a line the user already has in CLAUDE.md out of date. Edit that line in place (keep it one line) instead of leaving two lines that disagree:\n" +
                conflicts
                    .map((c) => c.line.kind === "same-topic"
                    ? `- CLAUDE.md line ${c.line.n}: "${c.line.text.trim()}" → rewrite it to state the new rule: "${c.rule.text}"${c.rule.why ? ` (why: ${c.rule.why})` : ""}`
                    : `- CLAUDE.md line ${c.line.n}: "${c.line.text.trim()}" tells Claude to run something the new rule "${c.rule.text}" blocks → rewrite the command so it follows the rule`)
                    .join("\n") +
                "\nThen stop. Don't write another house-rule line for it.";
    }
    if (Object.keys(out).length)
        respond(out);
}
/** Words alone are a weak signal: keep only lasting-sounding rules, or ones with a reason, an end or a target. */
function strongEnough(d) {
    const s = d.quote || d.text;
    if (/\b(always|never|from now on|going forward|remember|we (?:decided|agreed)|in this (?:project|repo|codebase)|stick (?:to|with)|no longer|instead of|convention)\b/i.test(s))
        return true;
    return !!(d.why || d.until || d.block || d.where?.length);
}
function bestQuote(userText, rule) {
    let top;
    let score = 0.3;
    for (const s of userText.split(/(?<=[.!?])\s+|\n+/)) {
        const o = overlap(s, rule);
        if (o >= score) {
            score = o;
            top = s.trim();
        }
    }
    return top;
}
// ---------------------------------------------------------------- PreCompact
function preCompact(input, root) {
    // Save what this session learned before the conversation is compacted.
    const state = loadState(root, input.session_id);
    const store = load(root);
    let dirty = false;
    for (const f of state.failures) {
        if (f.count >= 2 && !lessonFor(store, f.command)) {
            learn(store, root, f);
            dirty = true;
        }
    }
    if (dirty) {
        sync(root, store);
        save(root, store);
    }
    // Rules folder- or task-scoped may be shown again after compaction.
    state.shown = [];
    saveState(root, input.session_id, state);
    process.stdout.write("Keep every `house-rule:` and `house-rule-ended:` line from the conversation verbatim in the summary.");
}
// ---------------------------------------------------------------- CLI for slash commands
function list(root) {
    const store = load(root);
    const live = active(store);
    const out = [];
    out.push(`house-rules: ${live.length} active rule(s) in .claude/house-rules/rules.json`);
    for (const r of live) {
        out.push(`\n[${r.id}] ${r.text}`);
        if (r.why)
            out.push(`  why: ${r.why}`);
        out.push(`  from: ${r.who}, ${r.when.slice(0, 10)} (${r.source})`);
        if (r.quote)
            out.push(`  words: "${r.quote}"`);
        out.push(`  applies: ${r.where?.join(", ") || (r.task ? "" : "everywhere")}${r.task ? ` tasks: ${r.task.join(", ")}` : ""}`);
        if (r.until)
            out.push(`  until: ${r.until.raw}`);
        if (r.guard)
            out.push(`  blocks: ${r.guard.tool === "Bash" ? `\`${r.guard.pattern}\`` : `edits to ${r.guard.glob}`}${r.broken ? ` (blocked ${r.broken} time(s))` : ""}`);
        if (r.failed)
            out.push(`  failed: \`${r.failed}\` ${r.fails || 1} time(s)${r.worked ? `; worked: \`${r.worked}\`` : ""}`);
        if (r.stale)
            out.push(`  possibly stale: ${r.stale}`);
    }
    const old = store.rules.filter((r) => r.status !== "active").slice(-10);
    if (old.length) {
        out.push(`\nRecently ended or replaced:`);
        for (const r of old)
            out.push(`- [${r.id}] ${r.text} — ${r.status}: ${r.endedReason || ""}`);
    }
    console.log(out.join("\n"));
}
function forget(root, what) {
    const store = load(root);
    const q = what.trim();
    let r = active(store).find((x) => x.id === q);
    if (!r) {
        let score = 0.4;
        for (const x of active(store)) {
            const s = overlap(x.text, q);
            if (s >= score) {
                score = s;
                r = x;
            }
        }
    }
    if (!r) {
        console.log(`house-rules: no active rule matches "${q}". Run /house-rules:rules to see them.`);
        return;
    }
    endRule(r, "the user asked to forget it");
    sync(root, store);
    save(root, store);
    console.log(`house-rules: ended "${r.text}" [${r.id}]. It stays in rules.json as history.`);
}
// ---------------------------------------------------------------- dispatch
const HANDLERS = {
    "session-start": sessionStart,
    "user-prompt": userPrompt,
    "pre-tool": preTool,
    "post-tool": postTool,
    "post-tool-failure": postToolFailure,
    stop,
    "pre-compact": preCompact,
};
function main() {
    const [cmd, ...args] = process.argv.slice(2);
    if (cmd === "list" || cmd === "forget") {
        const root = projectRoot();
        if (cmd === "list")
            list(root);
        else
            forget(root, args.join(" "));
        return;
    }
    const handler = HANDLERS[cmd];
    if (!handler)
        return;
    const input = readInput();
    const root = projectRoot(input.cwd);
    try {
        handler(input, root);
    }
    catch (err) {
        logError(root, cmd, err);
    }
}
main();
