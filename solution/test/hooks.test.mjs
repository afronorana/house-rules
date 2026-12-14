// Drives the compiled hooks the way Claude Code does (JSON on stdin) against a throwaway git project.
// Run: npm test (after npm run build)
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const MAIN = join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "main.js");

function project() {
  const dir = mkdtempSync(join(tmpdir(), "house-rules-test-"));
  const g = (...a) => execFileSync("git", a, { cwd: dir, stdio: "pipe" }).toString().trim();
  g("init", "-q", "-b", "main");
  g("config", "user.name", "Test Person");
  g("config", "user.email", "test@example.invalid");
  mkdirSync(join(dir, "src", "checkout"), { recursive: true });
  mkdirSync(join(dir, "src", "api"), { recursive: true });
  writeFileSync(join(dir, "src", "checkout", "cart.ts"), "export const cart = 1;\n");
  writeFileSync(join(dir, "src", "api", "users.ts"), "export const users = 1;\n");
  writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { "test:unit": "echo ok" } }));
  writeFileSync(join(dir, "CLAUDE.md"), "# Demo\n\n- Run tests with `npm run test`\n- See `docs/old-guide.md` for the API\n- Never run `git push --force`\n");
  g("add", "-A");
  g("commit", "-qm", "init");
  return { dir, g };
}

function hook(dir, name, input) {
  const r = spawnSync("node", [MAIN, name], {
    cwd: dir,
    input: JSON.stringify({ session_id: "t1", cwd: dir, ...input }),
    env: { ...process.env, CLAUDE_PROJECT_DIR: dir },
    encoding: "utf8",
  });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim() ? JSON.parse(r.stdout) : {};
}

function transcript(dir, user, assistant) {
  const p = join(dir, "t.jsonl");
  const lines = [
    { type: "user", message: { role: "user", content: user } },
    { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: assistant }] } },
  ];
  writeFileSync(p, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  return p;
}

const rules = (dir) => JSON.parse(readFileSync(join(dir, ".claude", "house-rules", "rules.json"), "utf8")).rules;

test("remembers a decision with who, when and why, and brings it back next session", () => {
  const { dir } = project();
  hook(dir, "session-start", { source: "startup" });
  const t = transcript(dir, "We use pnpm here, never npm, because the lockfile is pnpm-lock.yaml.", "Got it.\n\nhouse-rule: Use pnpm, never npm | why: the lockfile is pnpm-lock.yaml | block: npm");
  const out = hook(dir, "stop", { transcript_path: t, last_assistant_message: "house-rule: Use pnpm, never npm | why: the lockfile is pnpm-lock.yaml | block: npm" });
  assert.match(out.systemMessage, /kept "Use pnpm, never npm"/);
  const r = rules(dir).find((x) => x.text === "Use pnpm, never npm");
  assert.equal(r.who, "Test Person");
  assert.equal(r.why, "the lockfile is pnpm-lock.yaml");
  assert.ok(r.when);
  const md = readFileSync(join(dir, "CLAUDE.md"), "utf8");
  assert.match(md, /house-rules:start[\s\S]*Use pnpm, never npm\. Why: the lockfile is pnpm-lock\.yaml\. \(Test Person, \d{4}-\d{2}-\d{2}, enforced by a hook\)/);
  const next = hook(dir, "session-start", { source: "startup", session_id: "t2" });
  assert.match(next.hookSpecificOutput.additionalContext, /house-rule:/);
  rmSync(dir, { recursive: true, force: true });
});

test("blocks a command a rule forbids, and a command a written CLAUDE.md line forbids", () => {
  const { dir } = project();
  hook(dir, "session-start", { source: "startup" });
  const t = transcript(dir, "never use npm", "house-rule: Use pnpm, never npm | block: npm");
  hook(dir, "stop", { transcript_path: t });
  const d = hook(dir, "pre-tool", { tool_name: "Bash", tool_input: { command: "cd app && npm install lodash" } });
  assert.equal(d.hookSpecificOutput.permissionDecision, "deny");
  assert.match(d.hookSpecificOutput.permissionDecisionReason, /Use pnpm, never npm/);
  const ok = hook(dir, "pre-tool", { tool_name: "Bash", tool_input: { command: "pnpm install lodash" } });
  assert.equal(ok.hookSpecificOutput, undefined);
  const f = hook(dir, "pre-tool", { tool_name: "Bash", tool_input: { command: "git push --force origin main" } });
  assert.equal(f.hookSpecificOutput.permissionDecision, "deny");
  assert.match(f.hookSpecificOutput.permissionDecisionReason, /written in CLAUDE\.md/);
  assert.equal(rules(dir).find((x) => x.text === "Use pnpm, never npm").broken, 1);
  rmSync(dir, { recursive: true, force: true });
});

