import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { processHook } from "../plugins/codex/runtime/host-context.mjs";
import { CodexAppServerClient } from "../plugins/codex/scripts/lib/app-server.mjs";
import { threadParameters } from "../plugins/codex/runtime/codex/executor.mjs";
import { executeOperation } from "../plugins/codex/runtime/jobs/engine.mjs";
import { runAligned } from "./delegation-alignment-helper.mjs";
import { installDelegationCodex } from "./delegation-runtime-fixture.mjs";

test("thread start and resume pass through a named Codex profile only when selected", () => {
  for (const threadId of [undefined, "existing-thread"]) {
    const identity = threadId ? {threadId} : {ephemeral: false, serviceName: "codex_plugin_any"};
    assert.deepEqual(threadParameters("/selection", { approvalPolicy: "never", approvalsReviewer: "user" }, threadId),
      {...identity, cwd: "/selection"});
    assert.deepEqual(threadParameters("/selection", { brief: { permissionProfile: ":read-only" } }, threadId),
      {...identity, cwd: "/selection", permissions: ":read-only"});
  }
});

function setup(t, requestMethod, { interruptStatuses } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "delegation-native-policy-")));
  const worktreeRoot = path.join(root, "worktree");
  const bin = path.join(root, "bin");
  fs.mkdirSync(worktreeRoot);
  fs.writeFileSync(path.join(worktreeRoot, "allowed.txt"), "original");
  installDelegationCodex(bin);
  const script = path.join(bin, "codex");
  let source = fs.readFileSync(script, "utf8").replace('config:{mcp_servers:', 'config:{approval_policy:"never",approvals_reviewer:"user",mcp_servers:')
    .replaceAll('id:m.params.permissions', 'id:m.params.permissions ?? (m.method === "thread/resume" ? ":read-only" : ":workspace")')
    .replaceAll('thread:{id:thread},activePermissionProfile:', 'thread:{id:thread},model:m.params.model === "unavailable-model" ? "different-model" : m.params.model,activePermissionProfile:')
    .replace('const m = JSON.parse(line); if (!m.id) return;', 'const m = JSON.parse(line); state.rpc = [...(state.rpc || []), {method:m.method,params:m.params}]; save(); if (!m.id) return;');
  if (requestMethod) {
    const methods = Array.isArray(requestMethod) ? requestMethod : [requestMethod];
    source = source.replace('let timer, turn, thread, answer, waitingForClarification;', `let timer, turn, thread, answer, waitingForClarification;
const decisionMethods = ${JSON.stringify(methods)};
let decisionIndex = 0, decisionCommand = "cat allowed.txt";
const nextDecision = () => {
  if (decisionIndex >= decisionMethods.length) { timer = setTimeout(() => done(), 80); return; }
  const method = decisionMethods[decisionIndex];
  const id = "native-decision-" + decisionIndex++;
  if (method === "item/fileChange/requestApproval") send({method:"item/started",params:{threadId:thread,turnId:turn,
    item:{type:"fileChange",id:"item-" + decisionIndex,status:"inProgress",changes:[{path:path.join(process.cwd(),"allowed.txt"),kind:{type:"update",move_path:null},diff:"fixture change"}]}}});
  const common = {threadId:thread, turnId:turn, itemId:"item-" + decisionIndex, startedAtMs:Date.now()};
  let params;
  if (method === "applyPatchApproval") params = {conversationId:thread,callId:common.itemId,
    fileChanges:{[path.join(process.cwd(),"allowed.txt")]:{type:"update",unified_diff:"fixture diff",move_path:null}},reason:null,grantRoot:null};
  else if (method === "execCommandApproval") params = {conversationId:thread,callId:common.itemId,
    approvalId:null,command:["/bin/sh","-c",decisionCommand],cwd:process.cwd(),reason:null,parsedCmd:[]};
  else if (method === "item/fileChange/requestApproval") params = {...common,reason:null,grantRoot:null};
  else if (method === "item/permissions/requestApproval") params = {...common,cwd:process.cwd(),environmentId:null,reason:null,
    permissions:{network:null,fileSystem:{read:[process.cwd()],write:null}}};
  else if (method === "item/tool/requestUserInput") params = {...common,
    questions:[{id:"scope",header:"Scope",question:"Proceed?",options:[{label:"Only selected file",description:"Keep the scope"}]}]};
  else if (method === "mcpServer/elicitation/request") params = {...common,serverName:"fixture",mode:"form",message:"Confirm scope",
    requestedSchema:{type:"object",properties:{scope:{type:"string"}}}};
  else params = {...common,kind:"command",environmentId:null,command:decisionCommand,cwd:process.cwd(),availableDecisions:["accept","decline","cancel"]};
  send({id,method,params});
};`);
    source = source.replace('const m = JSON.parse(line);', `const m = JSON.parse(line);
if (typeof m.id === "string" && m.id.startsWith("native-decision-")) {
  state.decisions = [...(state.decisions || []), m]; save();
  fs.writeFileSync(path.join(process.env.TMPDIR,"decision.json"),JSON.stringify(m));
  if (["cancel", "abort"].includes(m.result?.decision)) done("interrupted");
  else nextDecision();
  return;
}`);
    source = source.replace('if(!text.includes("HANG")) timer=', 'decisionCommand = text.includes("WRITE") ? "printf accepted > allowed.txt" : "cat allowed.txt"; nextDecision(); if(false) timer=');
  }
  if (interruptStatuses) {
    source = source.replace('reply({}); done("interrupted"); break;',
      `reply({}); setTimeout(() => { for (const status of ${JSON.stringify(interruptStatuses)}) { answer = status; done(status); } }, 150); break;`);
  }
  fs.writeFileSync(script, source);
  const oldPath = process.env.PATH;
  const oldHome = process.env.CODEX_HOME;
  process.env.PATH = `${bin}${path.delimiter}${oldPath}`;
  process.env.CODEX_HOME = bin;
  t.after(async () => {
    const stateFile = path.join(root, "codex-plugin-any", "state.json");
    if (fs.existsSync(stateFile)) {
      const state = JSON.parse(fs.readFileSync(stateFile));
      for (const task of Object.values(state.tasks)) for (const job of task.jobs) {
        if (!["completed", "failed", "cancelled"].includes(job.status) && job.workerPid) {
          try { process.kill(job.workerPid, "SIGTERM"); } catch (error) { if (error.code !== "ESRCH") throw error; }
        }
      }
    }
    process.env.PATH = oldPath; if (oldHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = oldHome; fs.rmSync(root, { recursive: true, force: true }); });
  return { root, context: { hostId: "claude", conversationId: "native-policy", worktreeRoot, stateRoot: path.join(root, "codex-plugin-any"),
    workflow: { sha256: "fixture", defaultText: "Preserve edits", projectText: "", source: "fixture" } } };
}

