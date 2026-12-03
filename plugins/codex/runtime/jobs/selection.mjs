import path from "node:path";
import { fail, normalizeAccess } from "./alignment.mjs";
import { ownerKey, selectedJob } from "./store.mjs";

export function selectionOf(request) {
  if (request.file !== undefined && request.directory !== undefined) fail("invalid_request", "Select one file or one directory.");
  const kind = request.file !== undefined ? "file" : "directory";
  const location = request[kind];
  if (location === undefined) return null;
  if (typeof location !== "string" || !location.trim()) fail("invalid_request", "Specify a file or directory path.");
  return { kind, path: location };
}

export function matchingTasks(state, context, selection) {
  const owner = ownerKey(context);
  return Object.values(state.tasks).filter(task => {
    if (task.owner !== owner) return false;
    if (!selection) return true;
    if (selection.kind === "file") return task.file === selection.path;
    return !task.file && (task.directory ?? task.worktreeRoot) === selection.path;
  });
}

function scopedAccess(access, relative, kind) {
  if (access?.mode !== "workspace-write" || relative === ".") return access;
  const scoped = normalizeAccess({ ...access, paths: access.paths ?? [relative] });
  const allowed = name => name === relative || (kind === "directory" && name.startsWith(relative + "/"));
  if (!scoped.paths.every(allowed)) fail("unsupported_scope", "Write paths must be within the selected target and relative to the worktree.");
  return scoped;
}

// Resolve shortcuts inside the same state transaction that performs the operation.
// Explicit references stay authoritative. A retry reuses its original recorded binding.
export function resolveSelectedRequest(request, state, context, selection) {
  if (!selection) return request;
  const { file, directory, ...bound } = request;
  const { kind, path: location } = selection;
  if (!path.isAbsolute(location)) fail("invalid_request", "Use the target path selected by the host.");
  const relative = path.relative(context.worktreeRoot, location) || ".";
  if (relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative) || (kind === "file" && relative === ".")) {
    fail("unsupported_scope", "Target is outside the selected worktree or has the wrong type.");
  }
  if (bound.operation === "align" && bound.brief !== undefined) {
    const {file: ignoredFile, directory: ignoredDirectory, ...brief} = bound.brief;
    if (brief.paths !== undefined) scopedAccess({mode: "workspace-write", paths: brief.paths}, relative, kind);
    const access = brief.access && brief.paths !== undefined && brief.access.paths === undefined
      ? {...brief.access, paths: brief.paths} : brief.access;
    bound.brief = { ...brief, [kind]: relative, access: scopedAccess(access, relative, kind) };
    if (!bound.taskId && !bound.jobId) return bound;
  }
  if (bound.operation === "list") return bound;
  let candidates = matchingTasks(state, context, selection);
  if (bound.taskId !== undefined) candidates = candidates.filter(task => task.taskId === bound.taskId);
  if (bound.jobId !== undefined) candidates = candidates.filter(task => task.jobs.some(job => job.jobId === bound.jobId));
  if (!candidates.length) fail("not_found", "No matching task in this conversation and path.");
  if (candidates.length > 1) {
    const error = new Error("Several tasks match this path. Select a task by its goal.");
    throw Object.assign(error, { code: "ambiguous_task", choices: candidates.map(task => ({
      taskId: task.taskId, goal: task.alignment?.brief?.goal, status: task.jobs.at(-1)?.status
    })) });
  }
  const task = candidates[0];
  bound.taskId = task.taskId;
  const job = selectedJob(task, bound.jobId);
  if (["start", "continue"].includes(bound.operation)) {
    if (bound.jobId !== undefined && bound.jobId !== task.jobs.at(-1)?.jobId) fail("result_changed", "The selected alignment was replaced.");
    delete bound.jobId;
    if (bound.alignmentVersion === undefined) bound.alignmentVersion = task.alignment?.version;
    if (bound.access !== undefined) bound.access = scopedAccess(bound.access, relative, kind);
  } else {
    bound.jobId = job.jobId;
    if (["align", "accept-alignment", "followup", "assess", "ack"].includes(bound.operation) && bound.resultVersion === undefined) {
      bound.resultVersion = job.resultVersion;
    }
  }
  return bound;
}
