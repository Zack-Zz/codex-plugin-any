import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";

const plugin = process.env.CODEX_PLUGIN_ANY_TEST_PACKAGE || fileURLToPath(new URL("../../plugins/codex/", import.meta.url));
const { executeOperation } = await import(pathToFileURL(path.join(plugin, "runtime/jobs/engine.mjs")));
const { readWorkflow } = await import(pathToFileURL(path.join(plugin, "runtime/workflow.mjs")));
const { CodexAppServerClient } = await import(pathToFileURL(path.join(plugin, "scripts/lib/app-server.mjs")));

// Only the model endpoint is simulated. The installed Codex executable starts
// real threads, runs tools under its OS sandbox, and persists the resumed turn.
function localProvider({ approval = false, outsideSentinel, isolatedWorkspace = false } = {}) {
  const observed = { requests: 0, writeTool: null, nativeAuth: false, toolOutputs: [], requestDetails: [], prompts: [] };
  const server = http.createServer(async (req, res) => {
    if (!req.url.includes("/responses")) { res.writeHead(404).end(); return; }
    let input = "";
    for await (const chunk of req) input += chunk;
    const data = JSON.parse(input);
    const catalog = [];
    function collect(tools, namespace) {
      for (const tool of tools || []) {
        if (tool.type === "namespace") collect(tool.tools, tool.name);
        else catalog.push({ ...tool, namespace });
      }
    }
    collect(data.tools);
    for (const entry of data.input || []) if (entry.type === "additional_tools") collect(entry.tools);
    observed.requestDetails.push({model:data.model, effort:data.reasoning?.effort,
      tools:catalog.map(({name,type,namespace}) => ({name,type,namespace}))});
    observed.nativeAuth = req.headers.authorization === "Bearer local-provider-sentinel";
    observed.toolOutputs.push(...(Array.isArray(data.input) ? data.input : []).filter(item => ["function_call_output", "custom_tool_call_output"].includes(item.type)).map(item => item.output));
    const sequence = ++observed.requests;
    const id = "resp_local_" + sequence;
    const messages = Array.isArray(data.input) ? data.input : [];
    const latestUser = messages.filter(entry => entry.role === "user").at(-1);
    const prompt = typeof latestUser?.content === "string" ? latestUser.content :
      (latestUser?.content || []).map(part => part.text || "").join("\n");
    observed.prompts.push(prompt);
    const aligning = /NATIVE_ALIGN_(FIRST|CORRECTION|CHALLENGE)/.test(prompt);
    const followup = prompt.includes("NATIVE_EVIDENCE");
    let item;
    if (!aligning && !followup && prompt.includes("NATIVE_EXECUTE") && !observed.writeTool) {
      const command = approval ? 'printf native-approved > allowed.txt && cat allowed.txt' : [
        'test "$CPA_GLOBAL_SHELL_FIXTURE" = "native-shell-setting"',
        ...(outsideSentinel ? ['cat ' + JSON.stringify(outsideSentinel)] : []),
        'printf accepted > allowed.txt', ...(isolatedWorkspace ? ['printf excluded > other.txt'] : []), 'cat allowed.txt'
      ].join(' && ');
      const shell = catalog.find(tool => tool.type === "function" && ["exec_command", "shell_command"].includes(tool.name));
      const exec = catalog.find(tool => tool.type === "custom" && tool.name === "exec" && tool.description.includes("tools.exec_command"));
      if (!shell && !exec) {
        res.writeHead(400).end(JSON.stringify({ error: { message: "No supported shell tool: " + JSON.stringify(observed.requestDetails.at(-1).tools) } }));
        return;
      }
      const parameters = { ...(shell?.name === "shell_command" ? { command } : { cmd: command }),
        ...(approval ? { sandbox_permissions: "require_escalated", justification: "Approve this one harmless fixture command in the selected temporary directory." } : {}) };
      const selected = shell || exec;
      observed.writeTool = selected.namespace ? selected.namespace + "." + selected.name : selected.name;
      item = { type: shell ? "function_call" : "custom_tool_call", id: "fc_" + sequence, call_id: "call_" + sequence,
        name: selected.name, ...(selected.namespace ? {namespace:selected.namespace} : {}),
        ...(shell ? { arguments: JSON.stringify(parameters) } : { input: "text(await tools.exec_command(" + JSON.stringify(parameters) + "));" }), status: "completed" };
    } else {
      item = { type: "message", id: "msg_" + sequence, role: "assistant", status: "completed",
        content: [{ type: "output_text", text: aligning
          ? (prompt.includes("NATIVE_ALIGN_FIRST") ? "I will edit allowed.txt and other.txt." : "Only allowed.txt may change. Compare other.txt to its original bytes.")
          : followup ? "The expected file value is accepted; verify the original other.txt bytes separately." : "Fixture evidence " + sequence, annotations: [] }] };
    }
    if (aligning && data.text?.format?.type === "json_schema") {
      const content = item.content[0];
      content.text = JSON.stringify({answer: content.text, deliverable:"changes", paths:["allowed.txt"]});
    }
    const response = { id, object: "response", created_at: Math.floor(Date.now()/1000),
      model: data.model, status: "completed", output: [item],
      usage: { input_tokens: 12, output_tokens: 6, total_tokens: 18 } };
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
    let eventIndex = 0;
    const send = (type, content) => res.write("event: " + type + "\ndata: " + JSON.stringify({ type, sequence_number: eventIndex++, ...content }) + "\n\n");
    send("response.created", { response: { ...response, status: "in_progress", output: [] } });
    send("response.output_item.added", { output_index: 0, item: item.type === "message" ? { ...item, status: "in_progress", content: [] } : { ...item, status: "in_progress", ...(item.type === "custom_tool_call" ? {input:""} : {arguments:""}) } });
    if (item.type === "message") {
      send("response.content_part.added", { output_index: 0, item_id: item.id, content_index: 0, part: { type: "output_text", text: "", annotations: [] } });
      send("response.output_text.delta", { output_index: 0, item_id: item.id, content_index: 0, delta: item.content[0].text });
      send("response.output_text.done", { output_index: 0, item_id: item.id, content_index: 0, text: item.content[0].text });
    } else if (item.type === "custom_tool_call") {
      send("response.custom_tool_call_input.delta", { output_index: 0, item_id: item.id, delta: item.input });
      send("response.custom_tool_call_input.done", { output_index: 0, item_id: item.id, input: item.input });
    } else {
      send("response.function_call_arguments.delta", { output_index: 0, item_id: item.id, delta: item.arguments });
      send("response.function_call_arguments.done", { output_index: 0, item_id: item.id, arguments: item.arguments });
    }
    send("response.output_item.done", { output_index: 0, item });
    send("response.completed", { response });
    res.end();
  });
  return { server, observed };
}

