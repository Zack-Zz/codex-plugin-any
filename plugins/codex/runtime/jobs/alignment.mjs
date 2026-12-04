import fs from "node:fs";
import crypto from "node:crypto";
import path from "node:path";
import { digest, jobDirectory, selectedJob, terminal } from "./store.mjs";
import { normalizePaths } from "../codex/isolation.mjs";

export const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };
export const nonempty = (value) => typeof value === "string" && Boolean(value.trim());
export const stable = (value) => value && typeof value === "object" ? Array.isArray(value) ? value.map(stable) : Object.fromEntries(Object.keys(value).sort().map((key) => [key, stable(value[key])])) : value;
export const same = (left, right) => JSON.stringify(stable(left)) === JSON.stringify(stable(right));
export const writerConflict = (error, threadId) => Boolean(threadId) && error?.message === `thread ${threadId} already has an active writer`;

export function canRetryExecution(task, job) {
  return job?.phase === "execution" && job.status === "failed" && job.dispatchAttempted === false && !job.turnId &&
    !job.outcomeUnknown && job.alignmentGeneration === task.alignment?.generation &&
    (job.error?.recoverable === true || job.error?.code === "worker_lost_before_dispatch" ||
      job.error?.code === "executor_unavailable" && writerConflict(job.error, task.threadId));
}
export function normalizeAccess(access) {
  if (!access || !["read-only", "workspace-write"].includes(access.mode) || Object.keys(access).some(key => !["mode", "paths"].includes(key))) fail("invalid_request", "access requires a supported mode and optional paths");
  return { mode: access.mode, paths: [...new Set(normalizePaths(access.paths))].sort() };
}
const reportKinds = new Set(["review", "adversarial-review", "investigation", "research", "answer"]);

export function taskFromPrompt(request) {
  if (request?.operation !== "align" || (request.prompt === undefined && request.brief === undefined)) return request;
  const {prompt, kind, ...rest} = request;
  if (prompt !== undefined && !nonempty(prompt)) fail("invalid_request", "Provide a nonempty task prompt.");
  if ((rest.taskId || rest.jobId) && rest.brief === undefined) return request;
  if (rest.brief !== undefined && (!rest.brief || typeof rest.brief !== "object" || Array.isArray(rest.brief))) fail("invalid_request", "brief must be an object");
  const brief = {...rest.brief};
  brief.goal ??= prompt;
  if (kind !== undefined) {
    if (!nonempty(kind) || (brief.kind !== undefined && brief.kind !== kind)) fail("invalid_request", "Specify a consistent task kind.");
    brief.kind = kind;
  }
  brief.acceptance ??= [brief.goal];
  return {...rest, ...(prompt !== undefined ? {prompt} : {}), userText: rest.userText ?? brief.goal, brief};
}

