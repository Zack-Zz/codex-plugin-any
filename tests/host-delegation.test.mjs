import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import test from "node:test";

const plugin = fileURLToPath(new URL("../plugins/codex/", import.meta.url));
const marker = 'node -e "process.exit(78)" # codex-plugin-any ';
const configFile = (host) => path.join(plugin, "adapters", host, host === "antigravity" ? "hooks.json" : "hooks/hooks.json");

test("each packaged host registers an owner-binding hook for the shared workflow", () => {
  for (const host of ["claude", "zcode", "antigravity"]) {
    const file = configFile(host);
    const current = fs.existsSync(file) ? file : path.join(plugin, "hooks/hooks.json");
    const config = JSON.parse(fs.readFileSync(current));
    const events = host === "antigravity" ? config["codex-plugin-any"] : config.hooks;
    assert.equal(events.UserPromptSubmit, undefined, host + " has no user-prose capture hook");
    const pre = events.PreToolUse;
    assert.ok(pre?.some(group => group.hooks.some(hook => JSON.stringify(hook).includes("host-hook.mjs"))), host);
  }
});

function fixture(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "codex-any-host-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const project = path.join(dir, "work");
  fs.mkdirSync(project);
  assert.equal(spawnSync("git", ["init", "--quiet", project]).status, 0);
  return { dir, project, stateRoot: path.join(dir, "data") };
}

async function fileHostFixture(t, host) {
  const current = fixture(t);
  const { dir, project } = current;
  const installationRoot = process.env.CODEX_PLUGIN_ANY_TEST_PACKAGES
    ? path.join(process.env.CODEX_PLUGIN_ANY_TEST_PACKAGES, host, "codex-plugin-any") : plugin;
  const { processHook, consumeTicket } = await import(pathToFileURL(path.join(installationRoot, "runtime/host-context.mjs")));
  const { installDelegationCodex } = await import("./delegation-runtime-fixture.mjs");
  const bin = path.join(dir, "bin");
  installDelegationCodex(bin);
  const options = { stateRoot: path.join(dir, "codex-plugin-any"), installationRoot };
  const env = { ...process.env, XDG_STATE_HOME: dir, CODEX_HOME: bin, PATH: bin + path.delimiter + process.env.PATH };
  function ticket(request, cwd = project) {
    const command = marker + JSON.stringify({ schemaVersion: 1, ...request });
    const ag = host === "antigravity";
    const input = ag
      ? { hookEventName: "PreToolUse", conversationId: "same-chat", cwd, workspacePaths: [dir],
        toolCall: { name: "run_command", args: { CommandLine: command, Cwd: cwd } } }
      : { hook_event_name: "PreToolUse", session_id: "same-chat", cwd, tool_name: "Bash", tool_input: { command } };
    const hook = processHook(host, input, options);
    const actual = ag ? hook.overwrite.CommandLine : hook.hookSpecificOutput.updatedInput.command;
    return actual.match(/--ticket ([a-f0-9-]+)/)[1];
  }
  return { ...current,
    binding: (request, cwd) => consumeTicket(ticket(request, cwd), options),
    invoke(request, cwd = project) {
      const res = spawnSync(process.execPath, [path.join(installationRoot, "runtime/cli.mjs"), "--ticket", ticket(request, cwd)],
        { env, cwd, encoding: "utf8", timeout: 30000 });
      assert.ok(res.stdout, res.stderr);
      return JSON.parse(res.stdout);
    }
  };
}

function assertFileReceipt(receipt, file) {
  assert.equal(receipt.ok, true, JSON.stringify(receipt));
  assert.equal(receipt.file, file);
  assert.equal(receipt.directory, undefined, "A file selection must not become its parent directory selection");
  assert.equal(receipt.resultVersion, undefined);
  assert.equal(receipt.alignmentVersion, undefined);
  assert.equal(receipt.workflow?.sha256, undefined);
  assert.equal(receipt.result?.workflow?.sha256, undefined);
}

