// "Until" conditions: when a rule ends by itself. Parsed from the person's words,
// then checked against the project (git branches and tags, files, the date).
import { existsSync } from "node:fs";
import { join } from "node:path";
import { git, today, localDate } from "./util.js";
const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const NAME = "`?([A-Za-z0-9][\\w./-]*?)`?";
export function parseUntil(text, now = new Date()) {
    const t = text.replace(/\s+/g, " ");
    let m;
    if ((m = new RegExp(`\\b(?:until|till|before|unless) (?:the |our |my )?${NAME} (?:branch |pr |pull request |work )?(?:is |gets |has been |get |are |have been )?merged`, "i").exec(t))) {
        return { kind: "merged", value: m[1], raw: m[0] };
    }
    if ((m = /\b(?:until|till|before) (?:we )?(?:release|ship|tag|cut|publish) `?v?(\d+(?:\.\d+)+)`?/i.exec(t)) ||
        (m = /\b(?:until|till|before) (?:the )?(?:release |version )?`?v?(\d+(?:\.\d+)+)`? (?:ships|is (?:released|out|shipped|tagged|live)|goes out|lands)/i.exec(t))) {
        return { kind: "tag", value: m[1], raw: m[0] };
    }
    if ((m = /\b(?:until|till|before) (?:the )?(?:next )?(?:release|launch|version|deploy) (?:ships|is (?:out|released|shipped|tagged|done|live)|goes out|lands|happens)|\b(?:until|till) we (?:ship|release)\b|\b(?:until|till) (?:after )?the (?:next )?release\b/i.exec(t))) {
        return { kind: "next-tag", value: "", raw: m[0] };
    }
    if ((m = new RegExp(`\\b(?:until|till) ${NAME} (?:exists|is added|is created|lands|is in place)`, "i").exec(t))) {
        return { kind: "exists", value: m[1], raw: m[0] };
    }
    if ((m = new RegExp(`\\b(?:until|till) ${NAME} (?:is |gets |has been )?(?:removed|deleted|gone)`, "i").exec(t))) {
        return { kind: "gone", value: m[1], raw: m[0] };
    }
    if ((m = /\b(?:until|till|through|before) (\d{4}-\d{2}-\d{2})/i.exec(t))) {
        return { kind: "date", value: m[1], raw: m[0] };
    }
    if ((m = /\b(?:until|till) tomorrow\b/i.exec(t))) {
        const d = new Date(now);
        return { kind: "date", value: localDate(d), raw: m[0] };
    }
    if ((m = /\b(?:for today|just today|today only|only today|until tonight|until the end of (?:the )?day|until end of day|until eod)\b/i.exec(t))) {
        return { kind: "date", value: localDate(now), raw: m[0] };
    }
    if ((m = /\b(?:until|till) (?:the )?end of (?:the |this )?week\b|\bthis week only\b|\bfor this week\b/i.exec(t))) {
        const d = new Date(now);
        d.setDate(d.getDate() + ((7 - d.getDay()) % 7));
        return { kind: "date", value: localDate(d), raw: m[0] };
    }
    if ((m = new RegExp(`\\b(?:until|till) (?:next )?(${WEEKDAYS.join("|")})\\b`, "i").exec(t))) {
        const target = WEEKDAYS.indexOf(m[1].toLowerCase());
        const d = new Date(now);
        // "until Friday": the rule holds through Thursday and ends on Friday.
        d.setDate(d.getDate() + (((target - d.getDay() + 7) % 7) || 7) - 1);
        return { kind: "date", value: localDate(d), raw: m[0] };
    }
    if ((m = /\b(?:until|till) ([^.,;!?]{3,60})/i.exec(t))) {
        return { kind: "text", value: m[1].trim(), raw: m[0].trim() };
    }
    return undefined;
}
/** Facts recorded when the rule is made, so "merged" can tell new work from an empty branch. */
export function prepareUntil(root, until) {
    if (until?.kind === "merged") {
        const branch = findBranch(root, until.value);
        const base = baseRef(root);
        if (branch && base) {
            const ahead = Number(git(root, ["rev-list", "--count", `${base}..${branch}`]) ?? "0");
            until.aheadAtStart = Number.isFinite(ahead) ? ahead : 0;
        }
    }
    return until;
}
export function evaluate(root, rule, now = new Date()) {
    const u = rule.until;
    if (!u)
        return { ended: false };
    switch (u.kind) {
        case "date":
            return today() > u.value || localDate(now) > u.value
                ? { ended: true, reason: `its end date (${u.value}) has passed` }
                : { ended: false };
        case "exists":
            return existsSync(join(root, u.value)) ? { ended: true, reason: `${u.value} now exists` } : { ended: false };
        case "gone":
            return existsSync(join(root, u.value)) ? { ended: false } : { ended: true, reason: `${u.value} is gone` };
        case "tag": {
            const tags = (git(root, ["tag", "--list"]) || "").split("\n").map((s) => s.trim().replace(/^v/i, ""));
            const want = u.value.replace(/^v/i, "");
            return tags.some((t) => t === want || t.startsWith(want + "."))
                ? { ended: true, reason: `version ${u.value} is tagged` }
                : { ended: false };
        }
        case "next-tag": {
            const out = git(root, ["for-each-ref", "refs/tags", "--format=%(refname:short) %(creatordate:iso-strict)"]) || "";
            for (const line of out.split("\n")) {
                const [name, date] = line.split(" ");
                if (name && date && new Date(date).getTime() > new Date(rule.when).getTime()) {
                    return { ended: true, reason: `a release was tagged (${name})` };
                }
            }
            return { ended: false };
        }
        case "merged":
            return mergedVerdict(root, rule, u);
        default:
            return { ended: false };
    }
}
function baseRef(root) {
    const remoteHead = git(root, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]);
    if (remoteHead)
        return remoteHead;
    for (const b of ["main", "master", "trunk", "develop"]) {
        if (git(root, ["rev-parse", "--verify", "--quiet", `refs/heads/${b}`]))
            return b;
    }
    return git(root, ["rev-parse", "--abbrev-ref", "HEAD"]);
}
function findBranch(root, name) {
    const out = git(root, ["for-each-ref", "--format=%(refname:short)", "refs/heads", "refs/remotes"]) || "";
    const want = name.toLowerCase();
    const all = out.split("\n").filter(Boolean);
    return (all.find((b) => b.toLowerCase() === want) ||
        all.find((b) => b.toLowerCase().endsWith("/" + want)) ||
        all.find((b) => b.toLowerCase().includes(want)) ||
        null);
}
function mergedVerdict(root, rule, u) {
    const base = baseRef(root);
    if (!base)
        return { ended: false };
    // A merge commit on the main line that names the branch, made after the rule.
    const log = git(root, ["log", base, "--merges", `--since=${rule.when}`, "-i", "--fixed-strings", `--grep=${u.value}`, "--format=%h %s"]);
    if (log)
        return { ended: true, reason: `${u.value} was merged (${log.split("\n")[0]})` };
    const branch = findBranch(root, u.value);
    if (!branch)
        return { ended: false };
    const ahead = Number(git(root, ["rev-list", "--count", `${base}..${branch}`]) ?? "-1");
    const tip = git(root, ["rev-parse", branch]);
    const baseTip = git(root, ["rev-parse", base]);
    if (ahead === 0 && branch !== base && ((u.aheadAtStart ?? 0) > 0 || (tip && baseTip && tip !== baseTip))) {
        return { ended: true, reason: `${branch} is merged into ${base}` };
    }
    return { ended: false };
}
