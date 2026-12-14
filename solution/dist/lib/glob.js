// Folder scopes ("where a rule applies") are globs relative to the project root.
import { existsSync, statSync } from "node:fs";
import { join, relative, isAbsolute } from "node:path";
export function globToRegex(glob) {
    let re = "";
    for (let i = 0; i < glob.length; i++) {
        const c = glob[i];
        if (c === "*") {
            if (glob[i + 1] === "*") {
                i++;
                if (glob[i + 1] === "/") {
                    i++;
                    re += "(?:.*/)?";
                }
                else {
                    re += ".*";
                }
            }
            else {
                re += "[^/]*";
            }
        }
        else if (c === "?") {
            re += "[^/]";
        }
        else {
            re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
        }
    }
    return new RegExp(`^${re}$`);
}
export function matchesAny(relPath, globs) {
    if (!globs?.length)
        return false;
    return globs.some((g) => globToRegex(g).test(relPath));
}
/** A file path from a tool call, made relative to the project root with forward slashes. */
export function relPath(root, file) {
    const abs = isAbsolute(file) ? file : join(root, file);
    return relative(root, abs).split("\\").join("/");
}
/**
 * Turns what a person wrote ("src/checkout", "`auth.ts`", "the docs/ folder") into a glob:
 * a folder becomes "folder/**", a file stays a file, a bare file name matches anywhere.
 */
export function toGlob(root, raw) {
    let p = raw.trim().replace(/^[`'"(]+|[`'"),.;:]+$/g, "").replace(/^\.\//, "").replace(/^@/, "");
    if (!p || /\s/.test(p) || /^[a-z]+:\/\//i.test(p) || p === "/" || p === ".")
        return null;
    if (p.startsWith("/"))
        p = p.slice(1);
    if (p.includes("*"))
        return p;
    const full = join(root, p);
    if (existsSync(full)) {
        try {
            return statSync(full).isDirectory() ? `${p.replace(/\/$/, "")}/**` : p;
        }
        catch {
            return p;
        }
    }
    if (p.endsWith("/"))
        return `${p.replace(/\/$/, "")}/**`;
    const last = p.split("/").pop() || p;
    if (/\.[a-z0-9]{1,6}$/i.test(last))
        return p.includes("/") ? p : `**/${p}`;
    return p.includes("/") ? `${p}/**` : null;
}
/** The folder a "folder/**" glob covers, or null when the glob is not a plain folder. */
export function globFolder(glob) {
    const m = /^([^*?]+)\/\*\*$/.exec(glob);
    return m ? m[1] : null;
}
/** True when the path a glob is anchored to still exists (used to notice stale rules). */
export function globBaseExists(root, glob) {
    const base = glob.split(/[*?]/)[0].replace(/\/$/, "");
    if (!base || glob.startsWith("**"))
        return true;
    return existsSync(join(root, base));
}