for (const host of ["claude", "zcode", "antigravity"]) {
  test(host + " resolves relative and absolute file selections without broadening to a directory", async t => {
    const { dir, project, binding, invoke } = await fileHostFixture(t, host);
    const nested = path.join(project, "nested");
    fs.mkdirSync(nested);
    const file = path.join(nested, "selected.txt");
    fs.writeFileSync(file, "selected");
    for (const selection of ["selected.txt", file]) {
      const record = binding({ operation: "workflow", file: selection }, nested);
      assert.equal(record.context.worktreeRoot, project);
      assert.equal(record.request.file, file);
      assert.equal(record.request.directory, undefined);
      assertFileReceipt(invoke({ operation: "workflow", file: selection }, nested), file);
    }
    assert.throws(() => binding({ operation: "workflow", file, directory: nested }), /file|directory|selection/i);
    assert.throws(() => binding({ operation: "workflow", file: nested }), /file/i);
    const outsideWrite = invoke({ operation: "align", file, requestId: "outside-file-write", userText: "Edit only the selected file",
      brief: { goal: "Edit only the selected file", access: { mode: "workspace-write", paths: ["nested/other.txt"] },
        acceptance: ["Preserve the neighboring file"] } });
    assert.equal(outsideWrite.ok, false, JSON.stringify(outsideWrite));
    assert.equal(outsideWrite.error?.code, "unsupported_scope", JSON.stringify(outsideWrite));
    const plain = path.join(dir, "plain folder");
    fs.mkdirSync(plain);
    const plainFile = path.join(plain, "single.txt");
    fs.writeFileSync(plainFile, "plain");
    const record = binding({ operation: "workflow", file: "single.txt" }, plain);
    assert.equal(record.context.worktreeRoot, plain);
    assert.equal(record.request.file, plainFile);
    assertFileReceipt(invoke({ operation: "workflow", file: plainFile }, plain), plainFile);
    const aligned = invoke({ operation: "align", file: "single.txt", requestId: "plain:align", prompt: "Inspect the single file" }, plain);
    assertFileReceipt(aligned, plainFile);
    assert.equal(aligned.status, "completed");
    assert.equal(invoke({ operation: "result", file: plainFile }, plain).result.brief.file, "single.txt");
  });

  test(host + " keeps adjacent files independent and collects evidence after the selected file is deleted", async t => {
    const { project, invoke } = await fileHostFixture(t, host);
    const folder = path.join(project, "src");
    fs.mkdirSync(folder);
    const files = [path.join(folder, "a.txt"), path.join(folder, "b.txt")];
    for (const file of files) fs.writeFileSync(file, path.basename(file));
    const jobs = [];
    const initialRequests = [];
    const alignments = [];
    for (const [index, file] of files.entries()) {
      const send = data => invoke({ file, ...data });
      const userText = "Inspect selected file " + index;
      const initial = { operation: "align", requestId: index + ":goal", prompt: userText };
      initialRequests.push(initial);
      const first = send(initial);
      alignments.push(first);
      assertFileReceipt(first, file);
      assert.equal(first.status, "completed");
      const result = send({ operation: "result" });
      assertFileReceipt(result, file);
      assert.equal(result.jobId, first.jobId);
      assert.equal(result.result.brief.file, "src/" + path.basename(file));
      assert.equal(result.result.brief.directory, undefined);
      const challenge = send({ operation: "align", requestId: index + ":challenge", questionKind: "challenge",
        question: "Which observable evidence checks this selected file?" });
      assertFileReceipt(challenge, file);
      assert.equal(challenge.threadId, first.threadId);
      assertFileReceipt(send({ operation: "accept-alignment", requestId: index + ":accept",
        assessment: "The selected file and its evidence are in scope." }), file);
      const started = send({ operation: "start", requestId: index + ":execute" });
      assertFileReceipt(started, file);
      assert.equal(started.status, "completed");
      jobs.push(started);
    }
    assert.notEqual(jobs[0].taskId, jobs[1].taskId);
    assert.notEqual(jobs[0].jobId, jobs[1].jobId);
    for (const [index, file] of files.entries()) {
      const list = invoke({ operation: "list", file });
      assertFileReceipt(list, file);
      assert.deepEqual(list.tasks.map(task => task.taskId), [jobs[index].taskId]);
      assert.equal(invoke({ operation: "result", file }).jobId, jobs[index].jobId);
    }
    fs.unlinkSync(files[0]);
    const replay = invoke({ file: files[0], ...initialRequests[0] });
    assertFileReceipt(replay, files[0]);
    assert.equal(replay.jobId, alignments[0].jobId);
    assert.equal(replay.taskId, alignments[0].taskId);
    const result = invoke({ operation: "result", file: files[0] });
    assertFileReceipt(result, files[0]);
    assert.equal(result.jobId, jobs[0].jobId);
    const followup = invoke({ operation: "followup", file: files[0], requestId: "deleted:evidence",
      question: "The host deleted the selected file. What evidence remains from the completed execution?" });
    assertFileReceipt(followup, files[0]);
    assert.equal(followup.status, "completed");
    assert.equal(followup.threadId, jobs[0].threadId);
    assert.equal(invoke({ operation: "result", file: files[0] }).result.brief.file, "src/a.txt");
    assert.equal(invoke({ operation: "result", file: files[1] }).jobId, jobs[1].jobId);
    assert.equal(fs.existsSync(files[0]), false);
    const missing = invoke({ operation: "align", file: files[0], requestId: "deleted:new", userText: "Inspect again",
      brief: { goal: "Inspect again", access: { mode: "read-only" }, acceptance: ["Read the file"] } });
    assert.equal(missing.ok, false, JSON.stringify(missing));
    assert.equal(missing.error?.code, "not_found", JSON.stringify(missing));
  });
}

