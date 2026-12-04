import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { alive, atomicJson, digest, jobDirectory, liveRunner, ownedTask, ownerKey, readState, receipt, selectedJob, terminal, transact } from "./store.mjs";
import { acceptAlignment, executionRequest, fail, nonempty, normalizeBrief, prepareAlignment, prepareFollowup, readResult, readReviewHistory, recordAssessment, stable, taskFromPrompt } from "./alignment.mjs";

import { matchingTasks, resolveSelectedRequest, selectionOf } from "./selection.mjs";
import { bindTaskPreferences, preferencesOperation } from "./preferences.mjs";

const launches = new Set(["align", "start", "continue", "followup"]);
const mutations = new Set([...launches, "accept-alignment", "steer", "cancel", "respond", "ack", "assess"]);
function validate(request, selection, promptBased) {
  if (!request || typeof request !== "object" || Array.isArray(request)) fail("invalid_request", "Expected an operation object");
  if (request.schemaVersion !== undefined && request.schemaVersion !== 1) fail("unsupported_schema", "Expected schemaVersion 1");
  if (![...mutations, "list", "status", "wait", "result", "preferences", "configure"].includes(request.operation)) fail("unsupported_operation", "Unknown operation");
  if ((mutations.has(request.operation) || request.operation === "configure") && (typeof request.requestId !== "string" || !request.requestId || request.requestId.length > 256)) fail("invalid_request", "A bounded requestId is required");
  if (request.operation === "wait" && request.afterProgressVersion !== undefined &&
      (!Number.isSafeInteger(request.afterProgressVersion) || request.afterProgressVersion < 0)) {
    fail("invalid_request", "afterProgressVersion must be a nonnegative integer");
  }
  if (request.operation === "respond") {
    if (!nonempty(request.expectedTurnId) || !nonempty(request.decisionId) || !["approve", "decline", "cancel"].includes(request.decision)) {
      fail("invalid_request", "Respond with the pending decisionId, expectedTurnId and a decision.");
    }
    const fields = ["operation", "schemaVersion", "requestId", "taskId", "jobId", "directory", "file", "expectedTurnId", "decisionId", "decision", "answers", "content", "source"];
    if (Object.keys(request).some(key => !fields.includes(key)) || (request.source !== undefined && !["host", "user"].includes(request.source))) {
      fail("invalid_request", "Use only the fields of a response to the current native request.");
    }
  }
  if (request.prompt !== undefined && !nonempty(request.prompt)) fail("invalid_request", "Provide a nonempty task prompt.");
  if (request.operation === "steer" && !nonempty(request.prompt ?? request.userText)) fail("invalid_request", "A steer prompt is required.");
  if (request.operation === "align") {
    if (request.questionKind !== undefined && !["correction", "challenge"].includes(request.questionKind)) fail("invalid_request", "questionKind must be correction or challenge");
    if (request.brief !== undefined || (!request.taskId && !selection)) {
      normalizeBrief(request.brief);
      if (!nonempty(request.userText) || (!selection && !promptBased && !nonempty(request.workflowSha256))) fail("invalid_request", "The first alignment round requires userText and workflowSha256");
    } else if (!nonempty(request.prompt ?? request.question)) fail("invalid_request", "An alignment follow-up prompt is required.");
  }
  if (["align", "followup"].includes(request.operation) && request.access !== undefined && (request.access.mode !== "read-only" || Object.keys(request.access).some(key => key !== "mode"))) fail("unsupported_scope", "Alignment and evidence follow-up are read-only");
  if (request.operation === "accept-alignment" && !nonempty(request.assessment)) fail("invalid_request", "A nonempty host assessment is required");
  if (request.operation === "followup" && !nonempty(request.prompt ?? request.question)) fail("invalid_request", "A follow-up prompt is required.");
  if (launches.has(request.operation) && !new Set(["darwin", "linux"]).has(process.platform)) fail("runtime_dependency_unavailable", "Delegation requires the plugin's POSIX state locking and control socket.");
  if (request.operation === "steer" && typeof request.expectedTurnId !== "string") fail("invalid_request", "expectedTurnId is required");
}
function requireJob(task, request) {
  if (!request.jobId && ["wait", "result", "steer", "cancel", "respond", "ack", "assess", "accept-alignment", "followup"].includes(request.operation)) fail("invalid_request", "jobId is required");
  return selectedJob(task, request.jobId);
}
function reconcile(task, job, state, context) {
  if (!terminal(job) && job.workerClaimed && !alive(job.workerPid)) {
    const file = path.join(jobDirectory(context, job.jobId), "result.json");
    if (fs.existsSync(file)) {
      const result = JSON.parse(fs.readFileSync(file, "utf8"));
      if (result.taskId === task.taskId && result.jobId === job.jobId && terminal(result) && result.workflow?.sha256 === job.workflow.sha256) {
        job.status = result.status;
        job.resultVersion = digest(result);
        job.completedAt = result.completedAt ?? null;
        job.outcomeUnknown = false;
        if (result.desktopResume) job.desktopResume = result.desktopResume;
        job.error = result.error ?? (result.differences?.conflicts?.length ? { code: "scope_conflict", message: "Worktree changed; differences were not applied" } : result.differences?.applyError ?? null);
        if (task.activeJobId === job.jobId) task.activeJobId = null;
        const key = digest(context.worktreeRoot);
        if (state.writes[key]?.token === job.writeToken) delete state.writes[key];
        return;
      }
    }
  }
  const assignedRunnerLost = !job.workerClaimed && job.status === "queued" && job.workerRunnerId &&
    (task.runner?.id !== job.workerRunnerId || !liveRunner(context.stateRoot, task));
  if (!terminal(job) && job.dispatchAttempted === false && (assignedRunnerLost || job.workerClaimed && !alive(job.workerPid))) {
    job.error = { code: "worker_lost_before_dispatch", message: "Worker stopped before turn dispatch; no turn was started", recoverable: job.phase === "execution" };
    const result = { schemaVersion: 1, taskId: task.taskId, jobId: job.jobId, threadId: task.threadId, turnId: null,
      status: "failed", error: job.error, phase: job.phase, brief: job.request.brief, workflow: job.workflow,
      differences: { changes: [], applied: [], conflicts: [] }, completedAt: new Date().toISOString() };
    const directory = jobDirectory(context, job.jobId);
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    atomicJson(path.join(directory, "result.json"), result);
    job.status = "failed";
    job.resultVersion = digest(result);
    job.completedAt = result.completedAt;
    job.outcomeUnknown = false;
    if (task.activeJobId === job.jobId) task.activeJobId = null;
    task.version++;
    const key = digest(context.worktreeRoot);
    if (state.writes[key]?.token === job.writeToken) delete state.writes[key];
    return;
  }
  if (!terminal(job) && job.workerClaimed && !alive(job.workerPid)) {
    job.outcomeUnknown = true;
    job.error = { code: "outcome_unknown", message: "Worker connection lost; the original turn may still be active", recoverable: true };
  }
}
async function launch(context, taskId, jobId) {
  await transact(context.stateRoot, (state) => {
    const task = ownedTask(state, context, taskId);
    const job = selectedJob(task, jobId);
    reconcile(task, job, state, context);
    const retainThread = context.hostId === "antigravity";
    if (job.workerClaimed || terminal(job) || !retainThread && alive(job.workerPid)) return;
    if (retainThread && liveRunner(context.stateRoot, task)) {
      job.workerPid = task.runner.pid;
      job.workerRunnerId = task.runner.id;
      return;
    }
    const runnerId = retainThread ? crypto.randomUUID() : null;
    const directory = jobDirectory(context, jobId);
    const descriptor = path.join(directory, "invocation.json");
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    atomicJson(descriptor, { context, taskId, jobId, runnerId });
    const log = fs.openSync(path.join(directory, "worker.log"), "a", 0o600);
    try {
      const child = spawn(process.execPath, [fileURLToPath(new URL("./worker.mjs", import.meta.url)), descriptor], {
        cwd: context.worktreeRoot, detached: true, stdio: ["ignore", log, log],
        env: process.env
      });
      child.on("error", () => {});
      child.unref();
      job.workerPid = child.pid ?? null;
      if (runnerId && child.pid) {
        task.runner = { id: runnerId, pid: child.pid, startedAt: Date.now() };
        job.workerRunnerId = runnerId;
      }
    } finally { fs.closeSync(log); }
  });
}
async function waitForDesktopHandoff(context, response) {
  const deadline = Date.now() + 12000;
  do {
    const task = ownedTask(readState(context.stateRoot), context, response.taskId);
    const job = selectedJob(task, response.jobId);
    const runnerAvailable = liveRunner(context.stateRoot, task);
    if (task.activeJobId || !runnerAvailable) {
      const {desktopResume} = receipt(task, job);
      if (!task.activeJobId && desktopResume?.pending && !runnerAvailable) {
        return { ...response, desktopResume: { ready: false, error: "The task worker stopped without confirming Desktop handoff." } };
      }
      return { ...response, ...(desktopResume ? { desktopResume } : {}) };
    }
    await delay(180);
  } while (Date.now() < deadline);
  return response;
}
async function control(job, payload) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(job.controlEndpoint);
    let buffer = "";
    const timeout = setTimeout(() => { socket.destroy(); reject(Object.assign(new Error("Control receipt unavailable"), { code: "outcome_unknown" })); }, 5000);
    socket.setEncoding("utf8");
    socket.on("connect", () => socket.write(`${JSON.stringify({ ...payload, token: job.controlToken })}\n`));
    socket.on("data", (chunk) => {
      buffer += chunk;
      if (buffer.includes("\n")) {
        clearTimeout(timeout);
        socket.destroy();
        try { resolve(JSON.parse(buffer.slice(0, buffer.indexOf("\n")))); } catch { reject(Object.assign(new Error("Malformed control receipt"), { code: "outcome_unknown" })); }
      }
    });
    socket.on("error", () => { clearTimeout(timeout); reject(Object.assign(new Error("Original worker connection is unavailable"), { code: "outcome_unknown" })); });
    socket.on("end", () => { clearTimeout(timeout); if (!buffer.includes("\n")) reject(Object.assign(new Error("Control connection closed without a receipt"), { code: "outcome_unknown" })); });
  });
}
async function inspect(request, context, selection) {
  return transact(context.stateRoot, (state) => {
    if (request.operation === "list") return { schemaVersion: 1, ok: true, requestId: request.requestId ?? null,
      tasks: matchingTasks(state, context, selection).map((task) => receipt(task, task.jobs.at(-1))) };
    request = resolveSelectedRequest(request, state, context, selection);
    const task = ownedTask(state, context, request.taskId);
    const job = requireJob(task, request);
    reconcile(task, job, state, context);
    const result = receipt(task, job, request.requestId);
    if (request.operation === "result") {
      if (!terminal(job)) return { ...result, result: null };
      const file = path.join(jobDirectory(context, job.jobId), "result.json");
      result.result = readResult(context, task, job);
      result.rawResultRef = file;
      const reviewHistory = readReviewHistory(context, task, job, request, result.result);
      if (reviewHistory !== undefined) result.reviewHistory = reviewHistory;
    }
    return result;
  });
}
async function mutate(request, context, selection, promptBased) {
  let launchJob;
  let sendControl;
  const response = await transact(context.stateRoot, (state) => {
    const key = `${ownerKey(context)}:${request.requestId}`;
    const sha256 = digest(stable(request));
    const existing = state.requests[key];
    if (existing) {
      if (existing.sha256 !== sha256) fail("request_conflict", "requestId was already used with different input");
      if (existing.response) {
        if (request.operation === "assess" || request.operation === "ack" && request.delivery === "delivered") {
          const task = ownedTask(state, context, existing.response.taskId);
          const latest = task.jobs.at(-1);
          if (task.activeJobId || latest?.jobId !== existing.response.jobId || latest.assessment?.assessmentVersion !== existing.response.assessment?.assessmentVersion) {
            fail("result_changed", "A later turn or assessment replaced this answer");
          }
        }
        return existing.response;
      }
      const task = ownedTask(state, context, existing.taskId);
      const job = selectedJob(task, existing.jobId);
      if (launches.has(request.operation)) {
        reconcile(task, job, state, context);
        launchJob = [task.taskId, job.jobId];
        return receipt(task, job, request.requestId);
      }
      return { ...receipt(task, job, request.requestId), ok: false, code: "outcome_unknown", recoverable: true, message: "The original control request has no durable receipt; it will not be replayed" };
    }
    if (!selection && request.taskId && (promptBased || ["start", "continue"].includes(request.operation))) {
      const task = ownedTask(state, context, request.taskId);
      selection = selectionOf(task) ?? {kind: "directory", path: task.worktreeRoot};
    }
    request = resolveSelectedRequest(request, state, context, selection);
    if (launches.has(request.operation)) {
      let task;
      if (request.operation === "align" && !request.taskId) {
        const taskId = `task-${crypto.randomUUID()}`;
        task = { taskId, owner: ownerKey(context), hostId: context.hostId, conversationId: context.conversationId,
          worktreeRoot: context.worktreeRoot, ...(selection ? { [selection.kind]: selection.path } : { directory: context.worktreeRoot }), threadId: null, activeJobId: null, jobs: [], version: 0 };
      } else {
        if (["start", "continue"].includes(request.operation) && !request.taskId) fail("alignment_required", "taskId and an accepted alignmentVersion are required");
        task = ownedTask(state, context, request.taskId);
        if (["start", "continue"].includes(request.operation) && !request.alignmentVersion) fail("alignment_required", "An accepted alignmentVersion is required");
        if (task.activeJobId) reconcile(task, selectedJob(task, task.activeJobId), state, context);
        if (task.activeJobId) fail("busy", "This task already has an active or unknown turn");
      }
      let workflow;
      if (request.operation !== "followup") {
        const currentRound = selection && request.brief === undefined && request.workflowSha256 === undefined && task.jobs.at(-1);
        workflow = currentRound ? currentRound.workflow : (context.loadWorkflow?.() ?? context.workflow);
        if (request.workflowSha256 !== undefined && request.workflowSha256 !== workflow?.sha256) fail("workflow_changed", "Preview the current workflow before dispatch.");
        if (selection && request.operation === "align" && request.workflowSha256 === undefined) request.workflowSha256 = workflow.sha256;
      }
      let effective;
      let phase;
      if (request.operation === "align") {
        if (request.brief !== undefined) request = {...request, brief: bindTaskPreferences(state, context, task, request.brief)};
        if (task.file && request.brief !== undefined) {
          const stat = fs.lstatSync(task.file, { throwIfNoEntry: false });
          if (!stat?.isFile()) fail("not_found", "The selected file does not exist as a regular file.");
        }
        if (!selection && request.brief !== undefined && request.taskId && (task.file || task.directory)) {
          request = resolveSelectedRequest(request, state, context, selectionOf(task));
        }
        effective = prepareAlignment(request, task, workflow, context);
        effective.approvalMode = effective.brief.approvalMode;
        phase = "alignment";
      } else if (request.operation === "followup") {
        ({ effective, workflow } = prepareFollowup(request, task, context));
        phase = "followup";
      } else {
        effective = executionRequest(request, task, workflow);
        phase = "execution";
      }
      if (task.jobs.length && !task.threadId && effective.roundKind !== "restatement") fail("thread_unavailable", "The previous execution did not establish a resumable thread");
      if (!fs.statSync(context.worktreeRoot, { throwIfNoEntry: false })?.isDirectory()) {
        fail("workspace_unavailable", "The working directory is unavailable. Saved results remain accessible; restore the directory before starting another turn.");
      }
      const worktreeKey = digest(context.worktreeRoot);
      if (effective.access.mode === "workspace-write" && state.writes[worktreeKey]) {
        const reservation = state.writes[worktreeKey];
        const ownerTask = state.tasks[reservation.taskId];
        const ownerJob = ownerTask?.jobs.find(entry => entry.jobId === reservation.jobId);
        if (ownerTask?.worktreeRoot === context.worktreeRoot && ownerJob?.writeToken === reservation.token) reconcile(ownerTask, ownerJob, state, context);
      }
      if (effective.access.mode === "workspace-write" && state.writes[worktreeKey]) fail("busy", "Another plugin write execution owns this worktree");
      const jobId = `job-${crypto.randomUUID()}`;
      const job = { jobId, request: effective, phase, roundKind: effective.roundKind ?? null, alignmentGeneration: task.alignment.generation, workflow, status: "queued", createdAt: new Date().toISOString(),
        turnId: null, workerPid: null, workerClaimed: false, dispatchAttempted: false,
        writeToken: effective.access.mode === "workspace-write" ? crypto.randomUUID() : null,
        controlToken: crypto.randomUUID(), controlEndpoint: path.join(os.tmpdir(), `cpa-${digest(context.stateRoot).slice(0, 10)}-${jobId.slice(4, 20)}.sock`) };
      if (phase === "execution") task.alignment.executionJobId = jobId;
      task.jobs.push(job);
      task.activeJobId = jobId;
      task.version++;
      state.tasks[task.taskId] = task;
      if (job.writeToken) state.writes[worktreeKey] = { taskId: task.taskId, jobId, token: job.writeToken };
      state.requests[key] = { sha256, taskId: task.taskId, jobId };
      launchJob = [task.taskId, jobId];
      return receipt(task, job, request.requestId);
    }
    const task = ownedTask(state, context, request.taskId);
    if (request.operation === "steer" && Object.entries(request).some(([key, value]) => value !== undefined && !["schemaVersion", "operation", "requestId", "taskId", "jobId", "userText", "prompt", "expectedTurnId"].includes(key))) fail("unsupported_scope", "steer cannot change task parameters or permissions");
    const job = requireJob(task, request);
    reconcile(task, job, state, context);
    if (request.operation === "accept-alignment") {
      acceptAlignment(request, task, job, context);
      const result = receipt(task, job, request.requestId);
      state.requests[key] = { sha256, response: result };
      return result;
    }
    if (request.operation === "assess" || request.operation === "ack") {
      recordAssessment(request, task, job, context);
      if (request.operation === "ack" && request.delivery === "delivered" && task.runner) {
        task.runner.releaseRequested = true;
      }
      const result = receipt(task, job, request.requestId);
      state.requests[key] = { sha256, response: result };
      return result;
    }
    if (terminal(job)) {
      const result = { ...receipt(task, job, request.requestId), controlAccepted: false };
      state.requests[key] = { sha256, response: result };
      return result;
    }
    if (!job.turnId || task.activeJobId !== job.jobId || job.outcomeUnknown) fail("outcome_unknown", "No confirmed active connection is available");
    if ((request.expectedTurnId && request.expectedTurnId !== job.turnId) || (request.operation === "steer" && request.expectedTurnId !== job.turnId)) fail("turn_changed", "The requested turn is no longer active");
    if (request.operation === "cancel" && job.cancellation) fail("busy", "An interrupt request is already in progress.");
    if (request.operation === "respond" && job.cancellation) fail("turn_changed", "This turn is being cancelled.");
    if (request.operation === "respond" && !job.pendingDecisions?.some(entry => entry.decisionId === request.decisionId && entry.turnId === request.expectedTurnId)) {
      fail("decision_changed", "This native request is no longer pending.");
    }
    state.requests[key] = { sha256, taskId: task.taskId, jobId: job.jobId, sent: true };
    if (request.operation === "cancel") job.cancellation = "requested";
    sendControl = { ...job };
    return receipt(task, job, request.requestId);
  });
  if (launchJob) await launch(context, ...launchJob);
  if (sendControl) {
    let result;
    try { result = await control(sendControl, request); }
    catch (error) { return { ...response, ok: false, code: error.code ?? "outcome_unknown", recoverable: true, message: error.message }; }
    return transact(context.stateRoot, (state) => {
      const task = ownedTask(state, context, request.taskId);
      const job = selectedJob(task, request.jobId);
      const output = { ...receipt(task, job, request.requestId), ...result };
      state.requests[`${ownerKey(context)}:${request.requestId}`].response = output;
      return output;
    });
  }
  if (request.operation === "ack" && request.delivery === "delivered" && context.hostId === "antigravity" && response.desktopResume?.pending) {
    return waitForDesktopHandoff(context, response);
  }
  return response;
}

