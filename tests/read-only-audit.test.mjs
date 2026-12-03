import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { executeOperation } from "../plugins/codex/runtime/jobs/engine.mjs";
import { installDelegationCodex } from "./delegation-runtime-fixture.mjs";
import { snapshotWorkspace } from "../plugins/codex/runtime/codex/isolation.mjs";

function fixture(t, transform = script => script) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "read-only-audit-"));
  const worktreeRoot = path.join(root, "project");
  const bin = path.join(root, "bin");
  fs.mkdirSync(worktreeRoot);
  execFileSync("git", ["init", "--quiet"], { cwd: worktreeRoot });
  fs.writeFileSync(path.join(worktreeRoot, "source.txt"), "original\n");
  installDelegationCodex(bin);
  const executable = path.join(bin, "codex");
  fs.writeFileSync(executable, transform(fs.readFileSync(executable, "utf8")));
  const previousPath = process.env.PATH;
  const previousHome = process.env.CODEX_HOME;
  process.env.PATH = `${bin}${path.delimiter}${previousPath}`;
  process.env.CODEX_HOME = bin;
  t.after(() => {
    process.env.PATH = previousPath;
    if (previousHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previousHome;
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { hostId: "claude", conversationId: "read-only-audit", worktreeRoot, stateRoot: path.join(root, "state"),
    workflow: { defaultText: "Verify evidence", projectText: "Preserve edits", sha256: "snapshot", source: "test" } };
}
const brief = { goal: "Inspect source files", acceptance: ["Explain the findings"], access: { mode: "read-only" } };
const align = (context) => executeOperation({ operation: "align", requestId: "align", userText: "Inspect source files", brief, workflowSha256: "snapshot", timeoutMs: 15000 }, context);

test("alignment permits tracked ordinary symlinks without copying their targets", async t => {
  const context = fixture(t);
  const target = path.join(path.dirname(context.worktreeRoot), "outside.txt");
  fs.writeFileSync(target, "external target\n");
  fs.symlinkSync(target, path.join(context.worktreeRoot, "ordinary-link"));
  execFileSync("git", ["add", "source.txt", "ordinary-link"], { cwd: context.worktreeRoot });
  const result = await align(context);
  assert.equal(result.status, "completed", JSON.stringify(result));
  assert.equal(fs.existsSync(path.join(context.stateRoot, "jobs", result.jobId, "read-only-audit")), false);
  assert.equal(fs.readFileSync(target, "utf8"), "external target\n");
});

test("alignment permits files above the write-isolation byte limit without persisting a copy", async t => {
  const context = fixture(t);
  const descriptor = fs.openSync(path.join(context.worktreeRoot, "large.bin"), "w");
  fs.ftruncateSync(descriptor, 300 * 1024 * 1024);
  fs.closeSync(descriptor);
  const result = await align(context);
  assert.equal(result.status, "completed", JSON.stringify(result));
  assert.equal(fs.existsSync(path.join(context.stateRoot, "jobs", result.jobId, "read-only-audit")), false);
});

test("an explicit commentary-only turn cannot become a successful alignment answer", async t => {
  const context = fixture(t, script => script.replace('item:{type:"agentMessage", text:answer', 'item:{type:"agentMessage", phase:"commentary", text:answer'));
  const result = await align(context);
  assert.equal(result.status, "failed", JSON.stringify(result));
  assert.equal(result.code, "alignment_empty");
  const raw = await executeOperation({ operation: "result", taskId: result.taskId, jobId: result.jobId }, context);
  assert.equal(raw.result.output, "");
  assert.equal(raw.result.evidence[0].phase, "commentary");
  assert.ok(result.progress?.summary);
});

test("legacy phase-less answers and explicit final answers remain accepted", async t => {
  for (const phase of [undefined, "final_answer"]) {
    await t.test(String(phase), async subtest => {
      const context = fixture(subtest, script => phase === undefined ? script : script.replace('item:{type:"agentMessage", text:answer', 'item:{type:"agentMessage", phase:"final_answer", text:answer'));
      const result = await align(context);
      assert.equal(result.status, "completed", JSON.stringify(result));
    });
  }
});

test("read-only alignment does not enumerate the worktree or fail for a concurrent host edit", async t => {
  const context = fixture(t, script => script.replace('case "turn/start": {', 'case "turn/start": { fs.writeFileSync("source.txt", "concurrent host edit\\n");'));
  const git = path.join(process.env.CODEX_HOME, "git");
  const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
  const marker = path.join(process.env.CODEX_HOME, "enumerated");
  fs.writeFileSync(git, `#!/usr/bin/env node
const fs=require("node:fs"),cp=require("node:child_process");
if(process.argv.includes("ls-files")){fs.writeFileSync(${JSON.stringify(marker)},"unexpected enumeration");process.exit(42)}
const child=cp.spawnSync(${JSON.stringify(realGit)},process.argv.slice(2),{stdio:"inherit"});process.exit(child.status??1);
`, { mode: 0o755 });
  const result = await align(context);
  assert.equal(result.status, "completed", JSON.stringify(result));
  assert.equal(fs.existsSync(marker), false, "A read-only turn must not inventory every repository file");
  assert.equal(fs.readFileSync(path.join(context.worktreeRoot, "source.txt"), "utf8"), "concurrent host edit\n");
  const raw = await executeOperation({ operation: "result", taskId: result.taskId, jobId: result.jobId }, context);
  assert.deepEqual(raw.result.differences, { changes: [], applied: [], conflicts: [] });
});

test("a concurrent host change cannot invalidate an otherwise successful read-only alignment", async t => {
  const context = fixture(t, script => script.replace('case "turn/start": {', 'case "turn/start": { fs.writeFileSync("source.txt", "host changed source\\n");'));
  const result = await align(context);
  assert.equal(result.status, "completed", JSON.stringify(result));
  assert.equal(fs.readFileSync(path.join(context.worktreeRoot, "source.txt"), "utf8"), "host changed source\n");
});

test("write isolation retains its existing symlink and capacity restrictions", t => {
  const context = fixture(t);
  const root = context.worktreeRoot;
  fs.symlinkSync("source.txt", path.join(root, "ordinary-link"));
  execFileSync("git", ["add", "source.txt", "ordinary-link"], { cwd: root });
  assert.throws(() => snapshotWorkspace(root, path.join(context.stateRoot, "copy"), ["."]), { code: "scope_conflict" });
  fs.unlinkSync(path.join(root, "ordinary-link"));
  execFileSync("git", ["reset", "--", "ordinary-link"], { cwd: root, stdio: "ignore" });
  const descriptor = fs.openSync(path.join(root, "large.bin"), "w");
  fs.ftruncateSync(descriptor, 300 * 1024 * 1024);
  fs.closeSync(descriptor);
  assert.throws(() => snapshotWorkspace(root, path.join(context.stateRoot, "copy"), ["."]), { code: "unsupported_scope" });
});