test("the default execution uses the original worktree, native permissions, and exact host prompt", async t => {
  const { context } = setup(t);
  const prompt = "Inspect the selected file first.\nUse the existing checkout.";
  const job = await runAligned({ operation: "start", requestId: "native-defaults", userText: "Inspect the file",
    access: { mode: "workspace-write", paths: ["allowed.txt"] }, prompt, timeoutMs: 5000 }, context);
  assert.equal(job.status, "completed", JSON.stringify(job));
  const ledger = ledgerFor(context, job);
  for (const { method, params } of ledger.rpc.filter(call => ["thread/start", "thread/resume", "turn/start"].includes(call.method))) {
    assert.equal(params.cwd, context.worktreeRoot, method);
    for (const field of ["permissions", "sandbox", "sandboxPolicy", "runtimeWorkspaceRoots", "approvalPolicy", "approvalsReviewer"]) {
      assert.equal(Object.hasOwn(params, field), false, `${method} ${field}`);
    }
  }
  assert.equal(ledger.rpc.some(call => call.method === "command/exec"), false);
  assert.equal(ledger.lastTurn.input[0].text, prompt);
  assert.equal(fs.existsSync(path.join(context.stateRoot, "tasks", job.taskId, "workspace")), false);
});

test("a legacy plugin checkpoint uses the current native default on the next delegation", async t => {
  const base = setup(t).context;
  const context = { ...base, hostId: "antigravity" };
  const first = await runAligned({ operation: "start", requestId: "legacy", userText: "Inspect the file", timeoutMs: 5000 }, context);
  assert.equal(first.status, "completed", JSON.stringify(first));
  const selected = { taskId: first.taskId, jobId: first.jobId, resultVersion: first.resultVersion };
  const assessed = await executeOperation({ operation: "assess", requestId: "legacy-assess", ...selected,
    review: { answer: "The host confirmed fixture evidence.", checks: first.brief.acceptance.map(criterion => ({ criterion, status: "met", evidence: "The fixture reported evidence." })) } }, context);
  const delivered = await executeOperation({ operation: "ack", requestId: "legacy-delivered", ...selected,
    delivery: "delivered", assessmentVersion: assessed.assessment.assessmentVersion }, context);
  assert.equal(delivered.desktopResume?.ready, true, JSON.stringify(delivered));
  const statePath = path.join(context.stateRoot, "state.json");
  const state = JSON.parse(fs.readFileSync(statePath));
  delete state.tasks[first.taskId].permissionProfileOverride;
  state.tasks[first.taskId].jobs.at(-1).desktopResume = { ready: true, profile: ":read-only" };
  fs.writeFileSync(statePath, JSON.stringify(state));
  const next = await runAligned({ operation: "continue", requestId: "migrated", taskId: first.taskId,
    userText: "Review details", timeoutMs: 5000 }, context);
  assert.equal(next.status, "completed", JSON.stringify(next));
  assert.equal(next.threadId, first.threadId);
  const calls = ledgerFor(context, next).rpc;
  const probe = calls.findIndex(call => call.method === "thread/start" && call.params.ephemeral === true);
  assert.ok(probe >= 0);
  assert.deepEqual(calls[probe].params, { cwd: context.worktreeRoot, ephemeral: true });
  const resumed = calls.slice(probe + 1).find(call => call.method === "thread/resume");
  assert.equal(resumed.params.threadId, first.threadId);
  assert.equal(resumed.params.permissions, ":workspace");
  assert.equal(calls.filter(call => call.method === "thread/start" && call.params.ephemeral === true).length, 1);
});