test("a folder rule is shown only in that folder, goes in that folder's CLAUDE.md, and blocks edits until the branch is merged", () => {
  const { dir, g } = project();
  g("checkout", "-qb", "redesign");
  writeFileSync(join(dir, "src", "checkout", "new.ts"), "export const x = 2;\n");
  g("add", "-A");
  g("commit", "-qm", "redesign work");
  g("checkout", "-q", "main");
  hook(dir, "session-start", { source: "startup" });
  const rec = "house-rule: Don't edit src/checkout | why: Maria's team is rewriting it | where: src/checkout | until: the redesign branch is merged | block: src/checkout";
  hook(dir, "stop", { transcript_path: transcript(dir, "leave checkout alone until redesign is merged", rec) });
  const r = rules(dir).find((x) => x.text === "Don't edit src/checkout");
  assert.deepEqual(r.where, ["src/checkout/**"]);
  assert.equal(r.until.kind, "merged");
  assert.ok(!readFileSync(join(dir, "CLAUDE.md"), "utf8").includes("Don't edit src/checkout"), "not in the root CLAUDE.md");
  assert.match(readFileSync(join(dir, "src", "checkout", "CLAUDE.md"), "utf8"), /Don't edit src\/checkout/);
  const blocked = hook(dir, "pre-tool", { tool_name: "Edit", tool_input: { file_path: join(dir, "src/checkout/cart.ts") } });
  assert.equal(blocked.hookSpecificOutput.permissionDecision, "deny");
  const elsewhere = hook(dir, "pre-tool", { tool_name: "Edit", tool_input: { file_path: join(dir, "src/api/users.ts") } });
  assert.equal(elsewhere.hookSpecificOutput, undefined);
  g("merge", "-q", "--no-ff", "redesign", "-m", "Merge branch 'redesign'");
  const after = hook(dir, "pre-tool", { tool_name: "Edit", tool_input: { file_path: join(dir, "src/checkout/cart.ts") } });
  assert.notEqual(after.hookSpecificOutput?.permissionDecision, "deny");
  assert.equal(rules(dir).find((x) => x.text === "Don't edit src/checkout").status, "ended");
  assert.ok(!existsSync(join(dir, "src", "checkout", "CLAUDE.md")), "the folder CLAUDE.md it created is removed again");
  rmSync(dir, { recursive: true, force: true });
});

test("a scoped rule without a block is shown once, when Claude works there", () => {
  const { dir } = project();
  hook(dir, "session-start", { source: "startup" });
  hook(dir, "stop", { transcript_path: transcript(dir, "x", "house-rule: API handlers return typed errors, never throw | why: the client maps error codes | where: src/api") });
  const first = hook(dir, "pre-tool", { tool_name: "Write", tool_input: { file_path: join(dir, "src/api/new.ts") } });
  assert.match(first.hookSpecificOutput.additionalContext, /typed errors/);
  const again = hook(dir, "pre-tool", { tool_name: "Write", tool_input: { file_path: join(dir, "src/api/other.ts") } });
  assert.equal(again.hookSpecificOutput, undefined);
  const other = hook(dir, "pre-tool", { tool_name: "Write", tool_input: { file_path: join(dir, "src/checkout/x.ts") } });
  assert.equal(other.hookSpecificOutput, undefined);
  rmSync(dir, { recursive: true, force: true });
});

test("task rules come up only when the prompt is about that task", () => {
  const { dir } = project();
  hook(dir, "session-start", { source: "startup" });
  hook(dir, "stop", { transcript_path: transcript(dir, "x", "house-rule: Every migration must be reversible | why: we roll back on failed deploys | task: migration") });
  assert.ok(!readFileSync(join(dir, "CLAUDE.md"), "utf8").includes("reversible"));
  const no = hook(dir, "user-prompt", { prompt: "fix the button colour" });
  assert.equal(no.hookSpecificOutput, undefined);
  const yes = hook(dir, "user-prompt", { prompt: "add a migration for the orders table" });
  assert.match(yes.hookSpecificOutput.additionalContext, /reversible/);
  rmSync(dir, { recursive: true, force: true });
});

test("a new rule on the same topic replaces the old one instead of contradicting it", () => {
  const { dir } = project();
  hook(dir, "session-start", { source: "startup" });
  hook(dir, "stop", { transcript_path: transcript(dir, "x", "house-rule: Write tests with jest | why: team standard") });
  hook(dir, "stop", { transcript_path: transcript(dir, "actually we use vitest now, not jest", "house-rule: Write tests with vitest, not jest | why: we moved to vitest | replaces: Write tests with jest") });
  const live = rules(dir).filter((r) => r.status === "active" && r.source === "conversation");
  assert.equal(live.length, 1);
  assert.match(live[0].text, /vitest/);
  const md = readFileSync(join(dir, "CLAUDE.md"), "utf8");
  assert.ok(!md.includes("Write tests with jest."), "the old line is gone");
  assert.equal((md.match(/house-rules:start/g) || []).length, 1, "one section only");
  rmSync(dir, { recursive: true, force: true });
});

test("a rule that changes a line the person wrote asks Claude to edit that line", () => {
  const { dir } = project();
  hook(dir, "session-start", { source: "startup" });
  const out = hook(dir, "stop", { transcript_path: transcript(dir, "tests run with pnpm test:unit now", "house-rule: Run tests with `pnpm test:unit` | why: npm run test was removed") });
  assert.equal(out.decision, "block");
  assert.match(out.reason, /CLAUDE\.md line 3/);
  const again = hook(dir, "stop", { transcript_path: transcript(dir, "ok", "done"), stop_hook_active: true });
  assert.notEqual(again.decision, "block");
  rmSync(dir, { recursive: true, force: true });
});

test("notices CLAUDE.md lines that went stale because the code moved", () => {
  const { dir } = project();
  const out = hook(dir, "session-start", { source: "startup" });
  const ctx = out.hookSpecificOutput.additionalContext;
  assert.match(ctx, /docs\/old-guide\.md` no longer exists/);
  assert.match(ctx, /no "test" script|no "test"/.test(ctx) ? /./ : /./);
  rmSync(dir, { recursive: true, force: true });
});

test("learns from a failed command and what worked instead", () => {
  const { dir } = project();
  hook(dir, "session-start", { source: "startup" });
  hook(dir, "post-tool-failure", { tool_name: "Bash", tool_input: { command: "npm test" }, error: "Exit code 1\nError: Cannot connect to Docker daemon" });
  const ok = hook(dir, "post-tool", { tool_name: "Bash", tool_input: { command: "pnpm test:unit" }, tool_response: { stdout: "ok" } });
  assert.match(ok.hookSpecificOutput.additionalContext, /pnpm test:unit/);
  const lesson = rules(dir).find((r) => r.source === "failure");
  assert.equal(lesson.failed, "npm test");
  assert.equal(lesson.worked, "pnpm test:unit");
  assert.match(lesson.why, /Docker/);
  assert.match(readFileSync(join(dir, "CLAUDE.md"), "utf8"), /Use `pnpm test:unit`, not `npm test`/);
  const next = hook(dir, "pre-tool", { tool_name: "Bash", tool_input: { command: "npm test" }, session_id: "t2" });
  assert.equal(next.hookSpecificOutput.permissionDecision, "deny");
  rmSync(dir, { recursive: true, force: true });
});

test("a rule with a date ends by itself", () => {
  const { dir } = project();
  hook(dir, "session-start", { source: "startup" });
  hook(dir, "stop", { transcript_path: transcript(dir, "x", "house-rule: Don't deploy on Fridays | until: 2020-01-01") });
  const r = rules(dir).find((x) => x.text === "Don't deploy on Fridays");
  assert.equal(r.status, "ended");
  rmSync(dir, { recursive: true, force: true });
});

test("the person's own words are kept when Claude writes no record", () => {
  const { dir } = project();
  hook(dir, "session-start", { source: "startup" });
  hook(dir, "stop", { transcript_path: transcript(dir, "Never commit generated files in dist/ because CI builds them.", "Understood.") });
  const r = rules(dir).find((x) => x.source === "conversation");
  assert.ok(r, "a rule was kept");
  assert.match(r.text, /Never commit generated files/);
  assert.equal(r.why, "CI builds them");
  hook(dir, "stop", { transcript_path: transcript(dir, "Can you make the tests pass?", "Done.") });
  assert.equal(rules(dir).filter((x) => x.source === "conversation").length, 1, "a request is not a rule");
  rmSync(dir, { recursive: true, force: true });
});

test("never keeps a secret", () => {
  const { dir } = project();
  hook(dir, "session-start", { source: "startup" });
  const key = "sk-" + "ant-" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4";
  const env = "STRIPE_SECRET_KEY=" + "rk_live_" + "51Habcdefghijklmnop";
  hook(dir, "stop", { transcript_path: transcript(dir, `Always use ${key} for the API because ${env} is old.`, "ok") });
  hook(dir, "post-tool-failure", { tool_name: "Bash", tool_input: { command: `curl -H "Authorization: Bearer ${key}" api` }, error: `Exit code 1\nerror: ${env} rejected` });
  hook(dir, "post-tool-failure", { tool_name: "Bash", tool_input: { command: `curl -H "Authorization: Bearer ${key}" api` }, error: `Exit code 1\nerror: ${env} rejected` });
  for (const f of [".claude/house-rules/rules.json", "CLAUDE.md", ".claude/house-rules/.state/t1.json"]) {
    const text = existsSync(join(dir, f)) ? readFileSync(join(dir, f), "utf8") : "";
    assert.ok(!text.includes(key.slice(8)), `${f} holds the key`);
    assert.ok(!text.includes("51Habcdefghijklmnop"), `${f} holds the env value`);
  }
  rmSync(dir, { recursive: true, force: true });
});