export function normalizeBrief(brief) {
  if (!brief || typeof brief !== "object" || Array.isArray(brief) || !nonempty(brief.goal) || !Array.isArray(brief.acceptance) || !brief.acceptance.length || brief.acceptance.some(value => !nonempty(value))) fail("invalid_request", "The task needs a goal and nonempty acceptance criteria.");
  if (new Set(brief.acceptance).size !== brief.acceptance.length) fail("invalid_request", "Acceptance criteria must be distinct");
  const result = {...brief};
  if (brief.isolatedWorkspace !== undefined && typeof brief.isolatedWorkspace !== "boolean") fail("invalid_request", "isolatedWorkspace must be a boolean.");
  if (brief.permissionProfile !== undefined && (!nonempty(brief.permissionProfile) || brief.permissionProfile !== brief.permissionProfile.trim() || brief.permissionProfile.length > 256)) {
    fail("invalid_request", "permissionProfile must be the name of a Codex permission profile.");
  }
  if (brief.paths !== undefined) result.paths = normalizeAccess({mode:"workspace-write", paths:brief.paths}).paths;
  if (brief.access !== undefined || reportKinds.has(brief.kind)) {
    const access = brief.access ?? {mode: "read-only"};
    result.access = normalizeAccess({...access, paths: access.paths ?? result.paths});
    if (result.paths && access.paths !== undefined && !same(result.paths, result.access.paths)) fail("invalid_request", "Supply one consistent list of task paths.");
    if (reportKinds.has(brief.kind) && result.access.mode !== "read-only") fail("unsupported_scope", "An inspection task cannot change files.");
  }
  return result;
}
export function readResult(context, task, job) {
  let result;
  try { result = JSON.parse(fs.readFileSync(path.join(jobDirectory(context, job.jobId), "result.json"), "utf8")); }
  catch { fail("result_changed", "The persisted result is unavailable"); }
  if (result.taskId !== task.taskId || result.jobId !== job.jobId || digest(result) !== job.resultVersion) fail("result_changed", "The persisted result no longer matches resultVersion");
  return result;
}
export function requireResultVersion(task, job, request) {
  if (!request.jobId || request.jobId !== job.jobId || request.resultVersion !== job.resultVersion || !job.resultVersion) fail("result_changed", "Reference the current jobId and resultVersion");
  if (task.activeJobId) fail("busy", "Wait for the active turn to finish");
}
export function successfulAlignment(context, task, job) {
  if (job.phase !== "alignment" || job.alignmentGeneration !== task.alignment?.generation || job.status !== "completed" || job.outcomeUnknown) return false;
  const result = readResult(context, task, job);
  return nonempty(result.output) && result.status === "completed" && !result.differences?.changes?.length && !result.differences?.applied?.length;
}
export function executionRequest(request, task, workflow) {
  const alignment = task.alignment;
  const execution = alignment?.executionJobId && task.jobs.find(job => job.jobId === alignment.executionJobId);
  if (!alignment?.accepted || alignment.executionJobId && !canRetryExecution(task, execution) || request.alignmentVersion !== alignment.version || alignment.workflowSha256 !== workflow.sha256) fail("alignment_required", "Complete and accept two alignment rounds for this execution");
  const allowed = new Set(["schemaVersion", "operation", "requestId", "taskId", "alignmentVersion", "userText", "prompt", "access", "workflowSha256", "background", "execution", "timeoutMs", "deadlineMs"]);
  if (Object.keys(request).some(key => !allowed.has(key))) fail("alignment_required", "Execution parameters must come from the accepted brief; align again to change them");
  if (request.userText !== undefined && request.userText !== alignment.userText) fail("alignment_required", "userText must match the accepted user request exactly");
  const access = alignment.executionAccess ?? alignment.brief.access;
  if (request.access !== undefined && !same(normalizeAccess(request.access), access)) fail("alignment_required", "access must match the accepted brief");
  const brief = { ...alignment.brief, access };
  if (!brief.kind && alignment.deliverable === "review") brief.kind = "review";
  return { ...brief, ...request, prompt: request.prompt ?? alignment.userText, userText: alignment.userText, access, brief, phase: "execution" };
}
export function validateDeliveryReview(review, brief) {
  if (!review || !nonempty(review.answer) || !Array.isArray(review.checks)) fail("invalid_request", "Delivered results require review.answer and review.checks");
  const criteria = brief?.acceptance ?? [];
  if (!criteria.length || review.checks.length !== criteria.length || new Set(review.checks.map(check => check?.criterion)).size !== criteria.length || review.checks.some(check => !criteria.includes(check?.criterion) || !["met", "unmet", "unverified"].includes(check.status) || !nonempty(check.evidence))) fail("invalid_request", "Each original acceptance criterion requires a status and explicit evidence");
  return review;
}

export function prepareAlignment(request, task, workflow, context) {
  const phase = "alignment";
  const proposed = request.brief === undefined ? task.alignment?.brief : normalizeBrief(request.brief);
  const userText = request.userText ?? task.alignment?.userText;
  const retry = request.brief !== undefined && ["failed", "cancelled"].includes(task.jobs.at(-1)?.status);
  const changed = !task.alignment || !same(proposed, task.alignment.brief) || userText !== task.alignment.userText || workflow.sha256 !== task.alignment.workflowSha256 || Boolean(task.alignment.executionJobId) || retry;
  let previous;
  if (!changed) {
    previous = selectedJob(task, request.jobId);
    requireResultVersion(task, previous, request);
    if (previous !== task.jobs.at(-1) || !successfulAlignment(context, task, previous)) fail("alignment_required", "Continue from the latest successful alignment response");
    if (!nonempty(request.prompt ?? request.question)) fail("invalid_request", "Provide a prompt for the next alignment round.");
  } else {
    if (!proposed || !nonempty(userText) || request.brief === undefined || request.workflowSha256 !== workflow.sha256) fail("alignment_required", "Restart alignment with the user request, brief and current workflowSha256");
    task.alignment = { generation: crypto.randomUUID(), brief: proposed, userText, workflowSha256: workflow.sha256, accepted: false, version: null, executionJobId: null };
  }
  task.alignment.accepted = false;
  delete task.alignment.executionAccess;
  delete task.alignment.deliverable;
  task.alignment.version = null;
  const round = task.jobs.filter(job => job.phase === "alignment" && job.alignmentGeneration === task.alignment.generation).length + 1;
  return { operation: request.operation, requestId: request.requestId, userText, brief: proposed, model: proposed.model, effort: proposed.effort,
    prompt: request.prompt ?? (changed ? userText : request.question),
    access: { mode: "read-only" }, phase, round, roundKind: changed ? "restatement" : request.questionKind ?? "challenge", question: request.question,
    ...(previous ? { previous: { jobId: previous.jobId, resultVersion: previous.resultVersion, output: readResult(context, task, previous).output } } : {}) };
}

