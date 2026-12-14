// Per-session scratch state (gitignored): which scoped rules Claude has already been shown,
// and commands that failed and wait for a fix. Not project memory: lessons move to rules.json.
import { readFileSync, writeFileSync, mkdirSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { storeDir } from "./util.js";
import { redact } from "./redact.js";
function file(root, sessionId) {
    const id = (sessionId || "default").replace(/[^\w-]/g, "");
    return join(storeDir(root), ".state", `${id}.json`);
}
export function loadState(root, sessionId) {
    try {
        const s = JSON.parse(readFileSync(file(root, sessionId), "utf8"));
        return { shown: s.shown || [], failures: s.failures || [] };
    }
    catch {
        return { shown: [], failures: [] };
    }
}
export function saveState(root, sessionId, s) {
    const f = file(root, sessionId);
    mkdirSync(join(storeDir(root), ".state"), { recursive: true });
    for (const x of s.failures) {
        x.command = redact(x.command);
        x.error = redact(x.error);
    }
    writeFileSync(f, JSON.stringify(s, null, 2));
}
/** Drops state files older than a week. */
export function sweepState(root) {
    try {
        const dir = join(storeDir(root), ".state");
        const week = Date.now() - 7 * 864e5;
        for (const n of readdirSync(dir)) {
            if (!n.endsWith(".json"))
                continue;
            const p = join(dir, n);
            if (statSync(p).mtimeMs < week)
                unlinkSync(p);
        }
    }
    catch {
        /* no state yet */
    }
}
