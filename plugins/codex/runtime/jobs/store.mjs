import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";

export const terminal = (job) => ["completed", "failed", "cancelled"].includes(job.status);
export const digest = (value) => crypto.createHash("sha256").update(typeof value === "string" || Buffer.isBuffer(value) ? value : JSON.stringify(value)).digest("hex");
export const ownerKey = (context) => digest([context.hostId, context.conversationId, context.worktreeRoot]);
export function alive(pid) {
  if (!Number.isInteger(pid) || pid < 1) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === "EPERM"; }
}
const runnerHeartbeatMaxAgeMs = 10000;
export function runnerHeartbeatPath(root, taskId, runnerId) {
  return path.join(root, "tasks", taskId, `runner-${runnerId}.heartbeat`);
}
export function liveRunner(root, task) {
  const runner = task.runner;
  if (!runner?.id || !alive(runner.pid)) return false;
  const heartbeat = fs.statSync(runnerHeartbeatPath(root, task.taskId, runner.id), { throwIfNoEntry: false });
  const lastSeen = heartbeat?.mtimeMs ?? runner.startedAt;
  return Number.isFinite(lastSeen) && Date.now() - lastSeen < runnerHeartbeatMaxAgeMs;
}
export function atomicJson(file, value) {
  const temporary = `${file}.${crypto.randomUUID()}.tmp`;
  const descriptor = fs.openSync(temporary, "wx", 0o600);
  try { fs.writeFileSync(descriptor, JSON.stringify(value)); fs.fsyncSync(descriptor); } finally { fs.closeSync(descriptor); }
  fs.renameSync(temporary, file);
  const parent = fs.openSync(path.dirname(file), "r");
  try { fs.fsyncSync(parent); } finally { fs.closeSync(parent); }
}
export function initializeStore(root) {
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  if (!fs.lstatSync(root).isDirectory() || fs.lstatSync(root).isSymbolicLink()) throw new Error("State root must be a private ordinary directory");
  fs.chmodSync(root, 0o700);
  fs.mkdirSync(path.join(root, "jobs"), { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(root, "tasks"), { recursive: true, mode: 0o700 });
}
export function readState(root) {
  const file = path.join(root, "state.json");
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : { version: 1, tasks: {}, requests: {}, writes: {} };
}
export async function transact(root, callback) {
  initializeStore(root);
  // The OS releases flock when this helper exits. EOF releases it when the Node
  // owner dies. Neither PID reuse nor stale-lock unlinking participates in exclusion.
  const helper = spawn("python3", ["-u", "-c", "import os,sys,fcntl\nf=os.open(sys.argv[1],os.O_CREAT|os.O_RDWR,0o600)\nfcntl.flock(f,fcntl.LOCK_EX)\nprint('locked',flush=True)\nsys.stdin.buffer.read()\n", path.join(root, "transaction.flock")], { stdio: ["pipe", "pipe", "pipe"] });
  const exited = new Promise((resolve) => helper.once("close", resolve));
  helper.stdin.on("error", () => {});
  helper.stderr.resume();
  const timeout = setTimeout(() => helper.kill(), 15000);
  try {
    await new Promise((resolve, reject) => {
      let output = "";
      helper.stdout.on("data", (chunk) => { output += chunk; if (output.includes("locked\n")) resolve(); });
      helper.once("error", () => reject(Object.assign(new Error("Python 3 with POSIX fcntl is required for crash-safe state locking"), { code: "runtime_dependency_unavailable" })));
      helper.once("close", () => reject(Object.assign(new Error("State lock unavailable; Python 3 with POSIX fcntl is required"), { code: "runtime_dependency_unavailable" })));
    });
    clearTimeout(timeout);
    const file = path.join(root, "state.json");
    const state = readState(root);
    const result = await callback(state);
    atomicJson(file, state);
    return result;
  } finally {
    clearTimeout(timeout);
    helper.stdin.end();
    await exited;
  }
}

export function jobDirectory(context, jobId) { return path.join(context.stateRoot, "jobs", jobId); }
export function ownedTask(state, context, taskId) {
  const task = state.tasks[taskId];
  if (!task || task.owner !== ownerKey(context)) throw Object.assign(new Error("Task not found"), { code: "not_found" });
  return task;
}
export function selectedJob(task, jobId) {
  const job = task.jobs.find((candidate) => candidate.jobId === (jobId ?? task.jobs.at(-1)?.jobId));
  if (!job) throw Object.assign(new Error("Job not found"), { code: "not_found" });
  return job;
}
export function receipt(task, job, requestId = null) {
  const handoff = task.desktopHandoff;
  let desktopResume = job.desktopResume;
  if (job.delivery?.outcome === "delivered" && !task.activeJobId) {
    if (!task.runner && handoff?.jobId === job.jobId) desktopResume = handoff.result;
    else if (desktopResume?.pending && !alive(task.runner?.pid)) {
      desktopResume = { ready: false, error: "The task worker stopped without confirming Desktop handoff." };
    }
  }
  return { schemaVersion: 1, ok: true, requestId, taskId: task.taskId, jobId: job.jobId,
    threadId: task.threadId ?? null, turnId: job.turnId ?? null, status: job.status,
    outcomeUnknown: job.outcomeUnknown ?? false, resultVersion: job.resultVersion ?? null,
    phase: job.phase ?? null, roundKind: job.roundKind ?? null, brief: job.request?.brief ?? task.alignment?.brief ?? null,
    alignmentVersion: task.alignment?.accepted ? task.alignment.version : null,
    progress: job.progress ?? null,
    pendingDecisions: terminal(job) || job.outcomeUnknown || job.cancellation === "interrupt_requested" ? [] : job.pendingDecisions ?? [],
    assessment: !task.activeJobId && task.jobs.at(-1)?.jobId === job.jobId ? job.assessment ?? null : null,
    workflow: job.workflow, delivery: job.delivery ?? null, error: job.error ?? null,
    ...(desktopResume ? { desktopResume } : {}),
    cancellation: job.cancellation ?? null, code: job.error?.code ?? null, recoverable: job.error?.recoverable ?? false };
}
