#!/usr/bin/env node

import fs from "node:fs";
import process from "node:process";
import { getConfig, listJobs } from "./lib/state.mjs";
import { SESSION_ID_ENV } from "./lib/tracked-jobs.mjs";
import { resolveWorkspaceRoot } from "./lib/workspace.mjs";

// The hook only requests work in the original host. It has no owner-bound ticket
// and must never start a task, accept alignment, or treat a model verdict as acceptance.
function main() {
  const raw = fs.readFileSync(0, "utf8").trim();
  const input = raw ? JSON.parse(raw) : {};
  const cwd = input.cwd || process.env.CLAUDE_PROJECT_DIR || process.cwd();
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const sessionId = input.session_id || process.env[SESSION_ID_ENV];
  const runningJobs = sessionId ? listJobs(workspaceRoot).filter(job =>
    job.sessionId === sessionId && ["running", "queued"].includes(job.status)) : [];
  for (const job of runningJobs) {
    process.stderr.write(`Legacy Codex task ${job.id} is still running; explicit ID diagnostics are read-only. This is not a unified delegation task.\n`);
  }
  if (!getConfig(workspaceRoot).stopReviewGate) return;
  if (input.stop_hook_active === true) {
    process.stderr.write("Stop review remains pending/unverified unless the original host has assessed its actual result. Reentrant hook notification suppressed to prevent a stop loop.\n");
    return;
  }
  process.stdout.write(JSON.stringify({ decision: "block", reason:
    "Optional Stop review requested for the previous Claude turn. In this original conversation, use delegate-to-codex for a read-only scoped review; preserve the preceding response and work scope in the brief. Complete both of the two alignment rounds (align, align(question), accept-alignment) before start. Then inspect result, followup for missing evidence, and assess(review) before presenting the host-assessed answer and ack only after confirmed delivery. This notification has not passed review and is not acceptance. If Codex is unavailable, report review pending and setup requirements; do not invent a verdict. This hook will not block recursively; an unverified stop remains unverified." }) + "\n");
}
try { main(); } catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