test("dropping an explicit profile during new alignment restores the native default", async t => {
  const { context } = setup(t);
  const first = await runAligned({ operation: "start", requestId: "selected", userText: "Review the original file", timeoutMs: 5000 },
    context, { permissionProfile: ":read-only" });
  assert.equal(first.status, "completed", JSON.stringify(first));
  const selected = ledgerFor(context, first).rpc.filter(call => call.method === "turn/start");
  assert.ok(selected.length > 0 && selected.every(call => call.params.permissions === ":read-only"));
  const next = await runAligned({ operation: "continue", requestId: "local-default", taskId: first.taskId,
    userText: "Review the latest state", timeoutMs: 5000 }, context);
  assert.equal(next.status, "completed", JSON.stringify(next));
  const calls = ledgerFor(context, next).rpc;
  const probe = calls.findIndex(call => call.method === "thread/start" && call.params.ephemeral === true);
  assert.ok(probe >= 0);
  const resumed = calls.slice(probe + 1).find(call => call.method === "thread/resume");
  assert.equal(resumed.params.permissions, ":workspace");
  assert.equal(calls.filter(call => call.method === "turn/start").at(-1).params.permissions, undefined);
});

test("a mismatched model on resume preserves the record of a selected permission profile", async t => {
  const { context } = setup(t);
  const first = await runAligned({ operation: "start", requestId: "default", userText: "Inspect the file", timeoutMs: 5000 }, context);
  assert.equal(first.status, "completed", JSON.stringify(first));
  const failed = await executeOperation({ operation: "align", requestId: "failed-profile", taskId: first.taskId,
    workflowSha256: context.workflow.sha256, prompt: "Check how to review the new state.",
    brief: { goal: "Review the new state", acceptance: ["Identify the changes"], model: "unavailable-model", permissionProfile: ":read-only" } }, context);
  assert.equal(failed.status, "failed", JSON.stringify(failed));
  assert.equal(failed.code, "model_mismatch");
  assert.equal(failed.turnId, null);
  const state = JSON.parse(fs.readFileSync(path.join(context.stateRoot, "state.json")));
  assert.equal(state.tasks[first.taskId].permissionProfileOverride, ":read-only");
});

