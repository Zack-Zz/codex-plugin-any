import fs from "node:fs";
import path from "node:path";
import net from "node:net";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { atomicJson, digest, jobDirectory, ownedTask, ownerKey, readState, receipt, runnerHeartbeatPath, selectedJob, terminal, transact } from "./store.mjs";
import { normalizePaths, snapshotWorkspace, applyWorkspace } from "../codex/isolation.mjs";
import { connectExecutor, nativePermissionDefaults, threadParameters } from "../codex/executor.mjs";

import { createDecisionInbox } from "./decision-inbox.mjs";
import { planOutputSchema, planningReply } from "./task-prompt.mjs";
import { writerConflict } from "./alignment.mjs";

async function waitForDesktopStep(work, timeoutMessage) {
  let timer;
  try {
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(timeoutMessage)), 5000);
    });
    return await Promise.race([timeout, work]);
  } finally {
    clearTimeout(timer);
  }
}

async function checkpointDesktopThread(client, threadId, cwd, settingsUpdated) {
  try {
    await waitForDesktopStep(Promise.all([
      client.request("thread/settings/update", { threadId, cwd }),
      settingsUpdated
    ]), "Codex did not confirm the desktop session settings");
    return { ready: true };
  } catch (error) {
    return { ready: false, error: error.message };
  }
}

async function openThread(client, threadId, parameters, onBusy) {
  if (!threadId) return client.request("thread/start", parameters);
  for (const wait of [250, 750, 2000, 0]) {
    try {
      return await client.request("thread/resume", parameters);
    } catch (error) {
      if (!Number.isInteger(error.rpcCode) || !writerConflict(error, threadId)) throw error;
      if (!wait) throw Object.assign(error, { code: "thread_busy" });
      await onBusy();
      await delay(wait);
    }
  }
}

async function closeSession(session) {
  const client = session.client;
  session.client = null;
  session.response = null;
  if (!client) return;
  await client.close(5000);
  if (client.exitError && session.handoff) {
    session.handoff.result.ready = false;
    session.handoff.result.error ??= client.exitError.message;
  }
}

