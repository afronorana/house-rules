// Finding rules in a conversation turn. Two ways in:
//  1. Records: Claude writes "house-rule: <rule> | why: … | where: …" at the end of a reply
//     (the session-start context and the remember skill ask it to). Precise, no model call by us.
//  2. Plain words: a fallback that spots "always / never / don't … because …" in the person's
//     own message, for when Claude didn't write a record.
import type { Guard, Rule, Source } from "./store.js";
import { newId } from "./store.js";
import { parseUntil, prepareUntil } from "./conditions.js";
import { toGlob } from "./glob.js";
import { redact } from "./redact.js";

export interface Draft {
  text: string;
  why?: string;
  who?: string;
  where?: string[];
  task?: string[];
  until?: string;
  block?: string;
  replaces?: string;
  quote?: string;
}

/** Commands people name in "never run X" / "don't use X". */
export const KNOWN_CLI = new Set(
  (
    "npm npx yarn pnpm bun bunx deno node python python3 pip pip3 uv poetry pipenv pytest ruby bundle rake rails " +
    "go cargo rustc make cmake gradle gradlew mvn mvnw dotnet java javac php composer mix elixir iex " +
    "git gh docker docker-compose kubectl helm terraform aws gcloud az firebase vercel netlify heroku " +
    "jest vitest mocha playwright cypress tsc eslint prettier biome rm curl wget brew sudo chmod chown " +
    "psql mysql sqlite3 redis-cli prisma drizzle-kit alembic flyway knex sequelize webpack vite next nuxt expo"
  ).split(" "),
);

// ---------- 1. records ----------

const RECORD = /^[\s>*-]*`?(?:📌\s*)?house[- ]rule:\s*(.+?)`?\s*$/gim;

export function parseRecords(text: string): Draft[] {
  const out: Draft[] = [];
  if (!text) return out;
  for (const m of text.matchAll(RECORD)) {
    const parts = m[1].split(/\s+\|\s+/);
    const d: Draft = { text: clean(parts.shift() || "") };
    for (const part of parts) {
      const kv = /^([a-z-]+)\s*:\s*(.*)$/i.exec(part.trim());
      if (!kv) continue;
      const key = kv[1].toLowerCase();
      const val = clean(kv[2]);
      if (!val || /^(none|n\/a|-|unknown)$/i.test(val)) continue;
      if (key === "why" || key === "because") d.why = val;
      else if (key === "who") d.who = val;
      else if (key === "where" || key === "scope" || key === "folder") d.where = list(val);
      else if (key === "task" || key === "when-task") d.task = list(val).map((s) => s.toLowerCase());
      else if (key === "until" || key === "ends") d.until = /^(until|till|before)\b/i.test(val) ? val : `until ${val}`;
      else if (key === "block") d.block = val.replace(/^`|`$/g, "");
      else if (key === "replaces") d.replaces = val;
    }
    if (d.text.length >= 3) out.push(d);
  }
  return out;
}

function list(v: string): string[] {
  return v.split(/\s*,\s*|\s+and\s+/).map((s) => s.replace(/^`|`$/g, "").trim()).filter(Boolean);
}