test("steer sends the host's prompt verbatim to the current turn", async t => {
  const { context } = setup(t);
  const job = await runAligned({ operation: "start", requestId: "active-prompt", userText: "Review finding 3",
    prompt: "Only review finding 3", background: true }, context);
  const active = await executeOperation({ operation: "wait", ...ref(job), afterProgressVersion: 0, timeoutMs: 5000 }, context);
  assert.equal(active.status, "running", JSON.stringify(active));
  assert.ok(active.turnId);
  const prompt = "  Test against concurrent requests.\nThen explain what the evidence establishes.  ";
  const steered = await executeOperation({ operation: "steer", requestId: "clarify", ...ref(active), expectedTurnId: active.turnId, prompt }, context);
  assert.equal(steered.controlAccepted, true, JSON.stringify(steered));
  const actual = ledgerFor(context, job).rpc.find(call => call.method === "turn/steer");
  assert.equal(actual.params.input[0].text, prompt);
  assert.equal((await executeOperation({ operation: "wait", ...ref(active), timeoutMs: 5000 }, context)).status, "completed");
});

test("all execution RPCs omit approval fields and retain isolated writeback restrictions", async t => {
  const { context } = setup(t);
  const job = await runAligned({ operation: "start", requestId: "inherited", userText: "WRITE allowed.txt", isolatedWorkspace: true,
    access: { mode: "workspace-write", paths: ["allowed.txt"] }, timeoutMs: 5000 }, context);
  assert.equal(job.status, "completed", JSON.stringify(job));
  const taskDirectory = path.join(context.stateRoot, "tasks", job.taskId);
  const ledger = JSON.parse(fs.readFileSync(path.join(taskDirectory, "tmp", "fixture.json")));
  for (const method of ["thread/start", "thread/resume", "turn/start"]) {
    const calls = ledger.rpc.filter(call => call.method === method);
    assert.ok(calls.length, `Expected ${method} to be observed`);
    for (const { params } of calls) {
      assert.equal(Object.hasOwn(params, "approvalPolicy"), false, method);
      assert.equal(Object.hasOwn(params, "approvalsReviewer"), false, method);
      assert.equal(Object.hasOwn(params.config ?? {}, "approval_policy"), false, method);
      assert.equal(Object.hasOwn(params.config ?? {}, "approvals_reviewer"), false, method);
    }
  }
  assert.equal(ledger.rpc.some(call => call.method === "config/read"), false);
  assert.equal(fs.readFileSync(path.join(context.worktreeRoot, "allowed.txt"), "utf8"), "codex edit\n");
  assert.equal(fs.existsSync(path.join(context.worktreeRoot, "outside.txt")), false);
});

const approvalMethods = ["item/commandExecution/requestApproval", "item/fileChange/requestApproval", "item/permissions/requestApproval", "item/tool/requestUserInput", "mcpServer/elicitation/request", "applyPatchApproval", "execCommandApproval"];
const ref = job => ({ taskId: job.taskId, jobId: job.jobId });
const respond = (job, decision, requestId, choice = "approve", extra = {}) => ({ operation: "respond", requestId, ...ref(job),
  expectedTurnId: job.turnId, decisionId: decision.decisionId, decision: choice, ...extra });
const ledgerFor = (context, job) => JSON.parse(fs.readFileSync(path.join(context.stateRoot, "tasks", job.taskId, "tmp", "fixture.json")));
async function pending(context, job) {
  const next = await executeOperation({ operation: "wait", ...ref(job), timeoutMs: 5000 }, context);
  assert.equal(next.ok, true, JSON.stringify(next));
  assert.equal(next.status, "running", JSON.stringify(next));
  assert.equal(next.pendingDecisions?.length, 1, JSON.stringify(next));
  assert.equal(typeof next.pendingDecisions[0].decisionId, "string");
  assert.ok(next.pendingDecisions[0].decisionId.length);
  assert.equal(next.pendingDecisions[0].threadId, next.threadId);
  assert.equal(next.pendingDecisions[0].turnId, next.turnId);
  return next;
}