export async function executeOperation(request, context) {
  try {
    const promptBased = request?.operation === "align" && request.prompt !== undefined;
    if (promptBased && !request.taskId && !request.jobId && request.file === undefined && request.directory === undefined) {
      request = {...request, directory: context.worktreeRoot};
    }
    request = taskFromPrompt(request);
    const selection = request && selectionOf(request);
    validate(request, selection, promptBased);
    if (["preferences", "configure"].includes(request.operation)) return await preferencesOperation(request, context);
    let response = mutations.has(request.operation) ? await mutate(request, context, selection, promptBased) : await inspect(request, context, selection);
    const foreground = launches.has(request.operation) && request.background !== true && request.execution !== "background";
    if (request.operation === "wait" || foreground && response.ok) {
      const timeoutMs = Math.max(0, Math.min(request.timeoutMs ?? 30000, 60000));
      const deadline = request.deadlineMs === undefined ? Date.now() + timeoutMs : Math.min(Number(request.deadlineMs), Date.now() + 60000);
      do {
        response = await inspect({ ...request, operation: "status", taskId: response.taskId, jobId: response.jobId }, context, selection);
        if (terminal(response) || response.outcomeUnknown || response.pendingDecisions.length) return response;
        if (request.operation === "wait" && response.progress?.version > request.afterProgressVersion) return response;
        if (Date.now() >= deadline) break;
        await new Promise((resolve) => setTimeout(resolve, 30));
      } while (Date.now() <= deadline);
      return { ...response, waitTimedOut: true };
    }
    return response;
  } catch (error) {
    return { schemaVersion: 1, ok: false, requestId: request?.requestId ?? null, code: error.code ?? "runtime_error",
      message: error.message, ...(error.choices ? {choices: error.choices} : {}), recoverable: ["busy", "outcome_unknown", "scope_conflict"].includes(error.code) };
  }
}