function clean(s: string): string {
  return s.replace(/\s+/g, " ").trim().replace(/^["']|["']$/g, "");
}

// ---------- 2. plain words ----------

const TRIGGER =
  /\b(always|never|don'?t|do not|must(?: not)?|make sure|from now on|going forward|remember(?: that)?|we (?:decided|agreed|use|prefer|always|never)|let'?s (?:always|not|never|keep|use|stick)|leave [^.]{1,60} alone|stop (?:using|running|doing|adding)|avoid|prefer|no longer|instead of|stick (?:to|with))\b/i;

const NOT_A_RULE = /^(?:can|could|would|will|should|do|does|did|is|are|what|why|how|where|when|which|who)\b/i;

const REASON = /\s*(?:,|;|—|–|-{1,2})?\s*\b(?:because|since|cause|so that|otherwise|the reason is|as it|as they|as we)\b\s*/i;

/** Rule-like sentences in the person's own message. */
export function heuristicDrafts(userText: string): Draft[] {
  const text = userText
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/<[^>]+>[\s\S]*?<\/[^>]+>/g, " ")
    .replace(/^\s*>.*$/gm, " ");
  const sentences = text
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const out: Draft[] = [];
  for (let s of sentences) {
    if (s.endsWith("?") || NOT_A_RULE.test(s)) continue;
    s = s.replace(/^(?:ok(?:ay)?|also|and|so|btw|fyi|note|please|hey|actually|no|oh)[,:!]?\s+/i, "");
    if (!TRIGGER.test(s)) continue;
    const n = s.split(/\s+/).length;
    if (n < 3 || n > 60) continue;
    const parts = s.split(REASON);
    const rule = parts[0].replace(/[.!]+$/, "").trim();
    const why = parts.length > 1 ? parts.slice(1).join(" ").replace(/[.!]+$/, "").trim() : undefined;
    const d: Draft = { text: capital(rule), why: why || undefined, quote: s };
    d.until = parseUntil(s)?.raw;
    d.where = pathsIn(rule);
    d.task = taskWords(s);
    d.block = blockTarget(rule);
    out.push(d);
  }
  return out;
}

function capital(s: string): string {
  return s ? s[0].toUpperCase() + s.slice(1) : s;
}

/** Paths and folders named in a sentence: `backticked`, or words with a slash or a file extension. */
export function pathsIn(s: string): string[] | undefined {
  const found = new Set<string>();
  for (const m of s.matchAll(/`([^`\s]+)`/g)) if (/[/.]/.test(m[1]) && !/^\.?\w+$/.test(m[1])) found.add(m[1]);
  for (const m of s.matchAll(/(?:^|\s)((?:\.{0,2}\/)?[\w@.-]+\/[\w@./*-]*|[\w-]+\.(?:tsx?|jsx?|mjs|cjs|py|rb|go|rs|java|kt|swift|php|cs|vue|svelte|css|scss|sql|ya?ml|json|toml|md))(?=[\s,.;:)]|$)/g)) {
    const p = m[1].replace(/[.,;:]+$/, "");
    if (!/^https?:/.test(p) && !/^(?:and|or)\//.test(p)) found.add(p);
  }
  // "in the checkout folder" / "the api directory"
  for (const m of s.matchAll(/\b(?:in|inside|under|to|the)\s+(?:the\s+)?`?([\w-]+)`?\s+(?:folder|directory|dir|module|package)\b/gi)) found.add(m[1] + "/");
  return found.size ? [...found] : undefined;
}

/** "when writing migrations" → ["migration"]: words for the kind of task a rule is for. */
export function taskWords(s: string): string[] | undefined {
  const m = /\b(?:when(?:ever)?|while|before) (?:you(?:'re| are)? |we(?:'re| are)? |i(?:'m| am)? )?(?:writing|adding|creating|editing|changing|working on|doing|touching|running|deploying|releasing|reviewing|naming|committing|making|cutting|bumping|upgrading|testing|debugging)\s+(?:a |an |the |any |new )?([\w -]{3,40}?)(?=[,.;!?]|\s+(?:always|never|don'?t|do not|make sure|use|please|you|we|check|run|add|keep)\b|$)/i.exec(s);
  if (!m) return undefined;
  const ws = m[1]
    .toLowerCase()
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !["the", "and", "for", "with", "code", "some", "new"].includes(w))
    .map((w) => w.replace(/(?:ies)$/, "y").replace(/(?<=[^s])s$/, ""));
  return ws.length ? ws : undefined;
}

/** What to block, from "never run `X`", "don't use npm", "don't touch src/legacy". */
export function blockTarget(s: string): string | undefined {
  const NEG = String.raw`(?:never|don'?t|do not|must not|mustn'?t|stop|avoid|no more|quit)`;
  let m = new RegExp(`\\b${NEG}\\s+(?:ever\\s+)?(?:run(?:ning)?|use|using|call(?:ing)?|execute|executing|invoke|type)\\s+\`([^\`]+)\``, "i").exec(s);
  if (m && isCommand(m[1], true)) return m[1].trim();
  m = new RegExp(`\\b${NEG}\\s+(?:ever\\s+)?(?:run(?:ning)?|use|using|call(?:ing)?)\\s+([a-z][\\w.-]*)(?:\\s+([a-z][\\w:-]*))?`, "i").exec(s);
  if (m && KNOWN_CLI.has(m[1].toLowerCase())) {
    const sub = m[2] && /^(?:install|add|run|publish|push|test|build|deploy|exec|start|ci|update|upgrade|reset|rebase|commit|migrate)$/i.test(m[2]) ? ` ${m[2]}` : "";
    return (m[1] + sub).toLowerCase();
  }
  m = new RegExp(`\\b${NEG}\\s+(?:touch(?:ing)?|edit(?:ing)?|modify(?:ing)?|chang(?:e|ing)|updat(?:e|ing)|writ(?:e|ing) to|rewrit(?:e|ing)|refactor(?:ing)?)\\s+(?:anything in\\s+|any(?:thing)? (?:file|files) in\\s+)?(?:the\\s+)?\`?([\\w@./*-]+)\`?`, "i").exec(s);
  if (m && /[/.*]/.test(m[1])) return m[1];
  m = /\bleave\s+(?:the\s+)?`?([\w@./*-]+\/[\w@./*-]*|[\w-]+\.[a-z]{1,5})`?\s+(?:\w+\s+){0,2}alone\b/i.exec(s);
  if (m) return m[1];
  return undefined;
}