export async function runWorker({ context, taskId, jobId, runnerId }, session = null) {
  const update = (callback) => transact(context.stateRoot, (state) => {
    const task = ownedTask(state, context, taskId);
    const job = selectedJob(task, jobId);
    return callback(task, job, state);
  });
  const initial = await update((task, job) => {
    if (runnerId && task.runner?.id !== runnerId || job.workerClaimed || terminal(job)) return null;
    job.workerClaimed = true;
    job.workerPid = process.pid;
    return { task, job };
  });
  if (!initial) return;
  const { job } = initial;
  const directory = jobDirectory(context, jobId);
  const taskDirectory = path.join(context.stateRoot, "tasks", taskId);
  const writable = job.request.access.mode === "workspace-write";
  const isolatedCopy = writable && job.request.brief?.isolatedWorkspace === true;
  const cwd = isolatedCopy ? path.join(taskDirectory, "workspace") : context.worktreeRoot;
  const permissionProfile = job.request.brief?.permissionProfile;
  const previousPermissionOverride = Object.hasOwn(initial.task, "permissionProfileOverride")
    ? initial.task.permissionProfileOverride
    : initial.task.jobs.findLast(previous => previous.desktopResume?.ready)?.desktopResume.profile;
  const paths = normalizePaths(job.request.access.paths);
  const exactFile = initial.task.file && path.relative(context.worktreeRoot, initial.task.file);
  let client;
  let server;
  let baseline;
  let activeTurn = null;
  let cancelling = false;
  const awaitingTurn = new Map();
  let threadId = initial.task.threadId;
  const desktopThread = context.hostId === "antigravity" && (!threadId || initial.task.desktopThread === true);
  let confirmDesktopSettings;
  const desktopSettingsUpdated = desktopThread ? new Promise(resolve => { confirmDesktopSettings = resolve; }) : null;
  let finalTurn = null;
  let resolveCompletion;
  let updates = Promise.resolve();
  let signalTurn;
  const turnReady = new Promise(resolve => { signalTurn = resolve; });
  const inbox = createDecisionInbox({
    access: job.request.access, exactFile, executionDirectory: cwd, approvalMode: job.request.brief?.approvalMode,
    publish(pendingDecisions) {
      const turnId = activeTurn;
      updates = updates.then(() => update((_task, current) => {
        if (!terminal(current)) {
          current.pendingDecisions = pendingDecisions;
          if (turnId) { current.turnId = turnId; current.status = "running"; }
        }
      }));
      return updates;
    }
  });
  const events = [];
  const supplements = [];
  const completion = new Promise((resolve) => { resolveCompletion = resolve; });
  try {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    fs.mkdirSync(taskDirectory, { recursive: true, mode: 0o700 });
    if (isolatedCopy) {
      baseline = snapshotWorkspace(context.worktreeRoot, cwd, paths, exactFile);
      atomicJson(path.join(directory, "baseline.json"), baseline);
    }
    if (session?.client && (session.client.exitResolved || session.model !== job.request.model || session.permissionProfile !== permissionProfile)) {
      await closeSession(session);
    }
    client = session?.client ?? await connectExecutor(cwd, taskDirectory, context.hostId);
    client.setNotificationHandler((message) => {
      fs.appendFileSync(path.join(directory, "events.jsonl"), `${JSON.stringify(message)}\n`, { mode: 0o600 });
      const eventThread = message.params?.threadId;
      if (eventThread === threadId && confirmDesktopSettings && message.method === "thread/settings/updated") {
        const settings = message.params.threadSettings;
        if (settings?.cwd === context.worktreeRoot) {
          confirmDesktopSettings();
        }
      }
      // Keep late turn notifications in the raw log. The first terminal event settles this turn.
      if (finalTurn) return;
      events.push(message);
      if (eventThread !== threadId) return;
      if (message.method === "serverRequest/resolved") {
        awaitingTurn.delete(message.params.requestId);
        inbox.resolved(message.params.requestId);
      }
      if (message.method === "item/completed" && activeTurn && message.params.turnId === activeTurn) {
        const item = message.params.item;
        const summary = (item?.type === "agentMessage" && item.phase === "commentary" || item?.type === "plan") && typeof item.text === "string"
          ? item.text.slice(0, 2048)
          : item?.type === "plan" && Array.isArray(item.steps)
            ? item.steps.slice(0, 8).map(step => `${String(step.status ?? "pending").slice(0, 32)}: ${String(step.step ?? step.text ?? "").slice(0, 200)}`).join("\n") : null;
        if (summary?.trim()) updates = updates.then(() => update((_task, current) => {
          if (!terminal(current)) current.progress = { summary, version: (current.progress?.version ?? 0) + 1, turnId: activeTurn, at: new Date().toISOString() };
        }));
      }
      if (message.method === "turn/started" || message.method === "turn/completed") {
        const id = message.params.turn?.id;
        if (activeTurn && id !== activeTurn) return;
        activeTurn = id;
        signalTurn(id);
        updates = updates.then(() => update((_task, current) => {
          if (!terminal(current)) { current.turnId = id; current.status = "running"; }
        }));
        if (message.method === "turn/completed") {
          finalTurn = message.params.turn;
          inbox.close();
          resolveCompletion(finalTurn);
        }
      }
    });
    const parameters = threadParameters(cwd, job.request, threadId);
    if (threadId && !permissionProfile && previousPermissionOverride) {
      Object.assign(parameters, await nativePermissionDefaults(client, cwd));
    }
    const threadResponse = session?.response ?? await openThread(client, threadId, parameters, () => update((_task, current) => {
      if (!current.progress) current.progress = { summary: "Waiting for Codex to release the thread writer.", version: 1, turnId: null, at: new Date().toISOString() };
    }));
    if (threadId && threadResponse.thread?.id !== threadId) throw Object.assign(new Error("Executor resumed a different thread"), { code: "protocol_mismatch" });
    threadId = threadResponse.thread?.id;
    if (!threadId) throw Object.assign(new Error("Executor returned no thread ID"), { code: "protocol_mismatch" });
    if (parameters.permissions && threadResponse.activePermissionProfile?.id !== parameters.permissions) throw Object.assign(new Error("Codex did not confirm the selected permission profile"), { code: "unsupported_scope" });
    const modelMismatch = threadResponse.model && job.request.model && threadResponse.model !== job.request.model;
    await update((task) => {
      if (!modelMismatch) {
        task.threadId = threadId;
        if (desktopThread) task.desktopThread = true;
      }
      if (task.threadId === threadId) task.permissionProfileOverride = permissionProfile ?? null;
    });
    if (modelMismatch) {
      throw Object.assign(new Error("Requested model " + job.request.model + ", but Codex selected " + threadResponse.model + "."), {code:"model_mismatch"});
    }
    server = net.createServer((socket) => {
      socket.setEncoding("utf8");
      let buffer = "";
      socket.on("error", () => {});
      socket.on("data", (chunk) => {
        buffer += chunk;
        if (buffer.length > 1024 * 1024) return socket.destroy();
        if (!buffer.includes("\n")) return;
        socket.pause();
        void (async () => {
          let output;
          let request;
          try {
            request = JSON.parse(buffer.slice(0, buffer.indexOf("\n")));
            if (request.token !== job.controlToken || request.taskId !== taskId || request.jobId !== jobId) throw Object.assign(new Error("Control not available"), { code: "not_found" });
            if (finalTurn || !activeTurn || request.expectedTurnId && request.expectedTurnId !== activeTurn) throw Object.assign(new Error("Active turn changed"), { code: "turn_changed" });
            if (request.operation === "respond") {
              if (cancelling) throw Object.assign(new Error("This turn is being cancelled."), {code:"turn_changed"});
              output = await inbox.respond(request);
            } else if (request.operation === "steer") {
              const prompt = request.prompt ?? request.userText;
              const response = await client.request("turn/steer", { threadId, expectedTurnId: activeTurn,
                clientUserMessageId: request.requestId, input: [{ type: "text", text: prompt, text_elements: [] }] });
              if (response.turnId !== activeTurn) throw Object.assign(new Error("Steer receipt names another turn"), { code: "protocol_mismatch" });
              supplements.push({ requestId: request.requestId, userText: request.userText ?? prompt, ...(request.prompt !== undefined ? { prompt } : {}), turnId: activeTurn });
              output = { ok: true, controlAccepted: true, turnId: response.turnId };
            } else if (request.operation === "cancel") {
              cancelling = true;
              try { await client.request("turn/interrupt", { threadId, turnId: activeTurn }); }
              catch (error) {
                if (Number.isInteger(error.rpcCode)) {
                  cancelling = false;
                  throw Object.assign(error, {code:"interrupt_rejected"});
                }
                throw error;
              }
              output = { ok: true, controlAccepted: true, interruptionRequested: true, turnId: activeTurn };
            } else throw Object.assign(new Error("Unsupported control operation"), { code: "invalid_request" });
          } catch (error) { output = { ok: false, code: error.code ?? "outcome_unknown", message: error.message, recoverable: true }; }
          if (request?.token === job.controlToken && request.requestId) {
            await update((task, current, state) => {
              const entry = state.requests[`${ownerKey(context)}:${request.requestId}`];
              if (entry) entry.response = { ...receipt(task, current, request.requestId), ...output };
              if (request.operation === "cancel" && !terminal(current)) {
                if (output.controlAccepted) current.cancellation = "interrupt_requested";
                if (output.code === "interrupt_rejected") current.cancellation = null;
              }
            });
          }
          socket.end(`${JSON.stringify(output)}\n`);
        })().catch(() => socket.destroy());
      });
    });
    await new Promise((resolve, reject) => { server.once("error", reject); server.listen(job.controlEndpoint, resolve); });
    fs.chmodSync(job.controlEndpoint, 0o600);
    await update((_task, current) => { current.dispatchAttempted = true; current.status = "running"; });
    client.setServerRequestHandler(async message => {
      const native = message.params ?? {};
      const requestedThread = native.threadId ?? native.conversationId;
      if (requestedThread !== threadId || finalTurn) throw new Error("Native request is outside the active thread.");
      // Modern requests can identify the active turn before the turn/start receipt arrives.
      if (!activeTurn && native.turnId) {
        activeTurn = native.turnId;
        signalTurn(activeTurn);
      }
      if (!activeTurn) {
        const token = {};
        awaitingTurn.set(message.id, token);
        await turnReady;
        if (awaitingTurn.get(message.id) !== token) throw new Error("The native request was withdrawn.");
        awaitingTurn.delete(message.id);
      }
      const turnId = activeTurn;
      if (!turnId || finalTurn || cancelling || (native.turnId != null && native.turnId !== turnId)) {
        throw new Error("Native request is outside the active turn.");
      }
      const item = events.findLast(event => event.method === "item/started" && event.params?.threadId === threadId &&
        event.params.turnId === turnId && event.params.item?.id === native.itemId &&
        ["fileChange", "commandExecution"].includes(event.params.item.type))?.params.item;
      return inbox.open(message, threadId, turnId, item);
    });
    const describeDeliverable = job.phase === "alignment" && !job.request.brief.access;
    const turnRequest = client.request("turn/start", { threadId, cwd,
      ...(permissionProfile ? { permissions: permissionProfile } : {}),
      input: [{ type: "text", text: job.request.prompt ?? job.request.question ?? job.request.userText, text_elements: [] }],
      ...(describeDeliverable ? {outputSchema: planOutputSchema} : {}),
      ...(job.request.effort ? { effort: job.request.effort } : {}) });
    const response = await Promise.race([turnRequest, completion.then(() => ({ turn: finalTurn }))]);
    if (!response.turn?.id || activeTurn && response.turn.id !== activeTurn) throw Object.assign(new Error("Turn receipt does not match observed turn"), { code: "protocol_mismatch" });
    activeTurn = response.turn.id;
    signalTurn(activeTurn);
    await update((_task, current) => { if (!terminal(current)) current.turnId = activeTurn; });
    await Promise.race([completion, client.exitPromise.then(() => { throw client.exitError ?? Object.assign(new Error("Executor disconnected before a terminal event"), { code: "outcome_unknown" }); })]);
    await updates;
    if (client.exitError) throw client.exitError;
    // Save the desktop working directory once the turn ends.
    const desktopResume = desktopThread && job.phase !== "alignment"
      ? (cwd === context.worktreeRoot ? { ready: true } : await checkpointDesktopThread(client, threadId, context.worktreeRoot, desktopSettingsUpdated))
      : null;
    const differences = isolatedCopy
      ? applyWorkspace(context.worktreeRoot, cwd, baseline, paths, finalTurn.status === "completed" && !cancelling, path.join(directory, "apply-journal.json"), exactFile)
      : { changes: [], applied: [], conflicts: [], ...(writable ? { tracked: false } : {}) };
    if (cancelling && finalTurn.status === "completed" && differences.changes.length) {
      differences.applyError = { code: "writeback_cancelled", message: "Codex completed during cancellation. Its changes remain in the isolated workspace." };
    }
    const evidence = events.filter(event => event.method === "item/completed" &&
      event.params?.threadId === threadId && event.params.turnId === activeTurn).map(event => event.params.item);
    const messages = evidence.filter(item => item?.type === "agentMessage");
    const finalMessage = messages.filter(item => item.phase === "final_answer").at(-1) ?? messages.filter(item => item.phase == null).at(-1);
    const text = finalMessage?.text ?? "";
    const reply = describeDeliverable ? planningReply(text) : {output: text};
    const emptyAlignment = job.phase === "alignment" && !reply.output.trim();
    const status = finalTurn.status === "interrupted" ? "cancelled" : finalTurn.status === "completed" && !differences.conflicts.length && !differences.applyError && !emptyAlignment ? "completed" : "failed";
    const modelReroutes = events.filter(event => event.method === "model/rerouted" &&
      event.params?.threadId === threadId && event.params.turnId === activeTurn).map(event => event.params);
    const effectiveModel = modelReroutes.at(-1)?.toModel ?? threadResponse.model ?? null;
    const previousTitle = initial.task.desktopTitle;
    let desktopTitle;
    if (desktopResume?.ready && status === "completed" && effectiveModel) {
      const goal = job.request.brief.goal.replace(/\s+/gu, " ").trim();
      const title = `${effectiveModel} · ${Array.from(goal).slice(0, 90).join("")}`;
      if (title !== previousTitle) {
        try {
          const current = previousTitle ? await waitForDesktopStep(client.request("thread/read", { threadId, includeTurns: false }),
            "Codex did not return the current conversation title") : null;
          if (!previousTitle || current?.thread?.name === previousTitle) {
            await waitForDesktopStep(client.request("thread/name/set", { threadId, name: title }),
              "Codex did not confirm the updated conversation title");
            desktopTitle = title;
          }
        } catch (error) {
          desktopResume.titleError = error.message;
        }
      }
    }
    if (session) {
      if (desktopResume) session.handoff = { jobId, result: desktopResume };
      session.client = client;
      session.response = threadResponse;
      session.model = job.request.model;
      session.permissionProfile = permissionProfile;
      client.setNotificationHandler(null);
      client.setServerRequestHandler(null);
      if (status === "cancelled") await closeSession(session);
    } else {
      // A cold continuation can run as soon as we publish the terminal receipt.
      await client.close(5000);
      if (desktopResume && client.exitError) {
        desktopResume.ready = false;
        desktopResume.error ??= client.exitError.message;
      }
    }
    client = null;
    const desktopReceipt = session && desktopThread ? { ready: false, pending: true } : desktopResume;
    const result = { schemaVersion: 1, taskId, jobId, threadId, turnId: activeTurn, status,
      ...reply, evidence, phase: job.phase, brief: job.request.brief,
      ...(emptyAlignment ? { error: { code: "alignment_empty", message: "The alignment turn returned no substantive answer" } } : {}),
      differences, workflow: job.workflow, supplements, decisions: inbox.history, executorError: finalTurn.error ?? null,
      ...(desktopReceipt ? { desktopResume: desktopReceipt } : {}),
      executionConfiguration: { version: 2, cwd,
        requestedPermissionProfile: permissionProfile ?? null, profileId: threadResponse.activePermissionProfile?.id ?? null,
        requestedModel: job.request.model ?? null, threadModel: threadResponse.model ?? null,
        requestedEffort: job.request.effort ?? null,
        effectiveModel, modelReroutes,
        approvalPolicy: threadResponse.approvalPolicy ?? null,
        approvalsReviewer: threadResponse.approvalsReviewer ?? null,
        sourceWorktree: context.worktreeRoot, isolatedCopy, gitMetadata: !isolatedCopy },
      rawEventsRef: path.join(directory, "events.jsonl"), completedAt: new Date().toISOString() };
    atomicJson(path.join(directory, "result.json"), result);
    await update((task, current, state) => {
      if (desktopTitle) task.desktopTitle = desktopTitle;
      if (desktopReceipt) current.desktopResume = desktopReceipt;
      current.pendingDecisions = [];
      current.status = status;
      current.resultVersion = digest(result);
      current.completedAt = result.completedAt;
      if (status === "cancelled") current.cancellation = "confirmed_interrupted";
      if (differences.conflicts.length) current.error = { code: "scope_conflict", message: "Worktree changed; authorized differences were not applied" };
      if (differences.applyError) current.error = differences.applyError;
      if (emptyAlignment) current.error = result.error;
      task.activeJobId = null;
      task.version++;
      const key = digest(context.worktreeRoot);
      if (state.writes[key]?.token === current.writeToken) delete state.writes[key];
    });
  } catch (error) {
    inbox.close();
    signalTurn(null);
    await updates.catch(() => {});
    if (client) {
      if (session?.client === client) await closeSession(session);
      else await client.close(5000);
      client = null;
    }
    await update((task, current, state) => {
      if (terminal(current)) return;
      const rejectedBeforeTurn = [-32601, -32602].includes(error.rpcCode) && !activeTurn;
      const unknown = current.dispatchAttempted && !finalTurn && !rejectedBeforeTurn;
      const retryable = current.phase === "execution" && current.dispatchAttempted === false && !activeTurn;
      current.error = { code: unknown ? "outcome_unknown" : error.code ?? "executor_unavailable", message: error.message, recoverable: unknown || retryable };
      current.outcomeUnknown = unknown;
      current.pendingDecisions = [];
      if (!unknown) {
        const result = { schemaVersion: 1, taskId, jobId, threadId, turnId: activeTurn, status: "failed", error: current.error,
          phase: job.phase, brief: job.request.brief, completedAt: new Date().toISOString(),
          workflow: job.workflow, differences: { changes: [], applied: [], conflicts: [], ...(writable && !isolatedCopy ? { tracked: false } : {}) } };
        atomicJson(path.join(directory, "result.json"), result);
        current.status = "failed";
        current.resultVersion = digest(result);
        current.completedAt = result.completedAt;
        task.activeJobId = null;
        const key = digest(context.worktreeRoot);
        if (state.writes[key]?.token === current.writeToken) delete state.writes[key];
      }
    });
  } finally {
    inbox.close();
    signalTurn(null);
    if (server) server.close();
    try { fs.unlinkSync(job.controlEndpoint); } catch (error) { if (error.code !== "ENOENT") throw error; }
    if (client) await client.close();
  }
}

