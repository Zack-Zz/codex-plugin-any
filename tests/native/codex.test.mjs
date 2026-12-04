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
function localProvider({ approval = false, outsideSentinel } = {}) {
  const observed = { requests: 0, writeTool: null, nativeAuth: false, toolOutputs: [], requestDetails: [] };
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
    const aligning = prompt.includes("Read-only requirements alignment") || prompt.startsWith("Alignment round");
    const followup = prompt.includes("Read-only evidence collection") || prompt.startsWith("Evidence follow-up");
    let item;
    if (!aligning && !followup && prompt.includes("NATIVE_WRITE_FIXTURE") && !observed.writeTool) {
      const command = approval ? 'printf native-approved > allowed.txt && cat allowed.txt' : [
        'test -z "$CPA_FIXTURE_PROVIDER_KEY"', 'test -z "$CPA_GLOBAL_SHELL_FIXTURE"',
        ...(outsideSentinel ? ['test ! -r ' + JSON.stringify(outsideSentinel)] : []),
        'printf accepted > allowed.txt', 'printf excluded > other.txt'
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
          ? (sequence === 1 ? "I will edit allowed.txt and other.txt." : "Only allowed.txt may change. Compare other.txt to its original bytes.")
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

for (const selection of ["directory", "file"]) {
test("native Codex " + selection + " selection inherits local model settings, resumes a thread and applies only an authorized file", async t => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "codex-any-native-")));
  const home = path.join(dir, "native-account");
  const project = path.join(dir, "project");
  const previousHome = process.env.CODEX_HOME;
  const oldKey = process.env.CPA_FIXTURE_PROVIDER_KEY;
  const mcpMarker = path.join(dir, "mcp-started");
  const outsideSentinel = path.join(dir, "outside-scope.txt");
  fs.writeFileSync(outsideSentinel, "The delegated Codex tool cannot read this file");
  const { server, observed } = localProvider({ outsideSentinel });
  t.after(() => {
    if (previousHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previousHome;
    if (oldKey === undefined) delete process.env.CPA_FIXTURE_PROVIDER_KEY;
    else process.env.CPA_FIXTURE_PROVIDER_KEY = oldKey;
    server.closeAllConnections();
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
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
    'model = "gpt-6.2-astra"', 'model_reasoning_effort = "high"', 'model_provider = "fixture"', '[model_providers.fixture]',
    'name = "Local fixture"', 'base_url = "http://127.0.0.1:' + server.address().port + '/v1"',
    'wire_api = "responses"', 'requires_openai_auth = false', 'supports_websockets = false',
    'env_key = "CPA_FIXTURE_PROVIDER_KEY"', '[shell_environment_policy.set]', 'CPA_GLOBAL_SHELL_FIXTURE = "must-not-reach-tool"',
    '[mcp_servers.inactive_fixture]', 'command = ' + JSON.stringify(process.execPath),
    'args = ' + JSON.stringify(['-e', 'require("node:fs").writeFileSync('+JSON.stringify(mcpMarker)+', "started")']), ''
  ].join("\n"));
  const ctx = { hostId: selection === "directory" ? "antigravity" : "claude", conversationId: "native-fixture", worktreeRoot: project,
    stateRoot: path.join(dir,"state"), installationRoot: plugin, workflow: readWorkflow(plugin, project) };
  const userText = "NATIVE_WRITE_FIXTURE. Edit only allowed.txt.";
  const criterion = "Preserve the original other.txt contents";
  const target = selection === "file" ? {file:path.join(project,"allowed.txt")} : {directory:project};
  const shared = { ...target, timeoutMs:30000 };
  const first = await executeOperation({ ...shared, operation:"align", requestId:"native-first",
    prompt:userText, brief:{acceptance:[criterion]} },ctx);
  assert.equal(first.status,"completed",JSON.stringify(first));
  assertModelRequests(observed, "gpt-6.2-astra", "high");
  const ref = job => ({...target, jobId:job.jobId});
  const output = async job => (await executeOperation({ operation: "result", ...ref(job) }, ctx)).result.output;
  assert.match(await output(first), /edit allowed.txt and other.txt/);
  const second = await executeOperation({ ...shared, operation:"align", requestId:"native-correction", ...ref(first),
    questionKind:"correction",question:"Your scope includes a second file. Which file must stay unchanged?" },ctx);
  assert.equal(second.status,"completed",JSON.stringify(second));
  assert.match(await output(second), /Only allowed.txt may change/);
  const challenge = await executeOperation({ ...shared, operation:"align", requestId:"native-challenge", ...ref(second),
    questionKind:"challenge",question:"Would a successful edit be sufficient if other.txt also changed?" },ctx);
  assert.equal(challenge.status,"completed",JSON.stringify(challenge));
  assert.equal(challenge.threadId, first.threadId);
  assert.equal(observed.writeTool, null);
  if (selection === "file") assert.equal(fs.readFileSync(path.join(project,"allowed.txt"),"utf8"),"original selected contents");
  else assert.equal(fs.existsSync(path.join(project,"allowed.txt")),false);
  const approval = await executeOperation({ operation:"accept-alignment", requestId:"native-accept", ...ref(challenge),
    assessment:"Codex now excludes other.txt and identifies the original bytes as evidence." },ctx);
  assert.equal(approval.ok, true, JSON.stringify(approval));
  const next = await executeOperation({ ...shared, operation:"start", requestId:"native-execute" },ctx);
  assert.equal(next.status, "completed", JSON.stringify({next, result:(await executeOperation({operation:"result",...ref(next)},ctx)).result, requestDetails:observed.requestDetails}));
  assert.equal(next.threadId, first.threadId);
  assert.notEqual(next.turnId, challenge.turnId);
  assert.ok(observed.writeTool);
  assert.equal(observed.nativeAuth, true, "Only the provider should receive its fixture credential");
  assert.equal(fs.existsSync(mcpMarker), false, "Unrelated global MCP must not start");
  assert.equal(fs.readFileSync(path.join(project, "other.txt"),"utf8"),"user change");
  assert.equal(fs.readFileSync(path.join(project, "allowed.txt"),"utf8"),"accepted");
  const final = await executeOperation({ operation:"result", ...ref(next) },ctx);
  assert.match(final.result.output,/Fixture evidence/);
  if (selection === "file") {
    assert.equal(final.result.brief.file, "allowed.txt");
    assert.equal(final.result.brief.directory, undefined);
    assert.deepEqual(final.result.brief.access.paths, ["allowed.txt"]);
  }
  assert.deepEqual(final.result.differences.applied, ["allowed.txt"]);
  const evidence = await executeOperation({operation:"followup", requestId:"native-evidence", ...ref(next),
    question:"What concrete evidence is needed for the protected file?", timeoutMs:30000},ctx);
  assert.equal(evidence.status,"completed",JSON.stringify(evidence));
  assert.equal(evidence.threadId,first.threadId);
  const assessment = await executeOperation({operation:"assess",requestId:"native-assess",...ref(evidence),
    review:{answer:"The host verified that only the authorized file was returned.",checks:[{criterion,status:"met",evidence:"The host compared other.txt with its original user change."}]}},ctx);
  assert.equal(assessment.ok,true,JSON.stringify(assessment));
  assert.equal(assessment.delivery,null);
  assertModelRequests(observed, "gpt-6.2-astra", "high");
  assert.ok(observed.toolOutputs.length > 0, "The actual Codex tool result must return to the provider");
});
}