function isCommand(s: string, backticked: boolean): boolean {
  const first = s.trim().split(/\s+/)[0]?.toLowerCase() || "";
  if (KNOWN_CLI.has(first)) return true;
  return backticked && /^[a-z][\w.-]*$/.test(first) && s.trim().includes(" ");
}

// ---------- turning a draft into a rule ----------

export interface Context {
  root: string;
  who: string;
  source: Source;
  now?: Date;
}

export function toRule(d: Draft, ctx: Context): Rule {
  const now = ctx.now || new Date();
  const text = redact(d.text);
  const rule: Rule = {
    id: newId(text),
    text,
    // The person who said it; someone they name as deciding it is kept next to them.
    who: redact(d.who && d.who.toLowerCase() !== ctx.who.toLowerCase() ? `${ctx.who} (for ${d.who})` : ctx.who),
    when: now.toISOString(),
    source: ctx.source,
    status: "active",
  };
  if (d.why) rule.why = redact(d.why);
  if (d.quote && d.quote !== d.text) rule.quote = redact(d.quote);
  const where = (d.where || []).map((p) => toGlob(ctx.root, p)).filter((g): g is string => !!g);
  if (where.length) rule.where = [...new Set(where)];
  if (d.task?.length) rule.task = d.task;
  const until = parseUntil(d.until || "", now) || parseUntil(d.quote || "", now) || (d.until ? { kind: "text" as const, value: d.until, raw: d.until } : undefined);
  if (until) rule.until = prepareUntil(ctx.root, until);
  const guard = toGuard(ctx.root, d.block);
  if (guard) rule.guard = guard;
  return rule;
}

export function toGuard(root: string, block: string | undefined): Guard | undefined {
  if (!block) return undefined;
  const b = block.trim().replace(/^`|`$/g, "");
  if (isCommand(b, true) || KNOWN_CLI.has(b.split(/\s+/)[0].toLowerCase())) return { tool: "Bash", pattern: b };
  const g = toGlob(root, b);
  if (g) return { tool: "Edit", glob: g };
  return undefined;
}

/** Does a shell command run what a guard forbids? Checks each part of a pipeline or && chain. */
export function commandMatches(command: string, pattern: string): boolean {
  const want = pattern.trim().toLowerCase().split(/\s+/);
  for (const seg of command.split(/&&|\|\||;|\||\n/)) {
    const toks = seg
      .trim()
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean);
    while (toks.length && (/^\w+=/.test(toks[0]) || ["sudo", "time", "exec", "command", "env", "nohup"].includes(toks[0]))) toks.shift();
    if (!toks.length || toks[0].replace(/^.*\//, "") !== want[0]) continue;
    if (want.slice(1).every((w) => toks.includes(w))) return true;
  }
  return false;
}