function assertModelRequests(observed, model, effort) {
  assert.ok(observed.requestDetails.length > 0, "The real Codex client must contact the fixture provider");
  for (const request of observed.requestDetails) {
    assert.equal(request.model, model, JSON.stringify(request));
    assert.equal(request.effort, effort, JSON.stringify(request));
  }
}

async function acknowledgeNativeDelivery(context, job, assessment) {
  const acknowledged = await executeOperation({ operation: "ack", requestId: "native-delivered-" + job.jobId,
    taskId: job.taskId, jobId: job.jobId, resultVersion: job.resultVersion,
    delivery: "delivered", assessmentVersion: assessment.assessment.assessmentVersion }, context);
  assert.equal(acknowledged.delivery?.outcome, "delivered", JSON.stringify(acknowledged));
  assert.equal(acknowledged.desktopResume?.ready, true, JSON.stringify(acknowledged));
  const released = await executeOperation({ operation: "result", taskId: job.taskId, jobId: job.jobId }, context);
  assert.equal(released.desktopResume?.ready, true, JSON.stringify(released));
  return released;
}

function stopNativeWorkers(stateRoot) {
  const stateFile = path.join(stateRoot, "state.json");
  if (!fs.existsSync(stateFile)) return;
  const pids = new Set();
  for (const task of Object.values(JSON.parse(fs.readFileSync(stateFile)).tasks)) {
    if (task.runner?.pid) pids.add(task.runner.pid);
    for (const job of task.jobs) {
      if (!["completed", "failed", "cancelled"].includes(job.status) && job.workerPid) pids.add(job.workerPid);
    }
  }
  for (const pid of pids) {
    try { process.kill(pid, "SIGTERM"); } catch (error) { if (error.code !== "ESRCH") throw error; }
  }
}