test("all hosts bind two interleaved conversations to their own single-use tickets", async (t) => {
  const { project, stateRoot } = fixture(t);
  const { processHook, consumeTicket } = await import("../plugins/codex/runtime/host-context.mjs");
  const data = { operation: "workflow", schemaVersion: 1 };
  const command = marker + JSON.stringify(data);
  for (const host of ["claude", "zcode", "antigravity"]) {
    for (const conversation of ["chat-B", "chat-A"]) {
      const input = host === "antigravity"
        ? { hookEventName: "PreToolUse", conversationId: conversation, cwd: project, workspacePaths: [project], toolCall: { name: "run_command", args: { CommandLine: command, Cwd: project } } }
        : { hook_event_name: "PreToolUse", session_id: conversation, cwd: project, tool_name: "Bash", tool_input: { command } };
      const response = processHook(host, input, { stateRoot, installationRoot: plugin });
      const actual = host === "antigravity" ? response.overwrite.CommandLine : response.hookSpecificOutput.updatedInput.command;
      const ticket = actual.match(/--ticket ([a-f0-9-]+)/)[1];
      const received = consumeTicket(ticket, { stateRoot });
      assert.equal(received.context.conversationId, conversation);
      assert.equal(received.context.hostId, host);
      assert.equal(received.context.worktreeRoot, project);
      assert.deepEqual(received.request, data);
      assert.throws(() => consumeTicket(ticket, { stateRoot }));
    }
  }
});

test("workflow preview pins an ordinary UTF-8 project file and excludes symlinks", async (t) => {
  const { dir, project } = fixture(t);
  const { readWorkflow } = await import("../plugins/codex/runtime/workflow.mjs");
  const base = readWorkflow(plugin, project);
  assert.equal(base.projectText, "");
  const local = path.join(project, ".codex-plugin-any");
  fs.mkdirSync(local);
  fs.writeFileSync(path.join(local, "workflow.md"), "Verify the refresh test.");
  const next = readWorkflow(plugin, project);
  assert.equal(next.projectText, "Verify the refresh test.");
  assert.notEqual(next.sha256, base.sha256);
  fs.renameSync(local, path.join(dir, "outside"));
  fs.symlinkSync(path.join(dir, "outside"), local, "dir");
  assert.throws(() => readWorkflow(plugin, project), /symlink|symbolic|directory/i);
});