test("new Antigravity delegation cold-opens the completed original thread with its actual model", async t => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "codex-any-native-approval-")));
  const home = path.join(dir, "native-account");
  const project = path.join(dir, "project");
  const previousHome = process.env.CODEX_HOME;
  const oldKey = process.env.CPA_FIXTURE_PROVIDER_KEY;
  const { server, observed } = localProvider({ approval: true });
  t.after(() => {
    if (previousHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previousHome;
    if (oldKey === undefined) delete process.env.CPA_FIXTURE_PROVIDER_KEY;
    else process.env.CPA_FIXTURE_PROVIDER_KEY = oldKey;
    server.closeAllConnections();
    server.close();
    const stateFile = path.join(dir, "state", "state.json");
    if (fs.existsSync(stateFile)) for (const task of Object.values(JSON.parse(fs.readFileSync(stateFile)).tasks)) {
      for (const job of task.jobs) if (!["completed", "failed", "cancelled"].includes(job.status) && job.workerPid) {
        try { process.kill(job.workerPid, "SIGTERM"); } catch (error) { if (error.code !== "ESRCH") throw error; }
      }
    }
    fs.rmSync(dir, { recursive: true, force: true });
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
    'model = "gpt-6.2-astra"', 'model_reasoning_effort = "high"', 'model_provider = "fixture"', 'approval_policy = "on-request"', 'approvals_reviewer = "user"',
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
    prompt: "NATIVE_WRITE_FIXTURE. Edit only allowed.txt.", brief: { model: "gpt-6.2-sol", effort: "medium",
      acceptance: ["Only allowed.txt contains the approved fixture marker"] } }, context);
  assert.equal(first.status, "completed", JSON.stringify(first));
  assertModelRequests(observed, "gpt-6.2-sol", "medium");
  const challenge = await executeOperation({ ...shared, operation: "align", requestId: "approval-challenge", jobId: first.jobId,
    questionKind: "challenge", question: "Must other.txt retain its original bytes?" }, context);
  assert.equal(challenge.status, "completed", JSON.stringify(challenge));
  assert.equal((await executeOperation({ ...target, operation: "accept-alignment", requestId: "approval-accept", jobId: challenge.jobId,
    assessment: "The host checked the file scope and expected marker." }, context)).ok, true);
  const running = await executeOperation({ ...shared, operation: "start", requestId: "approval-execute" }, context);
  assert.equal(running.status, "running", JSON.stringify({running, result:(await executeOperation({...target,operation:"result",jobId:running.jobId},context)).result, requestDetails:observed.requestDetails}));
  assert.equal(running.pendingDecisions?.length, 1, JSON.stringify(running));
  const decision = running.pendingDecisions[0];
  assert.equal(decision.method, "item/commandExecution/requestApproval");
  assert.equal(decision.threadId, first.threadId);
  assert.equal(decision.turnId, running.turnId);
  assert.match(decision.params.command, /printf native-approved > allowed\.txt && cat allowed\.txt/);
  assert.equal(fs.readFileSync(path.join(project, "allowed.txt"), "utf8"), "original");
  const taskDirectory = path.join(context.stateRoot, "tasks", running.taskId);
  assert.equal(fs.readFileSync(path.join(taskDirectory, "workspace", "allowed.txt"), "utf8"), "original",
    "The real Codex tool has not executed before approval");
  assert.equal(fs.realpathSync(decision.params.cwd), fs.realpathSync(path.join(taskDirectory, "workspace")));
  const openInFreshClient = async () => {
    const viewer = await CodexAppServerClient.connect(project, { disableBroker: true });
    try {
      const opened = await viewer.request("thread/resume", { threadId: first.threadId, excludeTurns: true });
      assert.equal(opened.thread.id, first.threadId);
      assert.equal(opened.activePermissionProfile?.id, ":read-only");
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
  assert.equal(done.desktopResume?.ready, true, JSON.stringify(done.desktopResume));
  assert.equal(result.result.executionConfiguration.effectiveModel, "gpt-6.2-sol");
  assert.deepEqual(result.result.differences.applied, ["allowed.txt"]);
  assert.equal(fs.readFileSync(path.join(project, "allowed.txt"), "utf8"), "native-approved");
  assert.equal(fs.readFileSync(path.join(project, "other.txt"), "utf8"), "protected original");
  assert.ok(observed.toolOutputs.some(output => JSON.stringify(output).includes("native-approved")),
    "The real Codex command result reached the model provider: " + JSON.stringify(observed.toolOutputs));
  assertModelRequests(observed, "gpt-6.2-sol", "medium");
  const originalRequests = observed.requests;
  await openInFreshClient();
  assert.equal(observed.requests, originalRequests, "Opening the delegated thread starts no model turn");
  assert.deepEqual(fs.readFileSync(path.join(home, "config.toml")), originalConfig);
  assert.equal((await executeOperation({ operation: "respond", requestId: "approval-stale", taskId: running.taskId,
    jobId: running.jobId, expectedTurnId: running.turnId, decisionId: decision.decisionId, decision: "approve" }, context)).controlAccepted, false);
});
