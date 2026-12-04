import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { executeOperation } from "../plugins/codex/runtime/jobs/engine.mjs";
import { installDelegationCodex } from "./delegation-runtime-fixture.mjs";

test("the original thread receives the host prompt verbatim in each phase", async t => {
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
  const firstPrompt = "  Ask what outcome the user expects.\nRead only.  ";
  const first = await executeOperation({ operation: "align", requestId: "first", prompt: firstPrompt,
    userText: "Edit allowed.txt", brief: { goal: "Change selected file", acceptance: ["Write only the allowed file"],
      access: { mode: "workspace-write", paths: ["allowed.txt"] }, isolatedWorkspace: true } }, context);
  assert.equal(first.status, "completed", JSON.stringify(first));
  const ledger = () => JSON.parse(fs.readFileSync(path.join(context.stateRoot, "tasks", first.taskId, "tmp", "fixture.json")));
  assert.equal(ledger().lastAlignmentTurn.input[0].text, firstPrompt);
  const challengePrompt = "Could an edit to another file satisfy the request? Explain without editing.";
  const challenge = await executeOperation({ operation: "align", requestId: "challenge", taskId: first.taskId,
    jobId: first.jobId, resultVersion: first.resultVersion, prompt: challengePrompt }, context);
  assert.equal(challenge.status, "completed", JSON.stringify(challenge));
  assert.equal(ledger().lastAlignmentTurn.input[0].text, challengePrompt);
  const accept = await executeOperation({ operation: "accept-alignment", requestId: "accept", taskId: first.taskId,
    jobId: challenge.jobId, resultVersion: challenge.resultVersion, assessment: "Checked ownership and file scope." }, context);
  assert.equal(accept.ok, true, JSON.stringify(accept));
  const prompt = "Inspect allowed.txt and report its contents.";
  const job = await executeOperation({ operation: "start", requestId: "edit", taskId: first.taskId,
    alignmentVersion: accept.alignmentVersion, prompt }, context);
  assert.equal(job.status, "completed", JSON.stringify(job));
  assert.equal(ledger().lastTurn.input[0].text, prompt);
  const baseline = JSON.parse(fs.readFileSync(path.join(context.stateRoot, "jobs", job.jobId, "baseline.json")));
  assert.ok(baseline["unrelated-private-name.txt"], "The comparison inventory stays available locally");
  const followupPrompt = "Which lines support the prior answer? Use reads only.";
  const followup = await executeOperation({ operation: "followup", requestId: "evidence", taskId: job.taskId,
    jobId: job.jobId, resultVersion: job.resultVersion, prompt: followupPrompt }, context);
  assert.equal(followup.status, "completed", JSON.stringify(followup));
  assert.equal(followup.threadId, first.threadId);
  assert.equal(ledger().lastFollowupTurn.input[0].text, followupPrompt);
  const result = await executeOperation({ operation: "result", taskId: followup.taskId, jobId: followup.jobId }, context);
  assert.equal(result.result.executionConfiguration.cwd, worktreeRoot);
});