function executionChain(task, execution, through = task.jobs.at(-1)) {
  const start = task.jobs.indexOf(execution);
  const end = task.jobs.indexOf(through);
  const chain = start < 0 || end < start ? [] : task.jobs.slice(start, end + 1);
  if (!chain.length || chain[0].phase !== "execution" || chain.some((job, offset) =>
    job.alignmentGeneration !== execution.alignmentGeneration || offset > 0 && job.phase !== "followup")) {
    fail("alignment_required", "Evidence must belong to the same execution and alignment");
  }
  return chain;
}
function currentExecutionChain(task) {
  const execution = task.jobs.find(job => job.jobId === task.alignment?.executionJobId);
  if (!execution || execution.alignmentGeneration !== task.alignment?.generation) fail("alignment_required", "Evidence must belong to the current execution and alignment");
  return executionChain(task, execution);
}

export function readReviewHistory(context, task, selected, request, selectedResult) {
  if (!["execution", "followup"].includes(selected.phase) ||
      request.includeReviewHistory !== true && !["review", "adversarial-review"].includes(selected.request.brief?.kind)) return undefined;
  const index = task.jobs.indexOf(selected);
  const execution = task.jobs.slice(0, index + 1).findLast(job => job.phase === "execution");
  return executionChain(task, execution, selected).map(job => {
    const result = job === selected ? selectedResult : readResult(context, task, job);
    return { jobId: job.jobId, phase: job.phase, status: result.status, question: job.request.question ?? null, output: result.output ?? "" };
  });
}

export function prepareFollowup(request, task, context) {
  const previous = selectedJob(task, request.jobId);
  requireResultVersion(task, previous, request);
  const chain = currentExecutionChain(task);
  const latest = chain.at(-1);
  const successful = chain.findLast(job => job.status === "completed" && !job.outcomeUnknown);
  const retryable = job => job.phase === "followup" && job.request.access.mode === "read-only" && ["failed", "cancelled"].includes(job.status) && !job.outcomeUnknown;
  const retry = retryable(latest) && (previous === latest || previous === successful && chain.slice(chain.indexOf(previous) + 1).every(retryable));
  if (!retry && (previous !== latest || previous !== successful)) fail("alignment_required", "Reference the latest completed evidence, or retry a failed read-only follow-up from its result or the last successful evidence");
  const priorResult = readResult(context, task, previous);
  const workflow = previous.workflow;
  const phase = "followup";
  const effective = { operation: request.operation, requestId: request.requestId, userText: previous.request.userText, model: previous.request.brief?.model, effort: previous.request.brief?.effort,
    brief: previous.request.brief, access: { mode: "read-only" }, phase, question: request.question ?? request.prompt, prompt: request.prompt ?? request.question,
    previous: { jobId: previous.jobId, resultVersion: previous.resultVersion, output: priorResult.output } };
  if (Object.keys(request).some(key => !["schemaVersion", "operation", "requestId", "taskId", "jobId", "resultVersion", "question", "prompt", "access", "background", "execution", "timeoutMs", "deadlineMs"].includes(key))) fail("alignment_required", "Follow-up may only ask for evidence about the completed task");
  return { effective, workflow };
}