// The state file is replaced atomically. Poll its inode while idle so a retained
// process neither contends for the writer flock nor rereads unchanged history.
export async function runTaskWorker({ context, taskId, runnerId }, { idleMs = 600000, pollMs = 250 } = {}) {
  // The parent starts this process while holding the transaction that publishes
  // its runner ID. Wait for that commit before inspecting the state file directly.
  const ownsRunner = await transact(context.stateRoot, state => {
    const { runner } = ownedTask(state, context, taskId);
    return runner?.id === runnerId && runner.pid === process.pid;
  });
  if (!ownsRunner) return;
  const heartbeat = runnerHeartbeatPath(context.stateRoot, taskId, runnerId);
  fs.mkdirSync(path.dirname(heartbeat), { recursive: true, mode: 0o700 });
  fs.writeFileSync(heartbeat, "", { mode: 0o600, flag: "wx" });
  const heartbeatTimer = setInterval(() => {
    const now = new Date();
    try { fs.utimesSync(heartbeat, now, now); }
    catch { clearInterval(heartbeatTimer); }
  }, 2000).unref();
  const session = {};
  const statePath = path.join(context.stateRoot, "state.json");
  let stamp;
  let task;
  let completedJobId;
  let idleSince = Date.now();
  async function release({ exit = false } = {}) {
    await closeSession(session);
    return transact(context.stateRoot, state => {
      const current = ownedTask(state, context, taskId);
      if (current.runner?.id !== runnerId) return false;
      if (session.handoff) current.desktopHandoff = session.handoff;
      if (!exit && current.activeJobId && current.activeJobId !== completedJobId) {
        current.runner.releaseRequested = false;
        return true;
      }
      delete current.runner;
      return false;
    });
  }
  let released = false;
  try {
    while (true) {
      const stat = fs.statSync(statePath, { throwIfNoEntry: false });
      if (!stat) break;
      const revision = `${stat.ino}:${stat.mtimeMs}`;
      if (stamp !== revision) {
        task = ownedTask(readState(context.stateRoot), context, taskId);
        stamp = revision;
      }
      if (task.runner?.id !== runnerId) break;
      const jobId = task.activeJobId;
      if (task.runner.releaseRequested || jobId && jobId === completedJobId || !jobId && Date.now() - idleSince >= idleMs) {
        if (!await release()) { released = true; break; }
        idleSince = Date.now();
        stamp = null;
      } else if (jobId) {
        await runWorker({ context, taskId, jobId, runnerId }, session);
        completedJobId = jobId;
        idleSince = Date.now();
        stamp = null;
      } else {
        await delay(pollMs);
      }
    }
  } finally {
    try {
      if (!released) {
        if (fs.existsSync(statePath)) await release({ exit: true });
        else await closeSession(session);
      }
    } finally {
      clearInterval(heartbeatTimer);
      fs.rmSync(heartbeat, { force: true });
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const invocation = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
  const run = invocation.runnerId ? runTaskWorker : runWorker;
  run(invocation).catch((error) => { process.stderr.write(`${error.message}\n`); process.exitCode = 1; });
}