for (const method of approvalMethods) {
  test(`native ${method} stays pending until the original host responds once`, async t => {
    const { context } = setup(t, method);
    const job = await runAligned({ operation: "start", requestId: "native-decision", userText: "WRITE allowed.txt",
      access: { mode: "workspace-write", paths: ["allowed.txt"] }, isolatedWorkspace: true, timeoutMs: 5000 }, context);
    assert.equal(job.status, "running", JSON.stringify(job));
    const waiting = await pending(context, job);
    const decision = waiting.pendingDecisions[0];
    assert.equal(decision.method, method);
    assert.equal(decision.params.threadId ?? decision.params.conversationId, waiting.threadId);
    assert.equal(ledgerFor(context, job).decisions, undefined, "No native reply before host decision");
    const activeState = JSON.parse(fs.readFileSync(path.join(context.stateRoot, "state.json")));
    assert.equal(activeState.tasks[job.taskId].activeJobId, job.jobId);
    assert.equal(Object.values(activeState.writes).length, 1, "The waiting write task retains its reservation");
    assert.equal(fs.readFileSync(path.join(context.worktreeRoot, "allowed.txt"), "utf8"), "original");
    const status = await executeOperation({ operation: "status", ...ref(job) }, context);
    assert.deepEqual(status.pendingDecisions, waiting.pendingDecisions);
    const request = respond(waiting, decision, "host-decision", "approve", method === "item/tool/requestUserInput"
      ? { answers: { scope: { answers: ["Only selected file"] } } }
      : method === "mcpServer/elicitation/request" ? { content: { scope: "selected" } } : {});
    const accepted = await executeOperation(request, context);
    assert.equal(accepted.controlAccepted, true, JSON.stringify(accepted));
    assert.equal((await executeOperation(request, context)).controlAccepted, true, "Same requestId is idempotent");
    const done = await executeOperation({ operation: "wait", ...ref(job), timeoutMs: 5000 }, context);
    assert.equal(done.status, "completed", JSON.stringify(done));
    assert.deepEqual(done.pendingDecisions, []);
    const responses = ledgerFor(context, job).decisions;
    assert.equal(responses.length, 1, "Only one response reaches the native RPC");
    const expected = method === "item/tool/requestUserInput" ? { answers: { scope: { answers: ["Only selected file"] } } }
      : method === "mcpServer/elicitation/request" ? { action: "accept", content: { scope: "selected" }, _meta: null }
      : method === "item/permissions/requestApproval" ? { permissions: { fileSystem: { read: [decision.params.cwd], write: null } }, scope: "turn" }
      : ["applyPatchApproval", "execCommandApproval"].includes(method) ? { decision: "approved" } : { decision: "accept" };
    assert.deepEqual(responses[0].result, expected);
    assert.equal(Object.hasOwn(responses[0], "error"), false);
    assert.equal(fs.readFileSync(path.join(context.worktreeRoot, "allowed.txt"), "utf8"), "codex edit\n");
    assert.equal(fs.existsSync(path.join(context.worktreeRoot, "outside.txt")), false);
    const result = await executeOperation({ operation: "result", ...ref(job) }, context);
    assert.deepEqual(result.result.differences.applied, ["allowed.txt"]);
    assert.equal((await executeOperation(respond(waiting, decision, "stale-after-result"), context)).controlAccepted, false);
  });
}

test("sequential native decisions keep one turn, reject foreign and wrong-turn responses, and continue after decline", async t => {
  const { context } = setup(t, ["item/commandExecution/requestApproval", "item/commandExecution/requestApproval"]);
  const first = await runAligned({ operation: "start", requestId: "sequence", userText: "Inspect task", background: true }, context);
  const a = await pending(context, first);
  const decision = a.pendingDecisions[0];
  const foreign = await executeOperation(respond(a, decision, "foreign"), { ...context, conversationId: "other-conversation" });
  assert.equal(foreign.ok, false, JSON.stringify(foreign));
  const wrong = await executeOperation(respond(a, decision, "wrong-turn", "approve", { expectedTurnId: "other-turn" }), context);
  assert.equal(wrong.ok, false, JSON.stringify(wrong));
  const upgrade = await executeOperation(respond(a, decision, "scope-upgrade", "approve", { access: { mode: "workspace-write" } }), context);
  assert.equal(upgrade.ok, false, JSON.stringify(upgrade));
  assert.equal(ledgerFor(context, first).decisions, undefined);
  const denied = await executeOperation(respond(a, decision, "decline-one", "decline"), context);
  assert.equal(denied.controlAccepted, true, JSON.stringify(denied));
  const b = await pending(context, first);
  assert.equal(b.turnId, a.turnId);
  assert.notEqual(b.pendingDecisions[0].decisionId, decision.decisionId);
  assert.equal(b.pendingDecisions[0].method, "item/commandExecution/requestApproval");
  assert.notEqual((await executeOperation(respond(a, decision, "stale-decision"), context)).controlAccepted, true);
  assert.equal((await executeOperation(respond(b, b.pendingDecisions[0], "approve-two"), context)).controlAccepted, true);
  const done = await executeOperation({ operation: "wait", ...ref(first), timeoutMs: 5000 }, context);
  assert.equal(done.status, "completed", JSON.stringify(done));
  const ledger = ledgerFor(context, first);
  assert.equal(ledger.decisions.length, 2);
  assert.equal(ledger.starts, 1, "Decline does not launch a replacement turn");
});