export function acceptAlignment(request, task, job, context) {
  requireResultVersion(task, job, request);
  const rounds = task.jobs.filter(candidate => successfulAlignment(context, task, candidate));
  const requiredRounds = Math.max(2, job.workflow.alignmentRounds ?? 2);
  if (!Number.isInteger(requiredRounds)) fail("invalid_request", "Workflow alignmentRounds must be an integer");
  if (job !== task.jobs.at(-1) || !rounds.includes(job) || rounds.length < requiredRounds || job.roundKind !== "challenge" || task.alignment.executionJobId) fail("alignment_required", `Accept the latest challenge response after at least ${requiredRounds} successful alignment rounds`);
  if (!task.alignment.brief.access) {
    const {plan} = readResult(context, task, job);
    if (!plan) fail("alignment_required", "Ask Codex to clarify the requested deliverable and affected files in this thread.");
    const brief = task.alignment.brief;
    const target = path.relative(task.worktreeRoot, task.file ?? task.directory ?? task.worktreeRoot) || ".";
    const limits = brief.paths ?? [target];
    const paths = plan.paths.length ? normalizePaths(plan.paths) : limits;
    if (plan.deliverable === "changes" && !paths.every(name => limits.some(limit => limit === "." || name === limit || (!task.file && name.startsWith(limit + "/"))))) {
      fail("unsupported_scope", "The proposed files exceed the task scope. Correct Codex in the same thread.");
    }
    task.alignment.executionAccess = normalizeAccess(plan.deliverable === "changes" ? {mode: "workspace-write", paths} : {mode: "read-only"});
    task.alignment.deliverable = plan.deliverable;
  }
  task.alignment.accepted = true;
  task.alignment.version = digest({ generation: task.alignment.generation, brief: task.alignment.brief,
    userText: task.alignment.userText, workflowSha256: task.alignment.workflowSha256,
    rounds: rounds.map(round => [round.jobId, round.resultVersion]), assessment: request.assessment });
  task.alignment.assessment = request.assessment;
}

export function recordAssessment(request, task, job, context) {
  if (!terminal(job) || request.resultVersion !== job.resultVersion) fail("result_changed", "Acknowledge the current terminal resultVersion");
  if (request.operation === "ack" && !["delivered", "needs_followup", "needs_user", "uncertain"].includes(request.delivery)) fail("invalid_request", "delivery must be delivered, needs_followup, needs_user or uncertain");
  let review = request.review;
  if (request.operation === "assess" || request.delivery === "delivered") {
    if (!["execution", "followup"].includes(job.phase)) fail("alignment_required", "Alignment responses are not task delivery");
    if (task.activeJobId || job !== task.jobs.at(-1)) fail("result_changed", "Assess and deliver the latest completed task result");
    if (request.operation === "ack") {
      if (job.assessment?.resultVersion !== job.resultVersion) fail("invalid_request", "Persist an assessment before confirming delivery");
      const hasVersion = request.assessmentVersion !== undefined;
      const hasAnswer = request.deliveredAnswer !== undefined;
      if ((!hasVersion && !hasAnswer) || hasVersion && request.assessmentVersion !== job.assessment.assessmentVersion || hasAnswer && request.deliveredAnswer !== job.assessment.answer) fail("result_changed", "Confirm the current assessmentVersion or the exact deliveredAnswer");
      const assessed = { answer: job.assessment.answer, checks: job.assessment.checks };
      if (review !== undefined && !same(review, assessed)) fail("result_changed", "Delivery must confirm the persisted assessment without changing it");
      review = assessed;
    }
    validateDeliveryReview(review, job.request.brief);
    for (const round of currentExecutionChain(task)) {
      const raw = readResult(context, task, round);
      if (nonempty(raw.output) && review.answer.trim() === raw.output.trim()) fail("invalid_request", "review.answer must synthesize the answer rather than copy execution or follow-up output");
    }
  }
  const at = new Date().toISOString();
  if (request.operation === "assess") {
    const { answer, checks } = review;
    const assessmentVersion = digest(stable({ resultVersion: job.resultVersion, answer, checks }));
    if (assessmentVersion !== job.assessment?.assessmentVersion) job.delivery = null;
    job.assessment = { resultVersion: job.resultVersion, assessmentVersion, answer, checks, at };
  } else {
    job.delivery = { resultVersion: job.resultVersion, outcome: request.delivery, at };
    if (request.delivery === "delivered") Object.assign(job.delivery, { assessmentVersion: job.assessment.assessmentVersion, review });
  }
}
