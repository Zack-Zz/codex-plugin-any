import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { executeOperation } from "../plugins/codex/runtime/jobs/engine.mjs";
import { alive, ownerKey, readState, transact } from "../plugins/codex/runtime/jobs/store.mjs";
import { runTaskWorker } from "../plugins/codex/runtime/jobs/worker.mjs";
import { criterion, prepareExecution, runAligned } from "./delegation-alignment-helper.mjs";
import { installDelegationCodex } from "./delegation-runtime-fixture.mjs";
import { applyWorkspace, normalizePaths, snapshotWorkspace } from "../plugins/codex/runtime/codex/isolation.mjs";

const bin = fs.mkdtempSync(path.join(os.tmpdir(), "delegation-bin-"));
installDelegationCodex(bin);
process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`;
process.env.CODEX_HOME = bin;
test.after(() => fs.rmSync(bin, { recursive: true, force: true }));

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "delegation-runtime-"));
  const worktreeRoot = path.join(root, "project");
  fs.mkdirSync(worktreeRoot);
  fs.writeFileSync(path.join(worktreeRoot, "user.txt"), "user edit\n");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { hostId: "claude", conversationId: "chat-a", worktreeRoot,
    stateRoot: path.join(root, "state"), installationRoot: path.resolve("plugins/codex"),
    workflow: { defaultText: "Verify evidence", projectText: "Preserve edits", sha256: "snapshot", source: "test" } };
}

test("start persists one owned task and deduplicates the logical request", async (t) => {
  const context = fixture(t);
  const request = await prepareExecution({ schemaVersion: 1, operation: "start", requestId: "start-1", userText: "Investigate", access: { mode: "read-only" }, background: true }, context);
  const first = await executeOperation(request, context);
  assert.equal(first.ok, true);
  assert.ok(first.taskId);
  const second = await executeOperation(request, context);
  assert.equal(second.jobId, first.jobId);
  const conflict = await executeOperation({ ...request, userText: "Different" }, context);
  assert.equal(conflict.code, "request_conflict");
  const foreign = await executeOperation({ operation: "status", taskId: first.taskId }, { ...context, conversationId: "chat-b" });
  assert.equal(foreign.code, "not_found");
  const done = await executeOperation({ operation: "wait", taskId: first.taskId, jobId: first.jobId, timeoutMs: 5000 }, context);
  assert.equal(done.status, "completed");
});

test("same thread continuation snapshots workflow and reconfigures each turn", async (t) => {
  const context = fixture(t);
  const first = await runAligned({ operation: "start", requestId: "one", userText: "Investigate", access: { mode: "read-only" }, timeoutMs: 5000 }, context);
  assert.equal(first.status, "completed");
  const second = await runAligned({ operation: "continue", requestId: "two", taskId: first.taskId, userText: "Follow up", access: { mode: "read-only" }, timeoutMs: 5000 }, context);
  assert.equal(second.status, "completed");
  assert.equal(second.threadId, first.threadId);
  assert.notEqual(second.turnId, first.turnId);
  assert.notEqual(second.jobId, first.jobId);
  const result = await executeOperation({ operation: "result", taskId: first.taskId, jobId: second.jobId }, context);
  assert.equal(result.result.workflow.sha256, "snapshot");
  assert.match(result.result.output, /Evidence/);
  const ref = { taskId: first.taskId, jobId: second.jobId, resultVersion: result.resultVersion };
  const assessed = await executeOperation({ operation: "assess", requestId: "assess", ...ref,
    review: { answer: "The host verified the requested fixture evidence.", checks: [{ criterion, status: "met", evidence: result.result.output }] } }, context);
  assert.equal(assessed.ok, true, JSON.stringify(assessed));
  const acknowledged = await executeOperation({ operation: "ack", requestId: "delivered", ...ref, delivery: "delivered", assessmentVersion: assessed.assessment.assessmentVersion }, context);
  assert.equal(acknowledged.delivery.outcome, "delivered");
});

test("Antigravity keeps the same App Server from alignment through delivery", async (t) => {
  const context = { ...fixture(t), hostId: "antigravity" };
  const job = await runAligned({ operation: "start", requestId: "retain-writer", userText: "Inspect the source", timeoutMs: 5000 }, context);
  assert.equal(job.status, "completed", JSON.stringify(job));
  const taskDirectory = path.join(context.stateRoot, "tasks", job.taskId);
  const turns = JSON.parse(fs.readFileSync(path.join(taskDirectory, "tmp", "fixture.json"))).turnPids;
  try {
    assert.equal(Object.keys(turns).length, 3);
    assert.equal(new Set(Object.values(turns)).size, 1, JSON.stringify(turns));
    assert.equal(job.desktopResume?.ready, false);
  } finally {
    const ref = { taskId: job.taskId, jobId: job.jobId, resultVersion: job.resultVersion };
    const assessed = await executeOperation({ operation: "assess", requestId: "assess-retained", ...ref,
      review: { answer: "The host inspected the fixture evidence.", checks: [{ criterion, status: "met", evidence: "The fixture reported evidence." }] } }, context);
    assert.equal(assessed.ok, true, JSON.stringify(assessed));
    const ack = await executeOperation({ operation: "ack", requestId: "deliver-retained", ...ref, delivery: "delivered", assessmentVersion: assessed.assessment.assessmentVersion }, context);
    assert.equal(ack.delivery?.outcome, "delivered", JSON.stringify(ack));
  }
  const result = await executeOperation({ operation: "result", taskId: job.taskId, jobId: job.jobId }, context);
  assert.equal(result.desktopResume?.ready, true, JSON.stringify(result));
});

test("an idle Antigravity worker releases its server and can resume the same thread", async t => {
  const context = { ...fixture(t), hostId: "antigravity" };
  const taskId = "task-idle-fixture";
  const runnerId = "idle-fixture";
  let runner;
  let exited = false;
  await transact(context.stateRoot, async state => {
    state.tasks[taskId] = { taskId, owner: ownerKey(context), hostId: context.hostId, conversationId: context.conversationId,
      worktreeRoot: context.worktreeRoot, threadId: null, activeJobId: null, jobs: [], version: 0,
      runner: { id: runnerId, pid: process.pid, startedAt: Date.now() } };
    runner = runTaskWorker({ context, taskId, runnerId }, { idleMs: 1000, pollMs: 10 }).then(() => { exited = true; });
    await delay(80);
    assert.equal(exited, false, "The runner must wait for its identity to be committed");
  });
  const first = await executeOperation({ operation: "align", taskId, requestId: "idle-first", userText: "Review the project",
    workflowSha256: context.workflow.sha256, brief: { goal: "Review the project", acceptance: [criterion], access: { mode: "read-only" } } }, context);
  assert.equal(first.status, "completed", JSON.stringify(first));
  const ledger = path.join(context.stateRoot, "tasks", taskId, "tmp", "fixture.json");
  const firstPid = JSON.parse(fs.readFileSync(ledger)).turnPids[first.turnId];
  assert.ok(alive(firstPid));
  await runner;
  assert.equal(alive(firstPid), false);
  assert.equal(readState(context.stateRoot).tasks[taskId].runner, undefined);
  await transact(context.stateRoot, state => {
    state.tasks[taskId].runner = { id: "stale-fixture", pid: process.pid, startedAt: Date.now() - 20000 };
  });
  const challenge = await executeOperation({ operation: "align", taskId, jobId: first.jobId, resultVersion: first.resultVersion,
    requestId: "idle-challenge", question: "What would make the original finding a false positive?" }, context);
  assert.equal(challenge.status, "completed", JSON.stringify(challenge));
  assert.equal(challenge.threadId, first.threadId);
  assert.notEqual(JSON.parse(fs.readFileSync(ledger)).turnPids[challenge.turnId], firstPid);
});

test("persistent pre-dispatch writer contention preserves alignment and the failed receipt", async t => {
  const context = fixture(t);
  const request = await prepareExecution({ operation: "start", requestId: "busy-start", userText: "Review the project", timeoutMs: 9000 }, context);
  const taskDirectory = path.join(context.stateRoot, "tasks", request.taskId, "tmp");
  const lock = path.join(taskDirectory, "writer-busy");
  fs.writeFileSync(lock, "occupied");
  const failed = await executeOperation(request, context);
  assert.equal(failed.code, "thread_busy", JSON.stringify(failed));
  assert.equal(failed.recoverable, true);
  assert.equal(failed.turnId, null);
  const replay = await executeOperation(request, context);
  assert.equal(replay.jobId, failed.jobId);
  assert.equal(replay.code, "thread_busy");
  assert.equal(JSON.parse(fs.readFileSync(path.join(taskDirectory, "fixture.json"))).starts, 0);
  fs.unlinkSync(lock);
  const retried = await executeOperation({ ...request, requestId: "retry-after-writer-release" }, context);
  assert.equal(retried.status, "completed", JSON.stringify(retried));
  assert.equal(retried.alignmentVersion, failed.alignmentVersion);
  assert.equal(retried.threadId, failed.threadId);
  assert.equal(JSON.parse(fs.readFileSync(path.join(taskDirectory, "fixture.json"))).starts, 1);
});

test("an App Server exit before formal dispatch leaves the accepted alignment usable", async t => {
  const context = fixture(t);
  const request = await prepareExecution({ operation: "start", requestId: "exit-on-resume", userText: "Review the project", timeoutMs: 5000 }, context);
  const stop = path.join(context.stateRoot, "tasks", request.taskId, "tmp", "exit-on-resume");
  fs.writeFileSync(stop, "exit");
  const failed = await executeOperation(request, context);
  assert.equal(failed.status, "failed", JSON.stringify(failed));
  assert.equal(failed.recoverable, true);
  assert.equal(failed.turnId, null);
  fs.unlinkSync(stop);
  const retried = await executeOperation({ ...request, requestId: "restart-after-app-server-exit" }, context);
  assert.equal(retried.status, "completed", JSON.stringify(retried));
  assert.equal(retried.alignmentVersion, failed.alignmentVersion);
  assert.equal(retried.threadId, failed.threadId);
});

test("loss of the Antigravity runner before it claims a queued execution makes the job retryable", async t => {
  const context = { ...fixture(t), hostId: "antigravity" };
  const request = await prepareExecution({ operation: "start", requestId: "lose-idle-runner", userText: "Review the project",
    access: { mode: "workspace-write", paths: ["user.txt"] }, background: true }, context);
  const runnerPid = readState(context.stateRoot).tasks[request.taskId].runner.pid;
  let job;
  process.kill(runnerPid, "SIGSTOP");
  try {
    job = await executeOperation(request, context);
    assert.equal(job.status, "queued", JSON.stringify(job));
    assert.equal(readState(context.stateRoot).tasks[job.taskId].jobs.at(-1).workerClaimed, false);
  } finally {
    process.kill(runnerPid, "SIGKILL");
  }
  const failed = await executeOperation({ operation: "wait", taskId: job.taskId, jobId: job.jobId, timeoutMs: 1200 }, context);
  assert.equal(failed.status, "failed", JSON.stringify(failed));
  assert.equal(failed.code, "worker_lost_before_dispatch");
  assert.equal(failed.recoverable, true);
  assert.equal(failed.turnId, null);
  assert.deepEqual(readState(context.stateRoot).writes, {});
  const retried = await executeOperation({ ...request, background: false, requestId: "retry-lost-idle-runner" }, context);
  assert.equal(retried.status, "completed", JSON.stringify(retried));
  assert.equal(retried.alignmentVersion, failed.alignmentVersion);
  assert.equal(retried.threadId, failed.threadId);
});

test("Antigravity reports an unavailable desktop handoff without losing completed delegation output", async (t) => {
  const context = { ...fixture(t), hostId: "antigravity" };
  process.env.CPA_FIXTURE_CHECKPOINT_ERROR = "1";
  t.after(() => { delete process.env.CPA_FIXTURE_CHECKPOINT_ERROR; });
  const job = await runAligned({ operation: "start", requestId: "desktop-checkpoint-failure", userText: "Review the current file scope",
    isolatedWorkspace: true, access: { mode: "workspace-write", paths: ["user.txt"] }, timeoutMs: 5000 }, context);
  assert.equal(job.status, "completed", JSON.stringify(job));
  const ref = { taskId: job.taskId, jobId: job.jobId, resultVersion: job.resultVersion };
  const assessed = await executeOperation({ operation: "assess", requestId: "assess-checkpoint-failure", ...ref,
    review: { answer: "The host inspected the fixture evidence.", checks: [{ criterion, status: "met", evidence: "Fixture evidence returned." }] } }, context);
  const result = await executeOperation({ operation: "ack", requestId: "deliver-checkpoint-failure", ...ref,
    delivery: "delivered", assessmentVersion: assessed.assessment.assessmentVersion }, context);
  assert.equal(result.desktopResume?.ready, false);
  assert.match(result.desktopResume.error, /settings are unavailable/);
  const stored = await executeOperation({ operation: "result", ...ref }, context);
  assert.ok(stored.result.output.length > 0);
});

test("only authorized isolated differences return and existing user edits survive", async (t) => {
  const context = fixture(t);
  fs.writeFileSync(path.join(context.worktreeRoot, "allowed.txt"), "before\n");
  fs.writeFileSync(path.join(context.worktreeRoot, "outside.txt"), "outside before\n");
  fs.mkdirSync(path.join(context.worktreeRoot, ".git"));
  fs.writeFileSync(path.join(context.worktreeRoot, ".git", "HEAD"), "original");
  const first = await runAligned({ operation: "start", requestId: "write", userText: "WRITE", isolatedWorkspace: true, access: { mode: "workspace-write", paths: ["allowed.txt"] }, timeoutMs: 5000 }, context);
  assert.equal(first.status, "completed");
  assert.equal(fs.readFileSync(path.join(context.worktreeRoot, "allowed.txt"), "utf8"), "codex edit\n");
  assert.equal(fs.readFileSync(path.join(context.worktreeRoot, "outside.txt"), "utf8"), "outside before\n");
  assert.equal(fs.readFileSync(path.join(context.worktreeRoot, "user.txt"), "utf8"), "user edit\n");
  assert.equal(fs.readFileSync(path.join(context.worktreeRoot, ".git/HEAD"), "utf8"), "original");
  const result = await executeOperation({ operation: "result", taskId: first.taskId, jobId: first.jobId }, context);
  assert.deepEqual(result.result.differences.applied, ["allowed.txt"]);
  assert.equal(result.result.differences.changes.find((entry) => entry.path === "outside.txt").authorized, false);
});

test("read-only uses the real worktree so Git comparisons remain available", async (t) => {
  const context = fixture(t);
  const job = await runAligned({ operation: "start", requestId: "real-read", userText: "Review git diff", access: { mode: "read-only" }, timeoutMs: 5000 }, context);
  const result = await executeOperation({ operation: "result", taskId: job.taskId, jobId: job.jobId }, context);
  assert.equal(result.result.executionConfiguration.cwd, context.worktreeRoot);
  assert.equal(result.result.executionConfiguration.isolatedCopy, false);
});

test("write snapshots omit ignored build products and preserve prototype-like file names", async (t) => {
  const context = fixture(t);
  execFileSync("git", ["init", "--quiet"], { cwd: context.worktreeRoot });
  fs.writeFileSync(path.join(context.worktreeRoot, ".gitignore"), "node_modules/\n");
  fs.mkdirSync(path.join(context.worktreeRoot, "node_modules"));
  const huge = fs.openSync(path.join(context.worktreeRoot, "node_modules", "huge.bin"), "w");
  fs.ftruncateSync(huge, 270 * 1024 * 1024); fs.closeSync(huge);
  fs.writeFileSync(path.join(context.worktreeRoot, "__proto__"), "prototype file\n");
  const job = await runAligned({ operation: "start", requestId: "ignored", userText: "Inspect snapshot", isolatedWorkspace: true, access: { mode: "workspace-write", paths: ["allowed.txt"] }, timeoutMs: 5000 }, context);
  assert.equal(job.status, "completed");
  const copied = path.join(context.stateRoot, "tasks", job.taskId, "workspace");
  assert.equal(fs.existsSync(path.join(copied, "node_modules", "huge.bin")), false);
  assert.equal(fs.readFileSync(path.join(copied, "__proto__"), "utf8"), "prototype file\n");
});

test("a multi-file return failure rolls back content and executable mode", (t) => {
  const context = fixture(t);
  const copy = path.join(context.stateRoot, "copy");
  fs.writeFileSync(path.join(context.worktreeRoot, "a.txt"), "old a", { mode: 0o755 });
  fs.writeFileSync(path.join(context.worktreeRoot, "b.txt"), "old b");
  const baseline = snapshotWorkspace(context.worktreeRoot, copy, ["."]);
  fs.writeFileSync(path.join(copy, "a.txt"), "new a"); fs.chmodSync(path.join(copy, "a.txt"), 0o644);
  fs.writeFileSync(path.join(copy, "b.txt"), "new b");
  const original = fs.linkSync;
  fs.linkSync = (source, destination) => {
    if (String(source).endsWith(".stage") && destination === path.join(context.worktreeRoot, "b.txt")) throw new Error("simulated disk failure");
    return original(source, destination);
  };
  let result;
  try { result = applyWorkspace(context.worktreeRoot, copy, baseline, ["."], true); } finally { fs.linkSync = original; }
  assert.ok(result.applyError);
  assert.deepEqual(result.applied, []);
  assert.equal(fs.readFileSync(path.join(context.worktreeRoot, "a.txt"), "utf8"), "old a");
  assert.equal(fs.statSync(path.join(context.worktreeRoot, "a.txt")).mode & 0o777, 0o755);
  assert.equal(fs.readFileSync(path.join(context.worktreeRoot, "b.txt"), "utf8"), "old b");
});

test("prototype-like names are returned safely and metadata aliases remain protected", (t) => {
  const context = fixture(t);
  const copy = path.join(context.stateRoot, "copy");
  fs.writeFileSync(path.join(context.worktreeRoot, "__proto__"), "old proto");
  fs.writeFileSync(path.join(context.worktreeRoot, "constructor"), "old constructor");
  const baseline = snapshotWorkspace(context.worktreeRoot, copy, ["."]);
  fs.writeFileSync(path.join(copy, "__proto__"), "new proto");
  fs.writeFileSync(path.join(copy, "constructor"), "new constructor");
  fs.mkdirSync(path.join(copy, ".GiT")); fs.writeFileSync(path.join(copy, ".GiT/HEAD"), "forbidden");
  const result = applyWorkspace(context.worktreeRoot, copy, baseline, ["."], true);
  assert.deepEqual(result.applied.sort(), ["__proto__", "constructor"]);
  assert.equal(fs.readFileSync(path.join(context.worktreeRoot, "__proto__"), "utf8"), "new proto");
  assert.equal(fs.readFileSync(path.join(context.worktreeRoot, "constructor"), "utf8"), "new constructor");
  assert.equal(fs.existsSync(path.join(context.worktreeRoot, ".GiT/HEAD")), false);
  assert.throws(() => normalizePaths([".GiT/config"]), { code: "unsupported_scope" });
  assert.throws(() => normalizePaths(["nested/.CoDeX/config.toml"]), { code: "unsupported_scope" });
});

test("steer and interrupt target the active original connection and deduplicate", async (t) => {
  const context = fixture(t);
  const job = await runAligned({ operation: "start", requestId: "steer-and-cancel", userText: "HANG", access: { mode: "read-only" }, background: true }, context);
  let running;
  for (let i = 0; i < 100; i++) {
    running = await executeOperation({ operation: "status", taskId: job.taskId, jobId: job.jobId }, context);
    if (running.turnId) break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.ok(running.turnId);
  const request = { operation: "steer", requestId: "steer", taskId: job.taskId, jobId: job.jobId, expectedTurnId: running.turnId, userText: "Focus on concurrency" };
  const steered = await executeOperation(request, context);
  assert.equal(steered.controlAccepted, true);
  assert.equal((await executeOperation(request, context)).controlAccepted, true);
  const wrong = await executeOperation({ ...request, requestId: "wrong", expectedTurnId: "other" }, context);
  assert.equal(wrong.code, "turn_changed");
  const upgrade = await executeOperation({ ...request, requestId: "upgrade", access: { mode: "workspace-write" } }, context);
  assert.equal(upgrade.code, "unsupported_scope");
  const cancel = await executeOperation({ operation: "cancel", requestId: "cancel", taskId: job.taskId, jobId: job.jobId, expectedTurnId: running.turnId }, context);
  assert.equal(cancel.controlAccepted, true);
  const done = await executeOperation({ operation: "wait", taskId: job.taskId, jobId: job.jobId, timeoutMs: 5000 }, context);
  assert.equal(done.status, "cancelled");
  const result = await executeOperation({ operation: "result", taskId: job.taskId, jobId: job.jobId }, context);
  assert.equal(result.result.supplements.length, 1);
});

for (const [stop, text] of [["failed", "WRITE FAIL_AFTER_EDIT"], ["cancelled", "WRITE HANG"]]) {
  test("a " + stop + " turn preserves the original worktree and reports its isolated changes", async t => {
    const context = fixture(t);
    fs.writeFileSync(path.join(context.worktreeRoot, "allowed.txt"), "starting bytes");
    const job = await runAligned({operation:"start",requestId:"start",userText:text,background:true,isolatedWorkspace:true,
      access:{mode:"workspace-write",paths:["allowed.txt"]}}, context);
    if (stop === "cancelled") {
      let running;
      for (let n=0;n<100;n++) {
        running=await executeOperation({operation:"status",taskId:job.taskId,jobId:job.jobId},context);
        if (running.turnId) break;
        await new Promise(resolve=>setTimeout(resolve,20));
      }
      assert.ok(running.turnId);
      const acknowledged=await executeOperation({operation:"cancel",requestId:"cancel",taskId:job.taskId,jobId:job.jobId,expectedTurnId:running.turnId},context);
      assert.equal(acknowledged.controlAccepted,true);
    }
    const done=await executeOperation({operation:"wait",taskId:job.taskId,jobId:job.jobId,timeoutMs:8000},context);
    assert.equal(done.status, stop);
    assert.equal(fs.readFileSync(path.join(context.worktreeRoot,"allowed.txt"),"utf8"),"starting bytes");
    const terminal=await executeOperation({operation:"result",taskId:job.taskId,jobId:job.jobId},context);
    assert.deepEqual(terminal.result.differences.applied,[]);
    assert.ok(terminal.result.differences.changes.some(change=>change.path==="allowed.txt"));
  });
}

test("result evidence belongs to the requested Codex thread and turn", async t => {
  const context = fixture(t);
  const job = await runAligned({operation:"start",requestId:"root",userText:"OTHER_THREAD_EVENT",access:{mode:"read-only"},timeoutMs:8000},context);
  const response = await executeOperation({operation:"result",taskId:job.taskId,jobId:job.jobId},context);
  assert.doesNotMatch(response.result.output,/Unrelated evidence/);
  assert.ok(response.result.evidence.every(item=>item.text!=="Unrelated evidence"));
});

test("directory selection lists only matching goals and replays the original request after a second task appears", async t => {
  const context = fixture(t);
  const directory = path.join(context.worktreeRoot, "orders");
  const sibling = path.join(context.worktreeRoot, "billing");
  fs.mkdirSync(directory); fs.mkdirSync(sibling);
  const initial = (goal, requestId) => ({operation: "align", directory, requestId, userText: goal,
    brief: {goal, acceptance: ["Explain the evidence"], access: {mode: "read-only"}}});
  const firstRequest = initial("Review orders", "first");
  const first = await executeOperation(firstRequest, context);
  const second = await executeOperation(initial("Review concurrent orders", "second"), context);
  assert.equal(first.status, "completed");
  assert.equal(second.status, "completed");
  const ambiguous = await executeOperation({operation: "result", directory}, context);
  assert.equal(ambiguous.code, "ambiguous_task");
  assert.deepEqual(new Set(ambiguous.choices.map(choice => choice.taskId)), new Set([first.taskId, second.taskId]));
  assert.equal((await executeOperation(firstRequest, context)).jobId, first.jobId);
  assert.equal((await executeOperation({operation: "result", directory, jobId: first.jobId}, context)).jobId, first.jobId);
  assert.equal((await executeOperation({operation: "result", directory: sibling, taskId: first.taskId}, context)).code, "not_found");
  const other = {...context, conversationId: "other"};
  assert.deepEqual((await executeOperation({operation: "list", directory}, other)).tasks, []);
  assert.equal((await executeOperation({operation: "result", directory, jobId: first.jobId}, other)).code, "not_found");
  const bad = initial("Write outside orders", "outside");
  bad.brief.access = {mode:"workspace-write", paths:["billing"]};
  assert.equal((await executeOperation(bad, context)).code, "unsupported_scope");
});

test("a native instruction issued in A can apply a directory-scoped change in B", async t => {
  const context = fixture(t);
  const a = context.worktreeRoot;
  const b = path.join(path.dirname(a), "worktree B");
  fs.mkdirSync(b);
  execFileSync("git", ["init", "--quiet", b]);
  fs.writeFileSync(path.join(a, "allowed.txt"), "keep A");
  fs.writeFileSync(path.join(b, "allowed.txt"), "before B");
  fs.writeFileSync(path.join(b, "outside.txt"), "keep B sibling");
  const {processHook, consumeTicket} = await import("../plugins/codex/runtime/host-context.mjs");
  const options = {stateRoot: context.stateRoot, installationRoot: context.installationRoot};
  const host = "zcode";
  const userText = "WRITE only allowed.txt in worktree B.";
  processHook(host, {cwd:a, session_id:"review", hook_event_name:"UserPromptSubmit", prompt:userText}, options);
  async function send(request) {
    const command = 'node -e "process.exit(78)" # codex-plugin-any ' + JSON.stringify({schemaVersion:1, directory:b, ...request});
    const hook = processHook(host, {cwd:a, session_id:"review", hook_event_name:"PreToolUse", tool_name:"Bash", tool_input:{command}}, options);
    const token = hook.hookSpecificOutput.updatedInput.command.match(/--ticket ([a-f0-9-]+)/)[1];
    const ticket = consumeTicket(token, {stateRoot:context.stateRoot});
    return executeOperation(ticket.request, {...ticket.context, workflow:context.workflow});
  }
  const access = {mode:"workspace-write",paths:["allowed.txt"]};
  const first = await send({operation:"align",requestId:"first",userText,brief:{goal:userText,access,acceptance:["Only allowed.txt in B changes"]}});
  assert.equal(first.status,"completed");
  const second = await send({operation:"align",requestId:"challenge",question:"Which directory and file may change?"});
  assert.equal(second.status,"completed");
  assert.equal((await send({operation:"accept-alignment",requestId:"accept",assessment:"Only B/allowed.txt may change."})).ok,true);
  const job = await send({operation:"start",requestId:"run",userText,access});
  assert.equal(job.status,"completed",JSON.stringify(job));
  assert.equal(fs.readFileSync(path.join(b,"allowed.txt"),"utf8"),"codex edit\n");
  assert.equal(fs.readFileSync(path.join(b,"outside.txt"),"utf8"),"keep B sibling");
  assert.equal(fs.readFileSync(path.join(a,"allowed.txt"),"utf8"),"keep A");
});

test("a file selection binds exactly one file even when no write paths are supplied", async t => {
  const ctx = fixture(t);
  const file = path.join(ctx.worktreeRoot, "user.txt");
  const send = request => executeOperation({file, ...request}, ctx);
  const userText = "Update only user.txt";
  const access = {mode: "workspace-write"};
  const brief = {goal:userText, acceptance:["Update the selected file only"], access};
  for (const [index, name] of [".", "sibling.txt", "user.txt/child"].entries()) {
    const invalid = await send({operation:"align",requestId:"scope-"+index,userText,brief:{...brief, access:{...access,paths:[name]}}});
    assert.equal(invalid.code, "unsupported_scope", JSON.stringify(invalid));
  }
  const both = await send({operation:"list",directory:ctx.worktreeRoot});
  assert.equal(both.code, "invalid_request");
  const job = await send({operation:"align",requestId:"one",userText,brief});
  assert.equal(job.status, "completed", JSON.stringify(job));
  assert.equal(job.brief.file, "user.txt");
  assert.equal(job.brief.directory, undefined);
  assert.deepEqual(job.brief.access.paths, ["user.txt"]);
  assert.equal((await send({operation:"list"})).tasks[0].jobId, job.jobId);
  assert.deepEqual((await executeOperation({directory:ctx.worktreeRoot,operation:"list"},ctx)).tasks, []);
  assert.equal((await executeOperation({file:path.join(ctx.worktreeRoot,"sibling.txt"),operation:"status",taskId:job.taskId},ctx)).code, "not_found");
});

test("a replacement directory cannot be copied back or mistaken for deletion of the selected file", t => {
  const ctx = fixture(t);
  const copy = path.join(ctx.stateRoot, "copy");
  const baseline = snapshotWorkspace(ctx.worktreeRoot, copy, ["user.txt"]);
  fs.unlinkSync(path.join(copy, "user.txt"));
  fs.mkdirSync(path.join(copy, "user.txt"));
  fs.writeFileSync(path.join(copy, "user.txt", "unexpected.txt"), "generated");
  const result = applyWorkspace(ctx.worktreeRoot, copy, baseline, ["user.txt"], true, undefined, "user.txt");
  assert.ok(result.conflicts.includes("user.txt"));
  assert.deepEqual(result.applied, []);
  assert.equal(result.changes.find(change => change.path.endsWith("unexpected.txt")).authorized, false);
  assert.equal(fs.readFileSync(path.join(ctx.worktreeRoot, "user.txt"), "utf8"), "user edit\n");
});

test("a single-file delegation runs with an unrelated tracked documentation symlink", async t => {
  const ctx = fixture(t);
  const file = path.join(ctx.worktreeRoot, "allowed.txt");
  fs.writeFileSync(file, "original\n");
  fs.symlinkSync("user.txt", path.join(ctx.worktreeRoot, "guide.txt"));
  execFileSync("git", ["init", "--quiet"], { cwd: ctx.worktreeRoot });
  execFileSync("git", ["add", "."], { cwd: ctx.worktreeRoot });

  const send = request => executeOperation({ ...request, file }, ctx);
  const request = await prepareExecution({ operation: "start", requestId: "edit-with-link",
    userText: "WRITE only allowed.txt", access: { mode: "workspace-write", paths: ["allowed.txt"] } }, ctx, send);
  const job = await send(request);
  assert.equal(job.status, "completed", JSON.stringify(job));
  assert.equal(fs.readFileSync(file, "utf8"), "codex edit\n");
  assert.equal(fs.readlinkSync(path.join(ctx.worktreeRoot, "guide.txt")), "user.txt");
  assert.equal(fs.readFileSync(path.join(ctx.worktreeRoot, "user.txt"), "utf8"), "user edit\n");
  assert.equal(fs.existsSync(path.join(ctx.worktreeRoot, "outside.txt")), false);
});

test("a specifically authorized ignored file is present in its writable snapshot", t => {
  const ctx = fixture(t);
  execFileSync("git", ["init", "--quiet", ctx.worktreeRoot]);
  fs.writeFileSync(path.join(ctx.worktreeRoot, ".gitignore"), "*.local\n");
  fs.writeFileSync(path.join(ctx.worktreeRoot, "selected.local"), "keep existing input");
  fs.writeFileSync(path.join(ctx.worktreeRoot, "other.local"), "unrelated");
  const copy = path.join(ctx.stateRoot, "copy");
  const baseline = snapshotWorkspace(ctx.worktreeRoot, copy, ["selected.local"], "selected.local");
  assert.ok(baseline["selected.local"]);
  assert.equal(fs.readFileSync(path.join(copy, "selected.local"), "utf8"), "keep existing input");
  assert.equal(fs.existsSync(path.join(copy, "other.local")), false);
});

test("a file deleted before a writable snapshot is not recreated from an empty input", t => {
  const ctx = fixture(t);
  const name = "user.txt";
  fs.unlinkSync(path.join(ctx.worktreeRoot, name));
  assert.throws(() => snapshotWorkspace(ctx.worktreeRoot, path.join(ctx.stateRoot, "copy"), [name], name),
    error => error.code === "scope_conflict");
  assert.equal(fs.existsSync(path.join(ctx.worktreeRoot, name)), false);
});