for (const host of ["antigravity", "claude", "zcode"]) {
  test(host + " corrects a misunderstood goal and delivers a checked host answer", async t => {
    const { dir, project } = fixture(t);
    const installationRoot = process.env.CODEX_PLUGIN_ANY_TEST_PACKAGES
      ? path.join(process.env.CODEX_PLUGIN_ANY_TEST_PACKAGES, host, "codex-plugin-any")
      : plugin;
    const { processHook } = await import(pathToFileURL(path.join(installationRoot, "runtime/host-context.mjs")));
    const { installDelegationCodex } = await import("./delegation-runtime-fixture.mjs");
    const bin = path.join(dir, "bin");
    installDelegationCodex(bin);
    const codex = path.join(bin, "codex");
    fs.writeFileSync(codex, fs.readFileSync(codex, "utf8").replace(
      '"Only a serial test ran; there is no overlapping-write assertion."',
      '(text.includes("rollback") ? "No rollback assertion ran; failed overlapping-write recovery remains unverified." : "Only a serial test ran; there is no overlapping-write assertion.")'
    ));
    const config = path.join(project, ".codex-plugin-any");
    fs.mkdirSync(config);
    const local = path.join(config, "workflow.md");
    const projectWorkflow = "---\nalignment_rounds: 3\n---\nKeep the original finding numbers.";
    fs.writeFileSync(local, projectWorkflow);
    const env = { ...process.env, XDG_STATE_HOME: dir, CODEX_HOME: bin, PATH: bin + path.delimiter + process.env.PATH };
    const options = { stateRoot: path.join(dir, "codex-plugin-any"), installationRoot };
    const userText = "Only review finding 3, including concurrent updates.";
    function invoke(request, conversation = "A") {
      const command = marker + JSON.stringify({ schemaVersion: 1, ...request });
      const ag = host === "antigravity";
      const input = ag
        ? { hookEventName: "PreToolUse", conversationId: conversation, cwd: project, workspacePaths: [project], toolCall: { name: "run_command", args: { CommandLine: command, Cwd: project } } }
        : { hook_event_name: "PreToolUse", session_id: conversation, cwd: project, tool_name: "Bash", tool_input: { command } };
      const hook = processHook(host, input, options);
      const actual = ag ? hook.overwrite.CommandLine : hook.hookSpecificOutput.updatedInput.command;
      const ticket = actual.match(/--ticket ([a-f0-9-]+)/)[1];
      const res = spawnSync(process.execPath, [path.join(installationRoot, "runtime/cli.mjs"), "--ticket", ticket], {
        env, cwd: project, encoding: "utf8", timeout: 30000
      });
      assert.ok(res.stdout, res.stderr);
      return JSON.parse(res.stdout);
    }
    const send = data => invoke({directory: project, ...data});
    const preview = send({operation: "workflow"});
    assert.equal(preview.directory, project);
    assert.equal(preview.workflow.sha256, undefined);
    assert.match(preview.host.waitInstructions, /pendingDecisions.*respond.*watch/i);

    const firstRequest = { operation: "align", requestId: "round-1", prompt: userText, kind: "review" };
    const first = send(firstRequest);
    assert.equal(first.status, "completed", JSON.stringify(first));
    assert.equal(first.resultVersion, undefined);
    const criteria = send({ operation: "result", jobId: first.jobId }).result.brief.acceptance;
    assert.ok(criteria.length);
    fs.appendFileSync(local, "\nUse this change for the next new alignment.");
    const ref = job => ({ jobId: job.jobId });
    const output = job => send({ operation: "result", ...ref(job) }).result.output;
    assert.match(output(first), /findings 2 and 3/);
    const correction = send({ operation: "align", requestId: "round-2", ...ref(first),
      questionKind: "correction", question: "Only finding 3 is in scope. Restate what you will exclude." });
    assert.equal(correction.status, "completed", JSON.stringify(correction));
    assert.match(output(correction), /exclude finding 2/);
    const premature = send({ operation: "accept-alignment", requestId: "premature", ...ref(correction), assessment: "Scope corrected." });
    assert.equal(premature.ok, false);
    const challenge = send({ operation: "align", requestId: "round-3", ...ref(correction),
      questionKind: "challenge", question: "Would a serial pass alone demonstrate correctness under overlapping writes?" });
    assert.equal(challenge.status, "completed", JSON.stringify(challenge));
    assert.match(output(challenge), /overlap/);
    const accepted = send({ operation: "accept-alignment", requestId: "accept", ...ref(challenge),
      assessment: "The executor excluded finding 2 and described why a serial test is insufficient." });
    assert.equal(accepted.ok, true, JSON.stringify(accepted));
    assert.equal(accepted.alignmentVersion, undefined);
    const start = { operation: "start", requestId: "work", background: true };
    const job = send(start);
    assert.ok(job.ok, JSON.stringify(job));
    const watch = { operation: "watch", directory: project, watchTimeoutMs: 10000 };
    assert.equal(invoke(watch, "B").ok, false);
    const progress = invoke({ ...watch, afterProgressVersion: 0 });
    assert.match(progress.progress?.summary ?? "", /serial test/);
    assert.equal(progress.status, "running");
    const steer = { operation: "steer", directory: project, expectedTurnId: progress.turnId,
      requestId: "correct-active", userText: "Check overlapping writes for finding 3, as agreed. A serial test is insufficient." };
    assert.equal(invoke(steer, "B").ok, false);
    assert.equal(invoke(steer).controlAccepted, true);
    const result = invoke(watch);
    assert.equal(result.result.supplements[0].requestId, steer.requestId);
    assert.match(result.result.output, /Tests passed/);
    const firstQuestion = "Which test actually overlaps both writes? Identify the assertion or state the gap.";
    const followup = send({ operation: "followup", requestId: "check", ...ref(result), question: firstQuestion });
    assert.equal(followup.status, "completed", JSON.stringify(followup));
    assert.equal(followup.threadId, first.threadId);
    assert.match(output(followup), /Only a serial test/);
    const secondQuestion = "If one overlapping write fails, which assertion proves rollback preserves the other write?";
    const latest = send({ operation: "followup", requestId: "check-rollback", ...ref(followup), question: secondQuestion });
    assert.equal(latest.status, "completed", JSON.stringify(latest));
    assert.equal(latest.threadId, first.threadId);
    const final = send({ operation: "result", ...ref(latest) });
    assert.match(final.result.output, /No rollback assertion/);
    assert.deepEqual(final.reviewHistory, [
      { jobId: result.jobId, phase: "execution", status: "completed", question: null, output: "Tests passed." },
      { jobId: followup.jobId, phase: "followup", status: "completed", question: firstQuestion,
        output: "Only a serial test ran; there is no overlapping-write assertion." },
      { jobId: latest.jobId, phase: "followup", status: "completed", question: secondQuestion,
        output: "No rollback assertion ran; failed overlapping-write recovery remains unverified." }
    ]);
    const answer = "Finding 3: concurrency remains unverified. I would hold the merge until an overlapping-write test passes.";
    const assessed = send({ operation: "assess", requestId: "assess", ...ref(latest),
      review: { answer, checks: criteria.map(criterion => ({ criterion, status: "unverified", evidence: "Only a serial test ran; concurrent and rollback assertions are missing." })) } });
    assert.equal(assessed.assessment?.answer, answer, JSON.stringify(assessed));
    assert.equal(assessed.delivery, null);
    const ack = send({ operation: "ack", requestId: "deliver", ...ref(latest), delivery: "delivered", deliveredAnswer: answer });
    assert.equal(ack.ok, true, JSON.stringify(ack));
    assert.notEqual(answer, output(latest));
    fs.writeFileSync(local, "New workflow after dispatch.");
    assert.equal(send(start).jobId, job.jobId);
  });
}

