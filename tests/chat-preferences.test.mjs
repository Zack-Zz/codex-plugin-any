import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { executeOperation } from "../plugins/codex/runtime/jobs/engine.mjs";
import { installDelegationCodex } from "./delegation-runtime-fixture.mjs";

const defaults = { approvalMode: "host" };
const bin = fs.mkdtempSync(path.join(os.tmpdir(), "chat-preferences-bin-"));
installDelegationCodex(bin);
process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`;
process.env.CODEX_HOME = bin;
test.after(() => fs.rmSync(bin, {recursive: true, force: true}));
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "chat-preferences-"));
  const worktreeRoot = path.join(root, "project");
  fs.mkdirSync(worktreeRoot);
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  return {hostId: "claude", conversationId: "chat", worktreeRoot, stateRoot: path.join(root, "state"),
    installationRoot: path.resolve("plugins/codex"), workflow: {defaultText: "Preserve scope", sha256: "workflow", source: "test"}};
}
const configure = (context, requestId, preferences) => executeOperation({operation: "configure", requestId, preferences}, context);
const align = (context, requestId, brief = {}, taskId) => executeOperation({operation: "align", requestId, taskId,
  userText: "Inspect", workflowSha256: context.workflow.sha256, timeoutMs: 5000,
  brief: {goal: "Inspect", acceptance: ["Report evidence"], access: {mode: "read-only"}, ...brief}}, context);

test("conversation defaults persist across worktrees and remain isolated by native host and chat", async t => {
  const context = fixture(t);
  assert.deepEqual((await executeOperation({operation: "preferences"}, context)).preferences, defaults);
  const preferences = {approvalMode: "user", model: "gpt-6.2-astra", effort: "high"};
  const changed = await configure(context, "set", preferences);
  assert.equal(changed.ok, true, JSON.stringify(changed));
  assert.deepEqual(changed.preferences, preferences);
  assert.deepEqual((await executeOperation({operation: "preferences"}, {...context, worktreeRoot: "/another-worktree"})).preferences, preferences);
  for (const foreign of [{conversationId: "other"}, {hostId: "zcode"}]) {
    assert.deepEqual((await executeOperation({operation: "preferences"}, {...context, ...foreign})).preferences, defaults);
  }
  const retried = await configure({...context, worktreeRoot: "/another-worktree"}, "set", preferences);
  assert.deepEqual(retried, changed);
  assert.equal((await configure(context, "set", {effort: "low"})).code, "request_conflict");
  const reset = await executeOperation({operation: "configure", requestId: "reset", reset: true}, context);
  assert.deepEqual(reset.preferences, defaults);
  assert.deepEqual(reset.overrides, {});
});

test("configuration rejects malformed settings without changing saved defaults", async t => {
  const context = fixture(t);
  for (const preferences of [{approvalMode: "auto"}, {effort: "MAX"}, {model: ""}, {model: null}, {unknown: true}, [], {}]) {
    const result = await configure(context, `invalid-${JSON.stringify(preferences)}`, preferences);
    assert.equal(result.code, "invalid_request", JSON.stringify(result));
  }
  assert.equal((await executeOperation({operation: "configure", preferences: {effort: "low"}}, context)).code, "invalid_request");
  assert.equal((await executeOperation({operation: "preferences", preferences: {effort: "low"}}, context)).code, "invalid_request");
  assert.equal((await executeOperation({operation: "preferences"}, {...context, conversationId: ""})).code, "invalid_request");
  assert.deepEqual((await executeOperation({operation: "preferences"}, context)).preferences, defaults);
});

test("task brief overrides chat defaults and binds later rounds despite chat reconfiguration", async t => {
  const context = fixture(t);
  await configure(context, "chat", {model: "gpt-6.2-astra", effort: "high", approvalMode: "user"});
  const first = await align(context, "first", {effort: "max"});
  assert.equal(first.status, "completed", JSON.stringify(first));
  assert.deepEqual(Object.fromEntries(["model", "effort", "approvalMode"].map(key => [key, first.brief[key]])), {model: "gpt-6.2-astra", effort: "max", approvalMode: "user"});
  await configure(context, "changed", {model: "gpt-6.2-sol", effort: "low", approvalMode: "host"});
  const second = await executeOperation({operation: "align", requestId: "challenge", taskId: first.taskId, jobId: first.jobId,
    resultVersion: first.resultVersion, question: "What evidence is needed?", timeoutMs: 5000}, context);
  assert.equal(second.status, "completed", JSON.stringify(second));
  assert.deepEqual(second.brief, first.brief);
  const accepted = await executeOperation({operation: "accept-alignment", requestId: "accept", taskId: second.taskId,
    jobId: second.jobId, resultVersion: second.resultVersion, assessment: "The goal and evidence checks match."}, context);
  assert.equal(accepted.ok, true, JSON.stringify(accepted));
  const execution = await executeOperation({operation: "start", requestId: "execute", taskId: first.taskId,
    alignmentVersion: accepted.alignmentVersion, timeoutMs: 5000}, context);
  assert.equal(execution.status, "completed", JSON.stringify(execution));
  assert.deepEqual(execution.brief, first.brief);
  const followup = await executeOperation({operation: "followup", requestId: "evidence", taskId: first.taskId,
    jobId: execution.jobId, resultVersion: execution.resultVersion, question: "Cite the observed evidence", timeoutMs: 5000}, context);
  assert.equal(followup.status, "completed", JSON.stringify(followup));
  assert.deepEqual(followup.brief, first.brief);
  const realigned = await align(context, "realign", {goal: "Inspect again", effort: "medium"}, first.taskId);
  assert.equal(realigned.status, "completed", JSON.stringify(realigned));
  assert.equal(realigned.brief.model, "gpt-6.2-astra");
  assert.equal(realigned.brief.approvalMode, "user");
  assert.equal(realigned.brief.effort, "medium");
  const fresh = await align(context, "fresh");
  assert.equal(fresh.brief.model, "gpt-6.2-sol");
  assert.equal(fresh.brief.effort, "low");
  assert.equal(fresh.brief.approvalMode, "host");
  const state = JSON.parse(fs.readFileSync(path.join(context.stateRoot, "state.json")));
  assert.equal(state.tasks[first.taskId].preferences.model, "gpt-6.2-astra");
  assert.equal(state.tasks[first.taskId].jobs[0].request.effort, "max");
  const ledger = JSON.parse(fs.readFileSync(path.join(context.stateRoot, "tasks", first.taskId, "tmp", "fixture.json")));
  assert.equal(ledger.threads[execution.threadId].model, "gpt-6.2-astra");
  assert.equal(ledger.lastTurn.effort, "max");
});

test("new tasks receive the defaults and reject malformed per-task settings before dispatch", async t => {
  const context = fixture(t);
  const malformed = await align(context, "bad-brief", {approvalMode: "auto"});
  assert.equal(malformed.code, "invalid_request");
  const first = await align(context, "default-task");
  assert.equal(first.status, "completed", JSON.stringify(first));
  assert.deepEqual(Object.fromEntries(Object.keys(defaults).map(key => [key, first.brief[key]])), defaults);
  assert.equal(Object.hasOwn(first.brief, "model"), false);
  assert.equal(Object.hasOwn(first.brief, "effort"), false);
});

for (const selection of [{}, {effort: "high"}, {model: "explicit-executor"}]) {
  test("thread start, resume and turn only send selected overrides: " + JSON.stringify(selection), async t => {
    const context = fixture(t);
    const first = await align(context, "goal", selection);
    assert.equal(first.status, "completed", JSON.stringify(first));
    const ledgerPath = path.join(context.stateRoot, "tasks", first.taskId, "tmp", "fixture.json");
    function checkSelection() {
      const ledger = JSON.parse(fs.readFileSync(ledgerPath));
      const thread = ledger.threads[first.threadId];
      const turn = ledger.lastAlignmentTurn;
      assert.equal(Object.hasOwn(thread, "model"), Object.hasOwn(selection, "model"));
      assert.equal(thread.model, selection.model);
      assert.equal(Object.hasOwn(turn, "effort"), Object.hasOwn(selection, "effort"));
      assert.equal(turn.effort, selection.effort);
    }
    checkSelection();
    const second = await executeOperation({operation: "align", requestId: "challenge", taskId: first.taskId,
      jobId: first.jobId, resultVersion: first.resultVersion, question: "What evidence is needed?", timeoutMs: 15000}, context);
    assert.equal(second.status, "completed", JSON.stringify(second));
    assert.equal(second.threadId, first.threadId);
    checkSelection();
  });
}

test("review helper preserves the explicit SOL6.2 MAX model and effort without dispatch", t => {
  const context = fixture(t);
  const result = spawnSync(process.execPath, [path.resolve("plugins/codex/scripts/codex-companion.mjs"), "review-target", "--directory", context.worktreeRoot,
    "--model", "gpt-6.2-sol", "--effort", "max"], {encoding: "utf8", timeout: 10000});
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.equal(output.brief.model, "gpt-6.2-sol");
  assert.equal(output.brief.effort, "max");
});

test("Codex reporting a different thread model surfaces a mismatch before work starts", async t => {
  const context=fixture(t);
  const binary=path.join(bin,"codex");
  const original=fs.readFileSync(binary,"utf8");
  fs.writeFileSync(binary,original.replaceAll('thread:{id:thread},activePermissionProfile:', 'thread:{id:thread},model:"different-model",activePermissionProfile:'));
  t.after(()=>fs.writeFileSync(binary,original));
  const job=await align(context,"bad-model",{model:"gpt-6.2-sol"});
  assert.equal(job.status,"failed",JSON.stringify(job));
  assert.equal(job.error.code,"model_mismatch");
  assert.match(job.error.message,/gpt-6\.2-sol.*different-model/);
});
