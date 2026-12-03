import crypto from "node:crypto";
import path from "node:path";
import { createDecisionResponse } from "./native-decision.mjs";

const failure = (code, message) => Object.assign(new Error(message), {code});

function checkApprovalScope(entry, access, exactFile) {
  const {method, params, item, executionDirectory} = entry;
  if (method === "item/commandExecution/requestApproval" || method === "execCommandApproval") {
    const command = params.command ?? (params.kind !== "writeStdin" ? item?.command : undefined);
    const namedCommand = typeof command === "string" ? command.trim() : Array.isArray(command) && command.length && command.every(arg => typeof arg === "string");
    if (!namedCommand && !params.networkApprovalContext?.host) throw failure("unsupported_scope", "The native request identifies neither a command nor a network destination.");
  }
  const changedPaths = [];
  const isPatch = method === "item/fileChange/requestApproval" || method === "applyPatchApproval";
  if (isPatch) {
    if (access.mode !== "workspace-write") throw failure("unsupported_scope", "This turn is read-only.");
    const changes = method === "applyPatchApproval"
      ? Object.entries(params.fileChanges ?? {}).map(([name, change]) => [name, change?.move_path])
      : (item?.changes ?? []).map(change => [change.path, change.kind?.move_path]);
    if (!changes.length) throw failure("unsupported_scope", "The patch has no identifiable target paths. Decline it and request a scoped patch.");
    for (const [from, to] of changes) {
      changedPaths.push(from);
      if (to != null) changedPaths.push(to);
    }
  }
  const filesystem = (params.additionalPermissions ?? params.permissions)?.fileSystem;
  if (filesystem) {
    changedPaths.push(...(filesystem.write ?? []));
    for (const grant of filesystem.entries ?? []) {
      if (grant.access === "write") changedPaths.push(grant.path?.type === "path" ? grant.path.path : null);
    }
  }
  for (const name of changedPaths) {
    if (access.mode !== "workspace-write" || typeof name !== "string" || !name) throw failure("unsupported_scope", "A write grant must identify paths in the agreed task.");
    const relative = path.relative(executionDirectory, path.resolve(params.cwd ?? executionDirectory, name)) || ".";
    const within = (root) => relative === root || (!exactFile && (root === "." || relative.startsWith(root + path.sep)));
    if (relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative) || !access.paths.some(within)) {
      throw failure("unsupported_scope", "The request includes a write outside the agreed execution paths.");
    }
  }
}

// Native response promises belong only to this worker and connection. The store contains display copies.
export function createDecisionInbox({ publish, access, exactFile, approvalMode = "host", executionDirectory }) {
  const pending = new Map();
  const history = [];
  const snapshot = () => [...pending.values()].map(entry => entry.view);

  function withdraw(entry) {
    pending.delete(entry.view.decisionId);
    entry.reject(failure("decision_changed", "The native request is no longer pending."));
  }
  return {
    history,
    open(message, threadId, turnId, item) {
      const decisionId = crypto.randomUUID();
      const view = {decisionId, threadId, turnId, approvalMode, method:message.method, params:message.params, executionDirectory};
      if (item) view.item = item;
      return new Promise((resolve, reject) => {
        pending.set(decisionId, {view, rpcId:message.id, resolve, reject});
        publish(snapshot()).catch(error => { pending.delete(decisionId); reject(error); });
      });
    },
    async respond(request) {
      const entry = pending.get(request.decisionId);
      if (!entry || entry.view.turnId !== request.expectedTurnId) throw failure("decision_changed", "Select a currently pending native decision.");
      const source = request.source ?? "host";
      if (approvalMode === "user" && source !== "user") throw failure("user_decision_required", "This task asks the host to collect the user's answer.");
      const {decision, answers, content} = request;
      const response = createDecisionResponse(entry.view.method, entry.view.params, {decision,
        ...(answers === undefined ? {} : {answers}), ...(content === undefined ? {} : {content})});
      if (decision === "approve") checkApprovalScope(entry.view, access, exactFile);
      // Consume before yielding so simultaneous host replies cannot answer the same RPC twice.
      pending.delete(request.decisionId);
      history.push({decisionId:request.decisionId, method:entry.view.method, turnId:entry.view.turnId,
        requestId:request.requestId, source, decision, at:new Date().toISOString()});
      entry.resolve(response);
      await publish(snapshot());
      return {ok:true, controlAccepted:true, decisionId:request.decisionId, turnId:entry.view.turnId};
    },
    resolved(rpcId) {
      const entry = [...pending.values()].find(candidate => candidate.rpcId === rpcId);
      if (!entry) return;
      withdraw(entry);
      return publish(snapshot());
    },
    close() {
      for (const entry of pending.values()) withdraw(entry);
    }
  };
}