for (const host of ["claude", "zcode", "antigravity"]) {
  test(host + " issues write handoff tickets without native user-prose credentials", async t => {
    const {project, stateRoot} = fixture(t);
    const {processHook, consumeTicket} = await import("../plugins/codex/runtime/host-context.mjs");
    const options = {stateRoot, installationRoot: plugin};
    const requests = [
      {schemaVersion: 1, operation: "align", directory: project, requestId: "goal", prompt: "Fix only allowed.txt."},
      {schemaVersion: 1, operation: "start", directory: project, requestId: "work"},
      {schemaVersion: 1, operation: "start", directory: project, requestId: "legacy-write", access: {mode: "workspace-write"}},
      {schemaVersion: 1, operation: "start", directory: project, requestId: "legacy-text", userText: "Host-composed scope.", access: {mode: "workspace-write"}}
    ];
    for (const request of requests) {
      const command = marker + JSON.stringify(request);
      const input = host === "antigravity"
        ? {hookEventName: "PreToolUse", conversationId: "A", cwd: project, workspacePaths: [project],
          toolCall: {name: "run_command", args: {CommandLine: command, Cwd: project}}}
        : {hook_event_name: "PreToolUse", session_id: "A", cwd: project, tool_name: "Bash", tool_input: {command}};
      const response = processHook(host, input, options);
      const actual = host === "antigravity" ? response.overwrite.CommandLine : response.hookSpecificOutput.updatedInput.command;
      const token = actual.match(/--ticket ([a-f0-9-]+)/)[1];
      const received = consumeTicket(token, {stateRoot});
      assert.deepEqual(received.request, request);
      assert.equal(received.context.hostId, host);
      assert.equal(received.context.conversationId, "A");
      assert.equal(received.context.worktreeRoot, project);
      assert.throws(() => consumeTicket(token, {stateRoot}));
    }
    assert.deepEqual(fs.readdirSync(stateRoot), ["tickets"], "Only one-use handoff state is created");
    assert.deepEqual(fs.readdirSync(path.join(stateRoot, "tickets")), []);
  });

  test(host + " native hook leaves host and Codex configuration unchanged", t => {
    const {dir, project} = fixture(t);
    const home = path.join(dir, "home");
    const codexHome = path.join(home, ".codex");
    fs.mkdirSync(codexHome, {recursive: true});
    const sentinel = path.join(home, "host-settings.json");
    const codexConfig = path.join(codexHome, "config.toml");
    fs.writeFileSync(sentinel, '{"existing":true}\n');
    fs.writeFileSync(codexConfig, 'model = "existing-model"\n');
    const command = marker + JSON.stringify({schemaVersion: 1, operation: "start", directory: project,
      requestId: "write", access: {mode: "workspace-write"}});
    const input = host === "antigravity"
      ? {hookEventName: "PreToolUse", conversationId: "A", cwd: project, workspacePaths: [project],
        toolCall: {name: "run_command", args: {CommandLine: command}}}
      : {hook_event_name: "PreToolUse", session_id: "A", cwd: project, tool_name: "Bash", tool_input: {command}};
    const state = path.join(dir, "state");
    const response = spawnSync(process.execPath, [path.join(plugin, "runtime/host-hook.mjs"), host], {
      cwd: project, input: JSON.stringify(input), encoding: "utf8", timeout: 10000,
      env: {...process.env, HOME: home, USERPROFILE: home, CODEX_HOME: codexHome,
        XDG_CONFIG_HOME: path.join(home, ".config"), XDG_STATE_HOME: state}
    });
    assert.equal(response.status, 0, response.stderr);
    const hook = JSON.parse(response.stdout);
    const actual = host === "antigravity" ? hook.overwrite?.CommandLine : hook.hookSpecificOutput?.updatedInput?.command;
    assert.match(actual ?? "", /--ticket [a-f0-9-]+/, response.stdout);
    assert.deepEqual(fs.readdirSync(home).sort(), [".codex", "host-settings.json"]);
    assert.deepEqual(fs.readdirSync(codexHome), ["config.toml"]);
    assert.equal(fs.readFileSync(sentinel, "utf8"), '{"existing":true}\n');
    assert.equal(fs.readFileSync(codexConfig, "utf8"), 'model = "existing-model"\n');
    assert.deepEqual(fs.readdirSync(path.join(state, "codex-plugin-any")), ["tickets"]);
  });

  test(host + " ignores user-prompt events without creating persistent state", async t => {
    const {project, stateRoot} = fixture(t);
    const {processHook} = await import("../plugins/codex/runtime/host-context.mjs");
    const options = {stateRoot, installationRoot: plugin};
    for (const prompt of ["Edit the fixture.", null]) {
      const input = host === "antigravity"
        ? {hookEventName: "UserPromptSubmit", conversationId: "A", cwd: project, prompt}
        : {hook_event_name: "UserPromptSubmit", session_id: "A", cwd: project, prompt};
      assert.deepEqual(processHook(host, input, options), host === "antigravity" ? {decision: "allow"} : {});
      assert.equal(fs.existsSync(stateRoot), false, "User prose must not be persisted");
    }
  });
}