test("competing native replies accept exactly one and cannot answer the following decision", async t => {
  const { context } = setup(t, ["item/commandExecution/requestApproval", "item/commandExecution/requestApproval"]);
  const first = await runAligned({ operation: "start", requestId: "race", userText: "Inspect task", background: true }, context);
  const a = await pending(context, first);
  const replies = await Promise.all(["approve", "decline"].map((choice, i) => executeOperation(respond(a, a.pendingDecisions[0], "race-" + i, choice), context)));
  assert.equal(replies.filter(item => item.controlAccepted === true).length, 1, JSON.stringify(replies));
  const b = await pending(context, first);
  assert.notEqual(b.pendingDecisions[0].decisionId, a.pendingDecisions[0].decisionId);
  assert.equal(ledgerFor(context, first).decisions.length, 1);
  assert.equal((await executeOperation(respond(b, b.pendingDecisions[0], "finish-race"), context)).controlAccepted, true);
  assert.equal((await executeOperation({ operation: "wait", ...ref(first), timeoutMs: 5000 }, context)).status, "completed");
});

for (const operation of ["respond", "cancel"]) {
  test(`${operation} can cancel a pending turn and reject a stale approval`, async t => {
    const { context } = setup(t, "item/commandExecution/requestApproval");
    const first = await runAligned({ operation: "start", requestId: "cancel-" + operation, userText: "WRITE allowed.txt",
      access: { mode: "workspace-write", paths: ["allowed.txt"] }, isolatedWorkspace: true, background: true }, context);
    const a = await pending(context, first);
    const request = operation === "respond" ? respond(a, a.pendingDecisions[0], "cancel-decision", "cancel")
      : { operation: "cancel", requestId: "cancel-turn", ...ref(a), expectedTurnId: a.turnId };
    const accepted = await executeOperation(request, context);
    assert.equal(accepted.controlAccepted, true, JSON.stringify(accepted));
    const done = await executeOperation({ operation: "wait", ...ref(a), timeoutMs: 5000 }, context);
    assert.equal(done.status, "cancelled", JSON.stringify(done));
    assert.deepEqual(done.pendingDecisions, []);
    assert.equal((await executeOperation(respond(a, a.pendingDecisions[0], "stale-cancel"), context)).controlAccepted, false);
    assert.equal(fs.readFileSync(path.join(context.worktreeRoot, "allowed.txt"), "utf8"), "original");
    const state = JSON.parse(fs.readFileSync(path.join(context.stateRoot, "state.json")));
    assert.deepEqual(state.writes, {});
    assert.equal(state.tasks[a.taskId].activeJobId, null);
  });
}

for (const [scenario, interruptStatuses, expectedStatus] of [
  ["conflicting terminal events", ["interrupted", "completed"], "cancelled"],
  ["natural completion during cancellation", ["completed"], "failed"],
]) {
  test("a cancelled write preserves the worktree on " + scenario, async t => {
    const { context } = setup(t, "item/commandExecution/requestApproval", { interruptStatuses });
    const job = await runAligned({ operation: "start", requestId: "start-write", userText: "WRITE allowed.txt",
      access: {mode: "workspace-write", paths: ["allowed.txt"]}, isolatedWorkspace: true, background: true }, context);
    const active = await pending(context, job);
    const cancelled = await executeOperation({ operation: "cancel", requestId: "cancel-write",
      ...ref(active), expectedTurnId: active.turnId }, context);
    assert.equal(cancelled.controlAccepted, true);
    assert.deepEqual(cancelled.pendingDecisions, []);
    const done = await executeOperation({ operation: "wait", ...ref(active), timeoutMs: 5000 }, context);
    assert.equal(done.status, expectedStatus);
    assert.deepEqual(done.pendingDecisions, []);
    const { result } = await executeOperation({operation: "result", ...ref(active)}, context);
    assert.deepEqual(result.differences.applied, []);
    assert.equal(fs.readFileSync(path.join(context.worktreeRoot, "allowed.txt"), "utf8"), "original");
    if (expectedStatus === "cancelled") {
      assert.equal(done.cancellation, "confirmed_interrupted");
      assert.ok(!result.evidence.some(item => item.text === "completed"));
      const events = fs.readFileSync(result.rawEventsRef, "utf8").trim().split("\n").map(line => JSON.parse(line));
      const terminalEvents = events.filter(event => event.method === "turn/completed" && event.params.turn.id === active.turnId);
      assert.deepEqual(terminalEvents.slice(0, 2).map(event => event.params.turn.status), interruptStatuses);
    } else {
      assert.equal(done.code, "writeback_cancelled");
      assert.notEqual(done.cancellation, "confirmed_interrupted");
    }
  });
}

