import assert from "node:assert/strict";
import { executeOperation } from "../plugins/codex/runtime/jobs/engine.mjs";

export const criterion = "Give evidence for the requested behavior";

export async function prepareExecution(request, context, invoke = executeOperation, briefOverrides = {}) {
  const { isolatedWorkspace, ...executionRequest } = request;
  const data = { userText: request.userText, workflowSha256: context.workflow.sha256, timeoutMs: 15000 };
  const access = request.access ?? { mode: "read-only" };
  const brief = { goal: request.userText, acceptance: [criterion], access, ...(isolatedWorkspace === undefined ? {} : { isolatedWorkspace }), ...briefOverrides };
  const a = await invoke({ ...data, operation: "align", taskId: request.taskId, requestId: request.requestId + ":goal", brief }, context);
  assert.equal(a.status, "completed", JSON.stringify(a));
  const b = await invoke({ ...data, operation: "align", requestId: request.requestId + ":challenge", taskId: a.taskId,
    jobId: a.jobId, resultVersion: a.resultVersion, question: "Which observable check distinguishes success from a false positive?" }, context);
  assert.equal(b.status, "completed", JSON.stringify(b));
  const accepted = await invoke({ operation: "accept-alignment", requestId: request.requestId + ":accept", taskId: b.taskId,
    jobId: b.jobId, resultVersion: b.resultVersion, assessment: "The host checked the goal, scope and observable criterion." }, context);
  assert.equal(accepted.ok, true, JSON.stringify(accepted));
  assert.ok(accepted.alignmentVersion);
  return { ...executionRequest, workflowSha256: context.workflow.sha256, taskId: b.taskId, alignmentVersion: accepted.alignmentVersion };
}

export async function runAligned(request, context, briefOverrides = {}) {
  return executeOperation(await prepareExecution(request, context, executeOperation, briefOverrides), context);
}
