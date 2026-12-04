import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { executeOperation } from "../plugins/codex/runtime/jobs/engine.mjs";
import { prepareExecution, runAligned } from "./delegation-alignment-helper.mjs";
import { installDelegationCodex } from "./delegation-runtime-fixture.mjs";
import { alive, digest, transact } from "../plugins/codex/runtime/jobs/store.mjs";

const bin = fs.mkdtempSync(path.join(os.tmpdir(), "delegation-concurrency-bin-"));
installDelegationCodex(bin);
process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`;
process.env.CODEX_HOME = bin;
test.after(() => fs.rmSync(bin, { recursive: true, force: true }));
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "delegation-concurrency-"));
  const worktreeRoot = path.join(root, "worktree"); fs.mkdirSync(worktreeRoot);
  fs.writeFileSync(path.join(worktreeRoot, "allowed.txt"), "user edit\n");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { hostId: "claude", conversationId: "chat", worktreeRoot, stateRoot: path.join(root, "state"),
    installationRoot: path.resolve("plugins/codex"), workflow: { defaultText: "Verify", projectText: "", sha256: "workflow", source: "fixture" } };
}
function subprocess(request, context) {
  const module = new URL("../plugins/codex/runtime/jobs/engine.mjs", import.meta.url).href;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", `import {executeOperation} from ${JSON.stringify(module)};let input='';for await(const c of process.stdin)input+=c;const {request,context}=JSON.parse(input);console.log(JSON.stringify(await executeOperation(request,context)));`], { stdio: ["pipe", "pipe", "pipe"] });
    let output = "", errors = "";
    child.stdout.on("data", (chunk) => output += chunk); child.stderr.on("data", (chunk) => errors += chunk);
    child.on("error", reject);
    child.on("close", (code) => { try { assert.equal(code, 0, errors); resolve(JSON.parse(output)); } catch (error) { reject(error); } });
    child.stdin.end(JSON.stringify({ request, context }));
  });
}
async function waitTurn(job, context) {
  for (let i = 0; i < 100; i++) {
    const status = await executeOperation({ operation: "status", taskId: job.taskId, jobId: job.jobId }, context);
    if (status.turnId) return status;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail("turn was not started");
}

test("two processes reserve one request and dispatch one execution", async (t) => {
  const context = fixture(t);
  const request = await prepareExecution({ operation: "start", requestId: "duplicate", userText: "SLOW", access: { mode: "read-only" }, background: true }, context);
  const [a, b] = await Promise.all([subprocess(request, context), subprocess(request, context)]);
  assert.equal(a.ok, true); assert.equal(a.taskId, b.taskId); assert.equal(a.jobId, b.jobId);
  const done = await executeOperation({ operation: "wait", taskId: a.taskId, jobId: a.jobId, timeoutMs: 5000 }, context);
  assert.equal(done.status, "completed");
  const state = JSON.parse(fs.readFileSync(path.join(context.stateRoot, "tasks", a.taskId, "tmp", "fixture.json")));
  assert.equal(state.starts, 1);
});

test("an unknown server outcome keeps the write reservation across hosts", async (t) => {
  const context = fixture(t);
  const job = await runAligned({ operation: "start", requestId: "unknown", userText: "DISCONNECT", access: { mode: "workspace-write" }, timeoutMs: 5000 }, context);
  assert.equal(job.outcomeUnknown, true);
  const foreign = await runAligned({ operation: "start", requestId: "other", userText: "Edit", access: { mode: "workspace-write" }, background: true }, { ...context, hostId: "zcode", conversationId: "other" });
  assert.equal(foreign.code, "busy");
  const continuation = await executeOperation({ operation: "align", requestId: "continue", taskId: job.taskId, userText: "Continue",
    workflowSha256: context.workflow.sha256, brief: { goal: "Continue", access: { mode: "read-only" }, acceptance: ["Inspect the outcome"] } }, context);
  assert.equal(continuation.code, "busy");
});

test("a completion event recovers a missing turn/start receipt without replay", async (t) => {
  const context = fixture(t);
  const job = await runAligned({ operation: "start", requestId: "drop", userText: "DROP_RECEIPT", access: { mode: "read-only" }, timeoutMs: 5000 }, context);
  assert.equal(job.status, "completed");
  const state = JSON.parse(fs.readFileSync(path.join(context.stateRoot, "tasks", job.taskId, "tmp", "fixture.json")));
  assert.equal(state.starts, 1);
});

test("background user edits prevent all authorized return writes", async (t) => {
  const context = fixture(t);
  const job = await runAligned({ operation: "start", requestId: "cas", userText: "SLOW WRITE", isolatedWorkspace: true, access: { mode: "workspace-write", paths: ["allowed.txt"] }, background: true }, context);
  await waitTurn(job, context);
  fs.writeFileSync(path.join(context.worktreeRoot, "allowed.txt"), "new user edit\n");
  const done = await executeOperation({ operation: "wait", taskId: job.taskId, jobId: job.jobId, timeoutMs: 5000 }, context);
  assert.equal(done.status, "failed"); assert.equal(done.code, "scope_conflict");
  assert.equal(fs.readFileSync(path.join(context.worktreeRoot, "allowed.txt"), "utf8"), "new user edit\n");
});

test("OS transaction lock is released when the owner process is killed", async (t) => {
  const context = fixture(t);
  const module = new URL("../plugins/codex/runtime/jobs/store.mjs", import.meta.url).href;
  const child = spawn(process.execPath, ["--input-type=module", "-e", `import {transact} from ${JSON.stringify(module)};await transact(${JSON.stringify(context.stateRoot)},async()=>{console.log('locked');await new Promise(()=>{});});`], { stdio: ["ignore", "pipe", "pipe"] });
  await new Promise((resolve) => child.stdout.once("data", resolve));
  child.kill("SIGKILL");
  await new Promise((resolve) => child.once("close", resolve));
  const result = await transact(context.stateRoot, (state) => { state.lockRecovery = true; return true; });
  assert.equal(result, true);
});

test("a persisted terminal artifact repairs a crash before terminal state publication", async (t) => {
  const context = fixture(t);
  const job = await runAligned({ operation: "start", requestId: "artifact", userText: "Investigate", access: { mode: "read-only" }, timeoutMs: 5000 }, context);
  assert.equal(job.status, "completed");
  await transact(context.stateRoot, (state) => {
    const task = state.tasks[job.taskId], current = task.jobs.find(entry => entry.jobId === job.jobId);
    current.status = "running"; current.workerPid = 2147483000; current.resultVersion = null;
    task.activeJobId = current.jobId;
  });
  const recovered = await executeOperation({ operation: "status", taskId: job.taskId, jobId: job.jobId }, context);
  assert.equal(recovered.status, "completed");
  assert.equal(recovered.outcomeUnknown, false);
  assert.equal(recovered.resultVersion, job.resultVersion);
});

test("omitted access defaults to read-only", async (t) => {
  const context = fixture(t);
  const job = await runAligned({ operation: "start", requestId: "default-read", userText: "Investigate", timeoutMs: 5000 }, context);
  assert.equal(job.ok, true); assert.equal(job.status, "completed");
  const state = JSON.parse(fs.readFileSync(path.join(context.stateRoot, "state.json")));
  assert.equal(state.tasks[job.taskId].jobs.find(entry => entry.jobId === job.jobId).request.access.mode, "read-only");
});

test("concurrent continuations reserve one active job and wait timeout does not restart it", async (t) => {
  const context = fixture(t);
  const first = await runAligned({ operation: "start", requestId: "initial", userText: "Investigate", timeoutMs: 5000 }, context);
  const request = await prepareExecution({ operation: "continue", requestId: "plan-continuation", taskId: first.taskId, userText: "SLOW", access: { mode: "read-only" }, background: true }, context);
  const outputs = await Promise.all([subprocess({ ...request, requestId: "continue-a" }, context), subprocess({ ...request, requestId: "continue-b" }, context)]);
  assert.equal(outputs.filter((entry) => entry.ok).length, 1);
  assert.equal(outputs.find((entry) => !entry.ok).code, "busy");
  const job = outputs.find((entry) => entry.ok);
  const waiting = await executeOperation({ operation: "wait", taskId: job.taskId, jobId: job.jobId, timeoutMs: 1 }, context);
  assert.equal(waiting.waitTimedOut, true);
  assert.equal(waiting.jobId, job.jobId);
  const done = await executeOperation({ operation: "wait", taskId: job.taskId, jobId: job.jobId, timeoutMs: 5000 }, context);
  assert.equal(done.status, "completed");
  const state = JSON.parse(fs.readFileSync(path.join(context.stateRoot, "tasks", job.taskId, "tmp", "fixture.json")));
  assert.equal(state.starts, 2);
});

test("all directed operations reject another conversation even with known IDs", async (t) => {
  const context = fixture(t);
  const job = await runAligned({ operation: "start", requestId: "owned", userText: "SLOW", background: true }, context);
  const running = await waitTurn(job, context);
  const foreign = { ...context, conversationId: "foreign" };
  for (const operation of ["status", "wait", "result", "continue", "steer", "cancel", "ack"]) {
    const result = await executeOperation({ operation, requestId: operation, taskId: job.taskId, jobId: job.jobId,
      userText: "Inspect", expectedTurnId: running.turnId, resultVersion: "unknown", delivery: "delivered", access: operation === "continue" ? { mode: "read-only" } : undefined }, foreign);
    assert.equal(result.code, "not_found", operation);
    assert.equal(result.threadId, undefined);
  }
  const list = await executeOperation({ operation: "list" }, foreign); assert.deepEqual(list.tasks, []);
  await executeOperation({ operation: "wait", taskId: job.taskId, jobId: job.jobId, timeoutMs: 5000 }, context);
});

test("a missing steer receipt is not replayed after completion", async (t) => {
  const context = fixture(t);
  const job = await runAligned({ operation: "start", requestId: "lost-control", userText: "SLOW", background: true }, context);
  const running = await waitTurn(job, context);
  const request = { operation: "steer", requestId: "control", taskId: job.taskId, jobId: job.jobId,
    expectedTurnId: running.turnId, userText: "DROP_CONTROL_RECEIPT" };
  const original = await executeOperation(request, context);
  assert.equal(original.ok, false); assert.equal(original.code, "outcome_unknown");
  const repeated = await executeOperation(request, context);
  assert.equal(repeated.ok, false);
  const state = JSON.parse(fs.readFileSync(path.join(context.stateRoot, "tasks", job.taskId, "tmp", "fixture.json")));
  assert.equal(state.steers, 1);
});

async function crashBeforeDispatch(t, context, requestId) {
  const request = await prepareExecution({ operation: "start", requestId, userText: "Edit allowed.txt", access: { mode: "workspace-write", paths: ["allowed.txt"] }, background: true }, context);
  const blockedBin = path.join(path.dirname(context.stateRoot), "blocked-bin");
  const marker = path.join(blockedBin, "claimed");
  installDelegationCodex(blockedBin);
  const executable = path.join(blockedBin, "codex");
  fs.writeFileSync(executable, fs.readFileSync(executable, "utf8").replace('case "thread/resume": thread =', `case "thread/resume": fs.writeFileSync(${JSON.stringify(marker)}, "claimed"); break; case "unused-thread/resume": thread =`));
  const previousPath = process.env.PATH;
  let job;
  try {
    process.env.PATH = `${blockedBin}${path.delimiter}${previousPath}`;
    job = await executeOperation(request, context);
  } finally { process.env.PATH = previousPath; }
  for (let i = 0; i < 300 && !fs.existsSync(marker); i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(fs.existsSync(marker), true, "Worker reached thread resume before turn dispatch");
  const state = JSON.parse(fs.readFileSync(path.join(context.stateRoot, "state.json")));
  const current = state.tasks[job.taskId].jobs.find(entry => entry.jobId === job.jobId);
  assert.equal(current.workerClaimed, true);
  assert.equal(current.dispatchAttempted, false);
  process.kill(current.workerPid, "SIGKILL");
  for (let i = 0; i < 300 && alive(current.workerPid); i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(alive(current.workerPid), false);
  return { request, job, token: current.writeToken };
}

test("retrying the original request safely terminates a claimed worker lost before dispatch", async t => {
  const context = fixture(t);
  const { request, job } = await crashBeforeDispatch(t, context, "crashed-retry");
  const retried = await executeOperation(request, context);
  assert.equal(retried.jobId, job.jobId);
  assert.equal(retried.status, "failed", JSON.stringify(retried));
  assert.equal(retried.code, "worker_lost_before_dispatch");
  assert.equal(retried.outcomeUnknown, false);
  const result = await executeOperation({ operation: "result", taskId: job.taskId, jobId: job.jobId }, context);
  assert.equal(result.result.status, "failed");
  const state = JSON.parse(fs.readFileSync(path.join(context.stateRoot, "state.json")));
  assert.equal(state.tasks[job.taskId].activeJobId, null);
  assert.equal(state.writes[digest(context.worktreeRoot)], undefined);
});

test("a different writer reclaims a pre-dispatch crash without first querying the old task", async t => {
  const context = fixture(t);
  await crashBeforeDispatch(t, context, "crashed-other");
  const other = { ...context, hostId: "zcode", conversationId: "other-writer" };
  const result = await runAligned({ operation: "start", requestId: "replacement", userText: "Edit allowed.txt", access: { mode: "workspace-write", paths: ["allowed.txt"] }, timeoutMs: 5000 }, other);
  assert.equal(result.status, "completed", JSON.stringify(result));
});

test("pre-dispatch recovery preserves another writer's reservation", async t => {
  const context = fixture(t);
  const { job } = await crashBeforeDispatch(t, context, "crashed-token");
  const replacement = { taskId: "another-task", jobId: "another-job", token: "new-reservation" };
  await transact(context.stateRoot, state => { state.writes[digest(context.worktreeRoot)] = replacement; });
  const result = await executeOperation({ operation: "status", taskId: job.taskId, jobId: job.jobId }, context);
  assert.equal(result.status, "failed", JSON.stringify(result));
  const state = JSON.parse(fs.readFileSync(path.join(context.stateRoot, "state.json")));
  assert.deepEqual(state.writes[digest(context.worktreeRoot)], replacement);
});