for (const method of ["item/tool/call", "item/commandExecution/requestApproval"]) {
  test(`clients without a decision handler retain the unsupported fallback for ${method}`, async t => {
    const { root, context } = setup(t, method);
    const client = await CodexAppServerClient.connect(context.worktreeRoot, { disableBroker: true,
      env: { ...process.env, TMPDIR: root } });
    t.after(() => client.close());
    await client.request("thread/start", { cwd: context.worktreeRoot });
    const completed = new Promise(resolve => client.setNotificationHandler(message => {
      if (message.method === "turn/completed") resolve(message.params.turn);
    }));
    await client.request("turn/start", { threadId: "thread-1", input: [{ type: "text", text: "Inspect the task" }] });
    assert.equal((await completed).status, "completed");
    assert.equal(client.exitError, null);
    const response = JSON.parse(fs.readFileSync(path.join(root, "decision.json")));
    assert.equal(response.error.code, -32601);
  });
}

test("a decision before the turn/start RPC receipt remains answerable on the original connection", async t => {
  const { context } = setup(t, "item/commandExecution/requestApproval");
  const first = await runAligned({ operation: "start", requestId: "no-receipt", userText: "DROP_RECEIPT", background: true }, context);
  const waiting = await pending(context, first);
  const accepted = await executeOperation(respond(waiting, waiting.pendingDecisions[0], "approve-no-receipt"), context);
  assert.equal(accepted.controlAccepted, true, JSON.stringify(accepted));
  const done = await executeOperation({ operation: "wait", ...ref(first), timeoutMs: 5000 }, context);
  assert.equal(done.status, "completed", JSON.stringify(done));
  assert.equal(ledgerFor(context, first).decisions.length, 1);
});


test("the native host watch returns an actionable pending decision before its timeout", async t => {
  const { root, context } = setup(t, "item/commandExecution/requestApproval");
  const first = await runAligned({ operation: "start", requestId: "watch-pending", userText: "Inspect task", background: true }, context);
  const a = await pending(context, first);
  const plugin = fileURLToPath(new URL("../plugins/codex/", import.meta.url));
  const command = 'node -e "process.exit(78)" # codex-plugin-any ' + JSON.stringify({ schemaVersion: 1,
    operation: "watch", directory: context.worktreeRoot, ...ref(first), watchTimeoutMs: 5000 });
  const hook = processHook("claude", { hook_event_name: "PreToolUse", session_id: context.conversationId, cwd: context.worktreeRoot,
    tool_name: "Bash", tool_input: { command } }, { stateRoot: context.stateRoot, installationRoot: plugin });
  const token = hook.hookSpecificOutput.updatedInput.command.match(/--ticket ([a-f0-9-]+)/)[1];
  const output = spawnSync(process.execPath, [path.join(plugin, "runtime", "cli.mjs"), "--ticket", token], {
    cwd: context.worktreeRoot, env: { ...process.env, XDG_STATE_HOME: root }, encoding: "utf8", timeout: 8000
  });
  assert.equal(output.status, 0, output.stderr || output.stdout);
  const watch = JSON.parse(output.stdout);
  assert.deepEqual(watch.pendingDecisions, a.pendingDecisions);
  assert.notEqual(watch.waitTimedOut, true, JSON.stringify(watch));
  assert.equal((await executeOperation(respond(a, a.pendingDecisions[0], "watch-respond"), context)).controlAccepted, true);
  assert.equal((await executeOperation({ operation: "wait", ...ref(first), timeoutMs: 5000 }, context)).status, "completed");
});