test("Claude development and packaged entry route rescue to the common workflow", () => {
  const hooks = JSON.parse(fs.readFileSync(path.join(plugin, "hooks/hooks.json"), "utf8"));
  assert.ok(hooks.hooks.PreToolUse?.some(group => group.hooks.some(hook => hook.command.includes("host-hook.mjs"))));
  const legacy = fs.readFileSync(path.join(plugin,"agents/codex-rescue.md"),"utf8");
  assert.match(legacy,/delegate-to-codex/i);
  assert.doesNotMatch(legacy,/use this subagent proactively/i);
});

test("workflow previews enforce a common two-round floor and accept a higher project minimum", async t => {
  const { project } = fixture(t);
  const { readWorkflow } = await import("../plugins/codex/runtime/workflow.mjs");
  assert.equal(readWorkflow(plugin, project).alignmentRounds, 2);
  const dir = path.join(project, ".codex-plugin-any");
  fs.mkdirSync(dir);
  const file = path.join(dir, "workflow.md");
  fs.writeFileSync(file, "---\nalignment_rounds: 3\n---\nCheck the rollback scenario as well.");
  assert.equal(readWorkflow(plugin, project).alignmentRounds, 3);
  for (const invalid of ["1", "three", "2.5", "3\nalignment_rounds: 2"]) {
    fs.writeFileSync(file, "---\nalignment_rounds: " + invalid + "\n---\n");
    assert.throws(() => readWorkflow(plugin, project), /alignment_rounds/);
  }
});


