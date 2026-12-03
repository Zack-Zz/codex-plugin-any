import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildPrompt } from "../plugins/codex/runtime/codex/executor.mjs";
import { executeOperation } from "../plugins/codex/runtime/jobs/engine.mjs";
import { runAligned } from "./delegation-alignment-helper.mjs";
import { installDelegationCodex } from "./delegation-runtime-fixture.mjs";

test("a single-file task sends directory and relative scope without the local writeback inventory", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "delegation-prompt-"));
  const worktreeRoot = path.join(root, "worktree");
  const bin = path.join(root, "bin");
  fs.mkdirSync(worktreeRoot);
  fs.writeFileSync(path.join(worktreeRoot, "allowed.txt"), "original");
  fs.writeFileSync(path.join(worktreeRoot, "unrelated-private-name.txt"), "unrelated");
  installDelegationCodex(bin);
  const previousPath = process.env.PATH;
  const previousHome = process.env.CODEX_HOME;
  process.env.PATH = `${bin}${path.delimiter}${previousPath}`;
  process.env.CODEX_HOME = bin;
  t.after(() => { process.env.PATH = previousPath; if (previousHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = previousHome; fs.rmSync(root, { recursive: true, force: true }); });
  const context = { hostId: "claude", conversationId: "prompt", worktreeRoot, stateRoot: path.join(root, "state"),
    workflow: { sha256: "workflow-internal-digest", defaultText: "Preserve edits", projectText: "", source: "project configuration" } };
  const job = await runAligned({ operation: "start", requestId: "edit", userText: "Edit allowed.txt", access: { mode: "workspace-write", paths: ["allowed.txt"] }, timeoutMs: 5000 }, context);
  assert.equal(job.status, "completed", JSON.stringify(job));
  const ledger = JSON.parse(fs.readFileSync(path.join(context.stateRoot, "tasks", job.taskId, "tmp", "fixture.json")));
  const prompt = ledger.lastTurn.input[0].text;
  const baseline = JSON.parse(fs.readFileSync(path.join(context.stateRoot, "jobs", job.jobId, "baseline.json")));
  assert.ok(baseline["unrelated-private-name.txt"], "The comparison inventory stays available locally");
  assert.doesNotMatch(prompt, /unrelated-private-name|baseline|sha256|workflow-internal-digest/);
  for (const entry of Object.values(baseline)) assert.equal(prompt.includes(entry.sha256), false);
  assert.match(prompt, /allowed\.txt/);
  const result = await executeOperation({ operation: "result", taskId: job.taskId, jobId: job.jobId }, context);
  assert.equal(prompt.includes(result.result.executionConfiguration.cwd), true);
});

test("prompt construction cannot serialize a caller-provided baseline or prior file inventory", () => {
  const prompt = buildPrompt({ access: { mode: "workspace-write", paths: ["allowed.txt"] }, baseline: { "private.txt": { sha256: "local-digest" } } },
    { sha256: "workflow-digest", defaultText: "Verify", source: "project" }, { threadId: "thread-1", cwd: "/isolated/workspace", baseline: { "secret.txt": { sha256: "secret-digest" } } });
  assert.doesNotMatch(prompt, /baseline|private\.txt|secret\.txt|local-digest|secret-digest|workflow-digest/);
  assert.match(prompt, /\/isolated\/workspace/);
});

test("prior evidence preserves the answer without exposing internal result fingerprints", () => {
  const prompt = buildPrompt({ phase: "followup", previous: { jobId: "prior-job", resultVersion: "internal-result-fingerprint", output: "The protected file stayed unchanged." }, access: { mode: "read-only" } },
    { sha256: "internal-workflow-fingerprint", defaultText: "Verify", source: "project" }, { cwd: "/workspace" });
  assert.match(prompt, /The protected file stayed unchanged/);
  assert.doesNotMatch(prompt, /internal-result-fingerprint|internal-workflow-fingerprint|resultVersion/);
});