test("manual conversation decisions wait for the host to collect a user answer", async t => {
  const {context} = setup(t, "item/commandExecution/requestApproval");
  assert.equal((await executeOperation({operation:"configure", requestId:"use-manual", preferences:{approvalMode:"user"}},context)).ok,true);
  const job = await runAligned({operation:"start",requestId:"manual",userText:"Read allowed.txt",background:true},context);
  const waiting = await pending(context,job);
  const entry = waiting.pendingDecisions[0];
  assert.equal(entry.approvalMode,"user");
  assert.equal((await executeOperation(respond(waiting,entry,"host-tried"),context)).code,"user_decision_required");
  assert.equal((await executeOperation({operation:"status",...ref(job)},context)).pendingDecisions[0].decisionId,entry.decisionId);
  const confirm = respond(waiting,entry,"actual-user-answer","approve",{source:"user"});
  assert.equal((await executeOperation(confirm,context)).controlAccepted,true);
  const done = await executeOperation({operation:"wait",...ref(job),timeoutMs:15000},context);
  assert.equal(done.status,"completed");
  const result = await executeOperation({operation:"result",...ref(job)},context);
  assert.equal(result.result.decisions[0].source,"user");
});

test("a withdrawn native request can no longer be approved by the host", async t => {
  const {context,root} = setup(t,"item/commandExecution/requestApproval");
  const binary = path.join(root,"bin","codex");
  fs.writeFileSync(binary,fs.readFileSync(binary,"utf8").replace('const id = "native-decision-" + decisionIndex++;', `const id = "native-decision-" + decisionIndex++;
  const withdrawn = setInterval(() => {
    if (!fs.existsSync(path.join(process.env.TMPDIR,"withdraw-now"))) return;
    clearInterval(withdrawn);
    send({method:"serverRequest/resolved",params:{threadId:thread,requestId:id}});
  }, 20);`));
  const job = await runAligned({operation:"start",requestId:"withdraw",userText:"Inspect",background:true},context);
  const waiting = await pending(context,job);
  const entry = waiting.pendingDecisions[0];
  fs.writeFileSync(path.join(context.stateRoot,"tasks",job.taskId,"tmp","withdraw-now"),"yes");
  let stillPending = true;
  for (let i=0; i<50 && stillPending; i++) {
    const status=await executeOperation({operation:"status",...ref(job)},context);
    stillPending=Boolean(status.pendingDecisions.length);
  }
  assert.equal(stillPending,false);
  assert.equal((await executeOperation(respond(waiting,entry,"too-late"),context)).code,"decision_changed");
  await executeOperation({operation:"cancel",...ref(job),requestId:"cancel-withdrawn"},context);
});

test("an opaque native command stays pending for clarification or decline", async () => {
  const {createDecisionInbox}=await import("../plugins/codex/runtime/jobs/decision-inbox.mjs");
  let visible;
  const inbox=createDecisionInbox({publish:async entries=>{visible=entries;},executionDirectory:"/review",access:{mode:"read-only",paths:["."]}});
  const reply=inbox.open({id:0,method:"item/commandExecution/requestApproval",params:{reason:"Please approve"}},
    "thread","turn");
  const response={decisionId:visible[0].decisionId,expectedTurnId:"turn",requestId:"respond"};
  await assert.rejects(inbox.respond({...response,decision:"approve"}),e=>e.code==="unsupported_scope");
  await inbox.respond({...response,decision:"decline"});
  assert.deepEqual(await reply,{decision:"decline"});
});

test("a rejected interrupt leaves the outstanding decision answerable", async t => {
  const {context,root}=setup(t,"item/commandExecution/requestApproval");
  const binary=path.join(root,"bin","codex");
  const old=fs.readFileSync(binary,"utf8");
  fs.writeFileSync(binary,old.replace('case "turn/interrupt": reply({}); done("interrupted"); break;',
    'case "turn/interrupt": send({id:m.id,error:{code:-32602,message:"temporarily rejected"}}); break;'));
  const job=await runAligned({operation:"start",requestId:"begin",userText:"Inspect",background:true},context);
  const waiting=await pending(context,job);
  assert.equal((await executeOperation({operation:"cancel",requestId:"interrupted",...ref(job)},context)).ok,false);
  const answer=await executeOperation(respond(waiting,waiting.pendingDecisions[0],"still-readable"),context);
  assert.equal(answer.controlAccepted,true,JSON.stringify(answer));
  assert.equal((await executeOperation({operation:"wait",...ref(job),timeoutMs:15000},context)).status,"completed");
});