for (const host of ["claude", "zcode"]) {
  test(host + " binds each native session when choosing another worktree", async t => {
    const {dir, project, stateRoot} = fixture(t);
    const second = path.join(dir, "B");
    fs.mkdirSync(second);
    assert.equal(spawnSync("git", ["init", "--quiet", second]).status, 0);
    const {processHook, consumeTicket} = await import("../plugins/codex/runtime/host-context.mjs");
    const options = {stateRoot, installationRoot: plugin};
    const start = (cwd, session_id = "chat") => processHook(host, {session_id, cwd, hook_event_name:"PreToolUse", tool_name:"Bash",
      tool_input:{command: marker + JSON.stringify({schemaVersion:1, operation:"start", directory: second,
        access:{mode:"workspace-write", paths:["allowed.txt"]}})}}, options);
    for (const cwd of [second, project]) {
      const command = start(cwd).hookSpecificOutput.updatedInput.command;
      const ticket = consumeTicket(command.match(/--ticket ([a-f0-9-]+)/)[1], {stateRoot});
      assert.equal(ticket.context.worktreeRoot, second);
    }
    const other = start(second, "another-chat").hookSpecificOutput.updatedInput.command;
    const bound = consumeTicket(other.match(/--ticket ([a-f0-9-]+)/)[1], {stateRoot});
    assert.equal(bound.context.conversationId, "another-chat");
    assert.equal(bound.context.worktreeRoot, second);
    assert.throws(() => start(second, ""), /Native conversation identity/);
  });
}

test("an explicit plain directory can be reviewed inside the host workspace", async t => {
  const {dir, stateRoot} = fixture(t);
  const target = path.join(dir, "plain folder");
  fs.mkdirSync(target);
  const {processHook, consumeTicket} = await import("../plugins/codex/runtime/host-context.mjs");
  const options = {stateRoot, installationRoot: plugin};
  const command = marker + JSON.stringify({schemaVersion:1, operation:"workflow", directory:"plain folder"});
  const response = processHook("antigravity", {hookEventName:"PreToolUse", conversationId:"A", cwd:dir, workspacePaths:[dir],
    toolCall:{name:"run_command", args:{CommandLine:command}}}, options);
  const ticket = consumeTicket(response.overwrite.CommandLine.match(/--ticket ([a-f0-9-]+)/)[1], {stateRoot});
  assert.equal(ticket.context.worktreeRoot, target);
  assert.equal(ticket.request.directory, target);
});

test("a directory selection in Antigravity stays inside the registered workspace folder", async t => {
  const {project, stateRoot} = fixture(t);
  const permitted = path.join(project, "registered");
  const sibling = path.join(project, "other");
  fs.mkdirSync(permitted); fs.mkdirSync(sibling);
  const {processHook} = await import("../plugins/codex/runtime/host-context.mjs");
  const command = marker + JSON.stringify({schemaVersion:1, operation:"workflow", directory:sibling});
  assert.throws(() => processHook("antigravity", {hookEventName:"PreToolUse", conversationId:"A", cwd:permitted, workspacePaths:[permitted],
    toolCall:{name:"run_command", args:{CommandLine:command}}}, {stateRoot, installationRoot:plugin}), /outside/);
});

