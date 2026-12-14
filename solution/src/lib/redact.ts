// Nothing the plugin keeps may hold a secret. Every string goes through redact()
// before it is written to rules.json, CLAUDE.md or the session state.

const SECRET = "[secret removed]";

const PATTERNS: Array<[RegExp, string]> = [
  // API keys and tokens with a known shape
  [/\bsk-(?:ant-)?[A-Za-z0-9_-]{20,}/g, SECRET],
  [/\b(?:ghp|gho|ghs|ghu|ghr)_[A-Za-z0-9]{30,}/g, SECRET],
  [/\bgithub_pat_[A-Za-z0-9_]{30,}/g, SECRET],
  [/\bnpm_[A-Za-z0-9]{30,}/g, SECRET],
  [/\bAKIA[0-9A-Z]{16}\b/g, SECRET],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/g, SECRET],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, SECRET],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, SECRET],
  // user:password@host in a URL
  [/\b([a-z][a-z0-9+.-]*:\/\/)[^\/\s:@]+:[^\/\s@]+@/gi, `$1${SECRET}@`],
  // "Bearer <token>"
  [/\b([Bb]earer)\s+[A-Za-z0-9._~+\/=-]{16,}/g, `$1 ${SECRET}`],
  // NAME_KEY=value, password: value, and so on
  [
    /\b([A-Za-z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|PWD|CREDENTIALS?|AUTH|PRIVATE)[A-Za-z0-9_]*)(\s*[=:]\s*)("[^"]*"|'[^']*'|[^\s,;]+)/gi,
    `$1$2${SECRET}`,
  ],
  // An upper-case env assignment with a long value, as found in a .env file
  [/\b([A-Z][A-Z0-9_]{2,})=([^\s]{12,})/g, `$1=${SECRET}`],
  // Any long run of mixed letters and digits that looks random
  [/\b(?=[A-Za-z0-9_+\/-]*\d)(?=[A-Za-z0-9_+\/-]*[A-Za-z])[A-Za-z0-9_+\/-]{32,}={0,2}/g, SECRET],
];

export function redact(text: string): string;
export function redact(text: string | undefined): string | undefined;
export function redact(text: string | undefined): string | undefined {
  if (text === undefined) return undefined;
  let out = text;
  for (const [re, rep] of PATTERNS) out = out.replace(re, rep);
  return out;
}

export function hasSecret(text: string): boolean {
  return redact(text) !== text;
}