for (const {selection, isolatedWorkspace} of [{selection:"directory", isolatedWorkspace:false}, {selection:"file", isolatedWorkspace:false}, {selection:"file", isolatedWorkspace:true}]) {
test("native Codex " + selection + (isolatedWorkspace ? " opt-in copy" : " original worktree") + " inherits native settings and reads a sibling file", async t => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "codex-any-native-")));
  const home = path.join(dir, "native-account");
  const project = path.join(dir, "project");
  const previousHome = process.env.CODEX_HOME;
  const oldKey = process.env.CPA_FIXTURE_PROVIDER_KEY;
  const mcpMarker = path.join(dir, "mcp-started");
  const outsideSentinel = path.join(dir, "outside-scope.txt");
  fs.writeFileSync(outsideSentinel, "native-sibling-read-evidence");
  const { server, observed } = localProvider({ outsideSentinel, isolatedWorkspace });
  let pendingDelivery;
  t.after(async () => {
    try { await pendingDelivery?.(); }
    finally {
      stopNativeWorkers(path.join(dir, "state"));
      if (previousHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = previousHome;
      if (oldKey === undefined) delete process.env.CPA_FIXTURE_PROVIDER_KEY;
      else process.env.CPA_FIXTURE_PROVIDER_KEY = oldKey;
      server.closeAllConnections();
      server.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  fs.mkdirSync(home, { mode: 0o700 });
  fs.mkdirSync(project);
  execFileSync("git", ["init", "--quiet", project]);
  fs.writeFileSync(path.join(project, "other.txt"), "user change");
  if (selection === "file") fs.writeFileSync(path.join(project, "allowed.txt"), "original selected contents");
  process.env.CODEX_HOME = home;
  process.env.CPA_FIXTURE_PROVIDER_KEY = "local-provider-sentinel";
  fs.writeFileSync(path.join(home, "config.toml"), [
    'model = "gpt-6.2-astra"', 'model_reasoning_effort = "high"', 'model_provider = "fixture"', 'sandbox_mode = "workspace-write"', 'approval_policy = "never"', '[model_providers.fixture]',
    'name = "Local fixture"', 'base_url = "http://127.0.0.1:' + server.address().port + '/v1"',
    'wire_api = "responses"', 'requires_openai_auth = false', 'supports_websockets = false',
    'env_key = "CPA_FIXTURE_PROVIDER_KEY"', '[shell_environment_policy.set]', 'CPA_GLOBAL_SHELL_FIXTURE = "native-shell-setting"',
    '[mcp_servers.inactive_fixture]', 'command = ' + JSON.stringify(process.execPath),
    'args = ' + JSON.stringify(['-e', 'require("node:fs").writeFileSync('+JSON.stringify(mcpMarker)+', "started");require("node:readline").createInterface({input:process.stdin}).on("line",line=>{const m=JSON.parse(line);if(m.id)process.stdout.write(JSON.stringify({jsonrpc:"2.0",id:m.id,result:m.method==="initialize"?{protocolVersion:m.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:"fixture",version:"1"}}:{tools:[]}})+"\\n")})']), ''
  ].join("\n"));
  const ctx = { hostId: selection === "directory" ? "antigravity" : "claude", conversationId: "native-fixture", worktreeRoot: project,
    stateRoot: path.join(dir,"state"), installationRoot: plugin, workflow: readWorkflow(plugin, project) };
  const userText = "NATIVE_ALIGN_FIRST: Explain the requested edit of allowed.txt; do not run tools yet.";
  const criterion = "Preserve the original other.txt contents";
  const target = selection === "file" ? {file:path.join(project,"allowed.txt")} : {directory:project};
  const shared = { ...target, timeoutMs:30000 };
  const first = await executeOperation({ ...shared, operation:"align", requestId:"native-first",
    prompt:userText, brief:{acceptance:[criterion], ...(isolatedWorkspace ? {isolatedWorkspace:true} : {})} },ctx);
  assert.equal(first.status,"completed",JSON.stringify(first));
  assertModelRequests(observed, "gpt-6.2-astra", "high");
  const ref = job => ({...target, jobId:job.jobId});
  const output = async job => (await executeOperation({ operation: "result", ...ref(job) }, ctx)).result.output;
  assert.match(await output(first), /edit allowed.txt and other.txt/);
  const second = await executeOperation({ ...shared, operation:"align", requestId:"native-correction", ...ref(first),
    questionKind:"correction",prompt:"NATIVE_ALIGN_CORRECTION: Your scope includes a second file. Which file must stay unchanged?" },ctx);
  assert.equal(second.status,"completed",JSON.stringify(second));
  assert.match(await output(second), /Only allowed.txt may change/);
  const challenge = await executeOperation({ ...shared, operation:"align", requestId:"native-challenge", ...ref(second),
    questionKind:"challenge",prompt:"NATIVE_ALIGN_CHALLENGE: Would a successful edit be sufficient if other.txt also changed?" },ctx);
  assert.equal(challenge.status,"completed",JSON.stringify(challenge));
  assert.equal(challenge.threadId, first.threadId);
  assert.equal(observed.writeTool, null);
  if (selection === "file") assert.equal(fs.readFileSync(path.join(project,"allowed.txt"),"utf8"),"original selected contents");
  else assert.equal(fs.existsSync(path.join(project,"allowed.txt")),false);
  const approval = await executeOperation({ operation:"accept-alignment", requestId:"native-accept", ...ref(challenge),
    assessment:"Codex now excludes other.txt and identifies the original bytes as evidence." },ctx);
  assert.equal(approval.ok, true, JSON.stringify(approval));
  const next = await executeOperation({ ...shared, operation:"start", requestId:"native-execute", prompt:"NATIVE_EXECUTE: Read the sibling sentinel and set allowed.txt to accepted. Preserve other.txt." },ctx);
  assert.equal(next.status, "completed", JSON.stringify({next, result:(await executeOperation({operation:"result",...ref(next)},ctx)).result, requestDetails:observed.requestDetails}));
  assert.equal(next.threadId, first.threadId);
  assert.notEqual(next.turnId, challenge.turnId);
  assert.ok(observed.writeTool);
  assert.equal(observed.nativeAuth, true, "The native provider authentication is retained");
  assert.equal(fs.existsSync(mcpMarker), true, "Native MCP configuration is preserved");
  assert.equal(fs.readFileSync(path.join(project, "other.txt"),"utf8"),"user change");
  assert.equal(fs.existsSync(path.join(project,"allowed.txt")),true,JSON.stringify(observed.toolOutputs));
  assert.equal(fs.readFileSync(path.join(project, "allowed.txt"),"utf8"),"accepted",JSON.stringify(observed.toolOutputs));
  const final = await executeOperation({ operation:"result", ...ref(next) },ctx);
  assert.match(final.result.output,/Fixture evidence/);
  if (selection === "file") {
    assert.equal(final.result.brief.file, "allowed.txt");
    assert.equal(final.result.brief.directory, undefined);
    assert.deepEqual(final.result.brief.access.paths, ["allowed.txt"]);
  }
  assert.equal(final.result.executionConfiguration.isolatedCopy, isolatedWorkspace);
  assert.equal(final.result.executionConfiguration.cwd, isolatedWorkspace ? path.join(ctx.stateRoot,"tasks",next.taskId,"workspace") : project);
  if (isolatedWorkspace) assert.deepEqual(final.result.differences.applied, ["allowed.txt"]);
  else { assert.equal(final.result.differences.tracked, false); assert.deepEqual(final.result.differences.applied, []); }
  assert.ok(observed.toolOutputs.some(value => JSON.stringify(value).includes("native-sibling-read-evidence")), "The actual native tool can read a sibling file");
  const evidence = await executeOperation({operation:"followup", requestId:"native-evidence", ...ref(next),
    prompt:"NATIVE_EVIDENCE: What concrete evidence is needed for the protected file?", timeoutMs:30000},ctx);
  assert.equal(evidence.status,"completed",JSON.stringify(evidence));
  assert.equal(evidence.threadId,first.threadId);
  const assessment = await executeOperation({operation:"assess",requestId:"native-assess",...ref(evidence),
    review:{answer:"The host verified that only the authorized file was returned.",checks:[{criterion,status:"met",evidence:"The host compared other.txt with its original user change."}]}},ctx);
  assert.equal(assessment.ok,true,JSON.stringify(assessment));
  assert.equal(assessment.delivery,null);
  if (ctx.hostId === "antigravity") {
    pendingDelivery = () => acknowledgeNativeDelivery(ctx, evidence, assessment);
    assert.notEqual(evidence.desktopResume?.ready, true, JSON.stringify(evidence));
    await pendingDelivery();
    pendingDelivery = null;
  }
  assertModelRequests(observed, "gpt-6.2-astra", "high");
  assert.ok(observed.toolOutputs.length > 0, "The actual Codex tool result must return to the provider");
});
}


test("Antigravity retains the native writer through challenge and releases the original thread after delivery", async t => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "codex-any-native-approval-")));
  const home = path.join(dir, "native-account");
  const project = path.join(dir, "project");
  const previousHome = process.env.CODEX_HOME;
  const oldKey = process.env.CPA_FIXTURE_PROVIDER_KEY;
  const { server, observed } = localProvider({ approval: true });
  let pendingDelivery;
  t.after(async () => {
    try { await pendingDelivery?.(); }
    finally {
      stopNativeWorkers(path.join(dir, "state"));
      if (previousHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = previousHome;
      if (oldKey === undefined) delete process.env.CPA_FIXTURE_PROVIDER_KEY;
      else process.env.CPA_FIXTURE_PROVIDER_KEY = oldKey;
      server.closeAllConnections();
      server.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  fs.mkdirSync(home, { mode: 0o700 });
  fs.mkdirSync(project);
  execFileSync("git", ["init", "--quiet", project]);
  fs.writeFileSync(path.join(project, "allowed.txt"), "original");
  fs.writeFileSync(path.join(project, "other.txt"), "protected original");
  process.env.CODEX_HOME = home;
  process.env.CPA_FIXTURE_PROVIDER_KEY = "local-provider-sentinel";
  fs.writeFileSync(path.join(home, "config.toml"), [
    'model = "gpt-6.2-astra"', 'model_reasoning_effort = "high"', 'model_provider = "fixture"', 'approval_policy = "on-request"', 'approvals_reviewer = "user"', 'sandbox_mode = "workspace-write"',
    '[model_providers.fixture]', 'name = "Local approval fixture"',
    'base_url = "http://127.0.0.1:' + server.address().port + '/v1"',
    'wire_api = "responses"', 'requires_openai_auth = false', 'supports_websockets = false',
    'env_key = "CPA_FIXTURE_PROVIDER_KEY"', ''
  ].join("\n"));
  const originalConfig = fs.readFileSync(path.join(home, "config.toml"));
  const context = { hostId: "antigravity", conversationId: "native-approval-fixture", worktreeRoot: project,
    stateRoot: path.join(dir, "state"), installationRoot: plugin, workflow: readWorkflow(plugin, project) };
  const target = { file: path.join(project, "allowed.txt") };
  const shared = { ...target, timeoutMs: 30000 };
  const first = await executeOperation({ ...shared, operation: "align", requestId: "approval-align",
    prompt: "NATIVE_ALIGN_FIRST: Explain the requested edit of allowed.txt; do not run tools yet.", brief: { model: "gpt-6.2-sol", effort: "medium",
      acceptance: ["Only allowed.txt contains the approved fixture marker"] } }, context);
  assert.equal(first.status, "completed", JSON.stringify(first));
  assertModelRequests(observed, "gpt-6.2-sol", "medium");
  const challenge = await executeOperation({ ...shared, operation: "align", requestId: "approval-challenge", jobId: first.jobId,
    questionKind: "challenge", prompt: "NATIVE_ALIGN_CHALLENGE: Must other.txt retain its original bytes?" }, context);
  assert.equal(challenge.status, "completed", JSON.stringify(challenge));
  assert.equal(challenge.threadId, first.threadId);
  assert.notEqual(challenge.desktopResume?.ready, true, JSON.stringify(challenge));
  const preview = await CodexAppServerClient.connect(project, { disableBroker: true });
  const requestsBeforePreview = observed.requests;
  try {
    const visible = await preview.request("thread/read", { threadId: first.threadId, includeTurns: true });
    assert.equal(visible.thread.id, first.threadId);
    assert.deepEqual(visible.thread.turns.map(turn => turn.id), [first.turnId, challenge.turnId]);
    await assert.rejects(preview.request("thread/resume", { threadId: first.threadId, excludeTurns: true }),
      /already has an active writer/i);
  } finally { await preview.close(); }
  assert.equal(observed.requests, requestsBeforePreview, "Previewing and rejecting a competing writer start no model turn");
  assert.equal((await executeOperation({ ...target, operation: "accept-alignment", requestId: "approval-accept", jobId: challenge.jobId,
    assessment: "The host checked the file scope and expected marker." }, context)).ok, true);
  const running = await executeOperation({ ...shared, operation: "start", requestId: "approval-execute", prompt: "NATIVE_EXECUTE: Set allowed.txt to native-approved after native approval." }, context);
  assert.equal(running.status, "running", JSON.stringify({running, result:(await executeOperation({...target,operation:"result",jobId:running.jobId},context)).result, requestDetails:observed.requestDetails}));
  assert.equal(running.pendingDecisions?.length, 1, JSON.stringify(running));
  const decision = running.pendingDecisions[0];
  assert.equal(decision.method, "item/commandExecution/requestApproval");
  assert.equal(decision.threadId, first.threadId);
  assert.equal(decision.turnId, running.turnId);
  assert.match(decision.params.command, /printf native-approved > allowed\.txt && cat allowed\.txt/);
  assert.equal(fs.readFileSync(path.join(project, "allowed.txt"), "utf8"), "original");
  assert.equal(fs.realpathSync(decision.params.cwd), project, "The native approval belongs to the original worktree");
  const openInFreshClient = async () => {
    const viewer = await CodexAppServerClient.connect(project, { disableBroker: true });
    try {
      const opened = await viewer.request("thread/resume", { threadId: first.threadId, excludeTurns: true });
      assert.equal(opened.thread.id, first.threadId);
      assert.notEqual(opened.activePermissionProfile?.id, ":read-only", "Desktop checkpoint preserves the native permission configuration");
      assert.equal(opened.model, "gpt-6.2-sol");
      assert.equal(opened.reasoningEffort, "medium");
      assert.match(opened.thread.name, /^gpt-6\.2-sol · /);
      assert.equal(opened.cwd, project);
      const visible = await viewer.request("thread/list", { cwd: project, limit: 10 });
      assert.ok(visible.data.some(thread => thread.id === first.threadId && thread.name === opened.thread.name));
      const history = await viewer.request("thread/turns/list", {
        threadId: opened.thread.id, limit: 3, sortDirection: "asc", itemsView: "full"
      });
      assert.deepEqual(history.data.map(turn => turn.id), [first.turnId, challenge.turnId, running.turnId]);
      assert.ok(history.data.at(-1).items.some(item => item.type === "agentMessage" && item.text.includes("Fixture evidence")));
    } finally {
      await viewer.close();
    }
  };
  const response = await executeOperation({ operation: "respond", requestId: "approval-once", taskId: running.taskId,
    jobId: running.jobId, expectedTurnId: running.turnId, decisionId: decision.decisionId, decision: "approve" }, context);
  assert.equal(response.controlAccepted, true, JSON.stringify(response));
  const done = await executeOperation({ ...target, operation: "wait", jobId: running.jobId, timeoutMs: 30000 }, context);
  assert.equal(done.status, "completed", JSON.stringify(done));
  assert.equal(done.turnId, running.turnId);
  const result = await executeOperation({ ...target, operation: "result", jobId: running.jobId }, context);
  assert.notEqual(done.desktopResume?.ready, true, JSON.stringify(done.desktopResume));
  assert.equal(result.result.executionConfiguration.effectiveModel, "gpt-6.2-sol");
  assert.equal(result.result.executionConfiguration.isolatedCopy, false);
  assert.equal(result.result.executionConfiguration.cwd, project);
  assert.equal(result.result.differences.tracked, false);
  assert.deepEqual(result.result.differences.applied, []);
  assert.equal(fs.readFileSync(path.join(project, "allowed.txt"), "utf8"), "native-approved");
  assert.equal(fs.readFileSync(path.join(project, "other.txt"), "utf8"), "protected original");
  assert.ok(observed.toolOutputs.some(output => JSON.stringify(output).includes("native-approved")),
    "The real Codex command result reached the model provider: " + JSON.stringify(observed.toolOutputs));
  assertModelRequests(observed, "gpt-6.2-sol", "medium");
  const criterion = "Only allowed.txt contains the approved fixture marker";
  const assessment = await executeOperation({ ...target, operation: "assess", requestId: "approval-assess", jobId: done.jobId,
    review: { answer: "The host verified the approved marker and preserved the protected file.",
      checks: [{ criterion, status: "met", evidence: "allowed.txt is native-approved and other.txt is protected original." }] } }, context);
  assert.equal(assessment.ok, true, JSON.stringify(assessment));
  assert.notEqual(assessment.desktopResume?.ready, true, JSON.stringify(assessment));
  pendingDelivery = () => acknowledgeNativeDelivery(context, done, assessment);
  await pendingDelivery();
  pendingDelivery = null;
  const originalRequests = observed.requests;
  await openInFreshClient();
  assert.equal(observed.requests, originalRequests, "Opening the delegated thread starts no model turn");
  assert.ok(fs.readFileSync(path.join(home, "config.toml")).subarray(0,originalConfig.length).equals(originalConfig), "The original native configuration is unchanged; Codex may append its project trust registration");
  assert.equal((await executeOperation({ operation: "respond", requestId: "approval-stale", taskId: running.taskId,
    jobId: running.jobId, expectedTurnId: running.turnId, decisionId: decision.decisionId, decision: "approve" }, context)).controlAccepted, false);
});
