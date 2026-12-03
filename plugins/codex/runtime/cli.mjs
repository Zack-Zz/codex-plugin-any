import { fileURLToPath } from "node:url";
import { selectionOf } from "./jobs/selection.mjs";
import { consumeTicket } from "./host-context.mjs";
import { readWorkflow } from "./workflow.mjs";

const installationRoot = fileURLToPath(new URL("../", import.meta.url));
const waitInstructions = {
  claude: "From this same Claude conversation, call Bash with run_in_background: true on the watch request.",
  zcode: "Run the watch request from the original conversation using its native background shell facility if available. If unavailable, wait in the foreground.",
  antigravity: "Call run_command from this conversation with the watch request and a short WaitMsBeforeAsync. Retain the native command ID."
};

async function execute(request, context) {
  if (request.operation === "workflow") {
    const instructions = waitInstructions[context.hostId] +
      " If pendingDecisions is nonempty, inspect each request in this chat, respond to its decisionId, then watch the same job again. Assess the result when the job is terminal.";
    return { ok: true, workflow: context.workflow, host: { id: context.hostId, waitInstructions: instructions } };
  }
  const { executeOperation } = await import("./jobs/engine.mjs");
  if (request.operation !== "watch") return executeOperation(request, context);
  const timeout = request.watchTimeoutMs ?? 4 * 60 * 60 * 1000;
  if (!Number.isSafeInteger(timeout) || timeout < 0 || timeout > 24 * 60 * 60 * 1000) throw new Error("Invalid watch timeout.");
  const deadline = Date.now() + timeout;
  let selection = request;
  while (true) {
    const remaining = Math.max(0, deadline - Date.now());
    const status = await executeOperation({ ...selection, operation: "wait", timeoutMs: Math.min(remaining, 60000) }, context);
    if (!status.ok || status.outcomeUnknown || status.pendingDecisions?.length) return status;
    selection = { ...request, taskId: status.taskId, jobId: status.jobId };
    if (["completed", "failed", "cancelled"].includes(status.status)) {
      return executeOperation({ ...selection, operation: "result" }, context);
    }
    if (status.progress?.version > request.afterProgressVersion) return status;
    if (Date.now() >= deadline) return { ...status, waitTimedOut: true };
  }
}
// Path-based callers review the answer, scope and evidence. Machine revisions stay in the store.
function selectedReceipt(receipt, selection) {
  const { resultVersion, alignmentVersion, ...view } = receipt;
  view[selection.kind] = selection.path;
  if (view.workflow) {
    const { sha256, ...workflow } = view.workflow;
    view.workflow = workflow;
  }
  for (const key of ["assessment", "delivery"]) {
    if (view[key]) {
      const { resultVersion, assessmentVersion, ...content } = view[key];
      view[key] = content;
    }
  }
  if (view.result?.workflow) {
    const { sha256, ...workflow } = view.result.workflow;
    view.result = { ...view.result, workflow };
  }
  if (Array.isArray(view.tasks)) view.tasks = view.tasks.map(task => selectedReceipt(task, selection));
  return view;
}

try {
  if (process.argv.length !== 4 || process.argv[2] !== "--ticket") throw new Error("Invoke through the host's delegate-to-codex skill.");
  const { request, context } = consumeTicket(process.argv[3]);
  context.installationRoot = installationRoot;
  if (request.operation === "workflow") {
    context.workflow = readWorkflow(installationRoot, context.worktreeRoot);
  } else if (["align", "start", "continue"].includes(request.operation)) {
    context.loadWorkflow = () => readWorkflow(installationRoot, context.worktreeRoot);
  }
  const response = await execute(request, context);
  const selection = selectionOf(request);
  const result = selection ? selectedReceipt(response, selection) : response;
  if (!result.ok && !result.error && result.code) result.error = { code: result.code, message: result.message };
  process.stdout.write(JSON.stringify({ schemaVersion: 1, ...result }) + "\n");
  if (result.ok === false) process.exitCode = 1;
} catch (error) {
  process.stdout.write(JSON.stringify({ schemaVersion: 1, ok: false, error: { code: error.code || "invalid_request", message: error.message } }) + "\n");
  process.exitCode = 1;
}
