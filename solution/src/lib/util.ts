// Small helpers shared by every hook: reading hook input, writing hook output,
// running git, and finding the project folder.
import { readFileSync, appendFileSync, mkdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";

export type HookInput = Record<string, any>;

export function readInput(): HookInput {
  try {
    const raw = readFileSync(0, "utf8");
    return raw.trim() ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

export function respond(obj: unknown): void {
  process.stdout.write(JSON.stringify(obj));
}

/** The project the session runs in: CLAUDE_PROJECT_DIR, else the git top level, else cwd. */
export function projectRoot(cwd?: string): string {
  if (process.env.CLAUDE_PROJECT_DIR) return process.env.CLAUDE_PROJECT_DIR;
  const base = cwd || process.cwd();
  return git(base, ["rev-parse", "--show-toplevel"]) || base;
}

/** Runs git and returns trimmed stdout, or null when git fails or isn't there. */
export function git(cwd: string, args: string[]): string | null {
  try {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5000,
    }).trim();
  } catch {
    return null;
  }
}

export function storeDir(root: string): string {
  return join(root, ".claude", "house-rules");
}

/** Hooks must never break the session: errors go to a log file, never to Claude. */
export function logError(root: string, where: string, err: unknown): void {
  try {
    const dir = join(storeDir(root), ".state");
    mkdirSync(dir, { recursive: true });
    const msg = err instanceof Error ? err.stack || err.message : String(err);
    appendFileSync(join(dir, "errors.log"), `${new Date().toISOString()} ${where}: ${msg}\n`);
  } catch {
    /* nothing else to do */
  }
}

export function today(): string {
  return localDate(new Date());
}

export function localDate(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** The person's name for "who said it": git user.name, else the login name. */
export function whoAmI(root: string): string {
  return git(root, ["config", "user.name"]) || process.env.USER || "the user";
}

const STOP = new Set(
  (
    "the a an and or but to of in on for with from by at as is are be been was were it its this that these those " +
    "we you i our your my me us they them he she his her do does did done not no don't dont never always " +
    "use using used please should must can will would just only also any all some every make sure from now " +
    "on then than when where what which who why how into out up down over about there here have has had " +
    "let's lets keep stop avoid instead rather run running file files code"
  ).split(" "),
);

/** Significant words of a sentence, for comparing two rules. */
export function words(text: string): Set<string> {
  const out = new Set<string>();
  for (const w of text.toLowerCase().split(/[^a-z0-9_./@-]+/)) {
    const t = w.replace(/^[./-]+|[./-]+$/g, "");
    if (t.length >= 3 && !STOP.has(t)) out.add(t);
  }
  return out;
}

/** Shared significant words. */
export function shared(a: string, b: string): number {
  const B = words(b);
  let n = 0;
  for (const w of words(a)) if (B.has(w)) n++;
  return n;
}

/** Near-identical texts: shared words over all words of both. */
export function sameText(a: string, b: string): boolean {
  const A = words(a);
  const B = words(b);
  const union = new Set([...A, ...B]).size;
  return union > 0 && shared(a, b) / union >= 0.9;
}

/** How much two texts are about the same thing: shared words over the shorter one's words. */
export function overlap(a: string, b: string): number {
  const A = words(a);
  const B = words(b);
  if (!A.size || !B.size) return 0;
  let shared = 0;
  for (const w of A) if (B.has(w)) shared++;
  return shared / Math.min(A.size, B.size);
}