test("a file result is still addressable when its containing directories were removed", async t => {
  const {project, dir, invoke} = await fileHostFixture(t, "zcode");
  for (const [index, top] of [project, dir].entries()) {
    const container = path.join(top, "old", "nested");
    fs.mkdirSync(container, {recursive:true});
    const file = path.join(container, "review.txt");
    fs.writeFileSync(file, "before removal");
    const first = invoke({operation:"align", requestId:"removed-" + index, file, prompt:"Review the file", kind:"review"});
    assertFileReceipt(first, file);
    invoke({operation:"align", file, requestId:"challenge-"+index, question:"Which file is in scope?"});
    const approved = invoke({operation:"accept-alignment", file, requestId:"accept-"+index, assessment:"Only review.txt is in scope."});
    assertFileReceipt(approved, file);
    const review = invoke({operation:"start", file, requestId:"review-"+index});
    assertFileReceipt(review, file);
    fs.unlinkSync(file); fs.rmdirSync(container); fs.rmdirSync(path.dirname(container));
    const historical = invoke({operation:"result", file});
    assertFileReceipt(historical, file);
    assert.equal(historical.jobId, review.jobId);
    const probe = invoke({operation:"followup", file, requestId:"ask-"+index,
      question:"Which evidence did you already establish?", timeoutMs:1000});
    if (top === project) {
      assertFileReceipt(probe, file);
      assert.equal(probe.threadId, review.threadId);
    } else {
      assert.equal(probe.error?.code, "workspace_unavailable", JSON.stringify(probe));
      assert.equal(invoke({operation:"result",file}).jobId, review.jobId);
    }
  }
});

for (const host of ["claude","zcode","antigravity"]) {
  test(host + " can set chat defaults in a plain folder before delegating",async t => {
    const {dir,invoke}=await fileHostFixture(t,host);
    const initial=invoke({operation:"preferences"},dir);
    assert.deepEqual(initial.preferences,{approvalMode:"host"});
    assert.equal(invoke({operation:"configure",requestId:"manual",preferences:{approvalMode:"user",model:"gpt-6.2-astra",effort:"high"}},dir).ok,true);
    assert.equal(invoke({operation:"preferences"},dir).preferences.approvalMode,"user");
    assert.deepEqual(invoke({operation:"configure",requestId:"reset",reset:true},dir).preferences,initial.preferences);
  });
}

for (const host of ["claude","zcode","antigravity"]) {
  test(host + " answers a native approval in the same chat and watches the original turn finish",async t => {
    const {dir,project,invoke}=await fileHostFixture(t,host);
    const fake=path.join(dir,"bin","codex");
    fs.writeFileSync(fake,fs.readFileSync(fake,"utf8")
      .replace('const m = JSON.parse(line);', 'const m = JSON.parse(line); if (m.id === "approval-1" && m.result?.decision === "accept") {done(); return;}')
      .replace('  if(!text.includes("HANG")) timer=', '  send({id:"approval-1",method:"item/commandExecution/requestApproval",params:{threadId:thread,turnId:turn,command:"pwd",cwd:process.cwd()}}); if(false) timer='));
    const send = req => invoke({...req,directory:project});
    const first = send({operation:"align",requestId:"begin",kind:"review",prompt:"Check the current directory."});
    assert.equal(Object.hasOwn(first.brief, "model"), false);
    assert.equal(Object.hasOwn(first.brief, "effort"), false);
    send({operation:"align",requestId:"challenge",question:"What evidence identifies the directory?"});
    send({operation:"accept-alignment",requestId:"accept-task",assessment:"Review scope is clear."});
    const job=send({operation:"start",requestId:"work",background:true});
    const waiting=send({operation:"watch",jobId:job.jobId,watchTimeoutMs:12000});
    assert.equal(waiting.pendingDecisions[0].params.command,"pwd");
    assert.equal(waiting.pendingDecisions[0].approvalMode,"host");
    const granted=send({operation:"respond",requestId:"approve-pwd",jobId:job.jobId,expectedTurnId:waiting.turnId,
      decisionId:waiting.pendingDecisions[0].decisionId,decision:"approve"});
    assert.equal(granted.controlAccepted,true,JSON.stringify(granted));
    const done=send({operation:"watch",jobId:job.jobId,watchTimeoutMs:12000});
    assert.equal(done.status,"completed");
    assert.equal(done.threadId,first.threadId);
    assert.equal(done.turnId,waiting.turnId);
    assert.equal(done.reviewHistory[0].jobId,job.jobId);
    assert.equal(done.result.decisions[0].source,"host");
  });
}
