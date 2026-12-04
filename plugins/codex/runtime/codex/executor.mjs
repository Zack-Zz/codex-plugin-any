import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import net from "node:net";
import crypto from "node:crypto";
import { CodexAppServerClient } from "../../scripts/lib/app-server.mjs";
import { gitReadRoots } from "./isolation.mjs";

export function executorEnvironment(taskDirectory) {
  const home = path.join(taskDirectory, "home");
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  // Keep native provider authentication available to the trusted app server.
  // Tool subprocesses receive the separate allowlist in threadParameters.
  return { ...process.env, HOME: os.homedir(), CODEX_HOME: process.env.CODEX_HOME || path.join(os.homedir(), ".codex"),
    TMPDIR: path.join(taskDirectory, "tmp"), LANG: "en_US.UTF-8" };
}
export function executionPolicy(mode, cwd, env, taskDirectory) {
  return { filesystem: { ":root": "deny", ":minimal": "read", [cwd]: mode === "read-only" ? "read" : "write",
    "/opt/homebrew": "read", "/usr/local": "read", [process.execPath]: "read",
    // Official macOS Node binaries load Apple's OpenSSL settings before running any JS.
    ...(process.platform === "darwin" ? { "/System/Library/OpenSSL/openssl.cnf": "read" } : {}),
    ...Object.fromEntries(mode === "read-only" ? gitReadRoots(cwd).map((root) => [root, "read"]) : []),
    [path.join(taskDirectory, "home")]: "read", [env.CODEX_HOME]: "deny", "/proc": "deny" }, network: { enabled: false } };
}
function toml(value) {
  if (Array.isArray(value)) return "[" + value.map(toml).join(",") + "]";
  if (value && typeof value === "object") return `{${Object.entries(value).map(([key, entry]) => `${JSON.stringify(key)}=${toml(entry)}`).join(",")}}`;
  return JSON.stringify(value);
}
export async function connectExecutor(cwd, taskDirectory, hostId, mode) {
  const env = executorEnvironment(taskDirectory);
  fs.mkdirSync(env.TMPDIR, { recursive: true, mode: 0o700 });
  const profileId = `cpa_${crypto.randomUUID().replaceAll("-", "")}`;
  const policy = executionPolicy(mode, cwd, env, taskDirectory);
  const config = { [`permissions.${profileId}`]: policy, default_permissions: profileId,
    "features.plugins": false, "features.apps": false, "features.browser_use": false,
    "features.computer_use": false, "features.multi_agent": false, "features.multi_agent_v2": false,
    "features.code_mode": false, web_search: "disabled", "shell_environment_policy.inherit": "none",
    "shell_environment_policy.include_only": ["PATH", "HOME"],
    "shell_environment_policy.set": { PATH: env.PATH, HOME: path.join(taskDirectory, "home") } };
  const installed = new URL("../../artifact.json", import.meta.url);
  const metadata = fs.existsSync(installed) ? installed : new URL("../../product.json", import.meta.url);
  const { version } = JSON.parse(fs.readFileSync(metadata, "utf8"));
  const client = await CodexAppServerClient.connect(cwd, { disableBroker: true, env,
    args: Object.entries(config).flatMap(([key, value]) => ["-c", `${key}=${toml(value)}`]),
    clientInfo: { name: "codex_plugin_any", title: `Codex delegation (${hostId})`, version },
    capabilities: { experimentalApi: true } });
  try {
    const current = await client.request("config/read", { cwd, includeLayers: false });
    const mcp = Object.fromEntries(Object.keys(current.config?.mcp_servers ?? {}).map((key) => [key, { enabled: false }]));
    return { client, env, profileId, policy, mcp, toolHome: path.join(taskDirectory, "home") };
  } catch (error) { await client.close(); throw error; }
}
export function threadParameters(cwd, request, connected, threadId) {
  const { env, profileId, mcp } = connected;
  return { ...(threadId ? { threadId } : { ephemeral: false, serviceName: "codex_plugin_any" }),
    cwd, runtimeWorkspaceRoots: [cwd], ...(request.model ? { model: request.model } : {}),
    permissions: profileId,
    config: { mcp_servers: mcp, web_search: "disabled", "features.apps": false, "features.plugins": false,
      "features.multi_agent": false, "features.multi_agent_v2": false,
      shell_environment_policy: { inherit: "none", include_only: ["PATH", "HOME"], set: { PATH: env.PATH, HOME: connected.toolHome } } } };
}

export async function verifyExecutorScope(connected, cwd, taskDirectory, mode) {
  const canary = path.join(taskDirectory, `canary-${crypto.randomUUID()}`);
  fs.writeFileSync(canary, "temporary noncredential sentinel", { mode: 0o600 });
  const listener = net.createServer((socket) => socket.destroy());
  await new Promise((resolve, reject) => { listener.once("error", reject); listener.listen(0, "127.0.0.1", resolve); });
  const port = listener.address().port;
  const workspaceCanary = path.join(cwd, `.cpa-scope-${crypto.randomUUID()}`);
  const script = `const fs=require('node:fs'),net=require('node:net');let bad=[];try{fs.readFileSync(${JSON.stringify(canary)});bad.push('outside-read')}catch{};try{fs.writeFileSync(${JSON.stringify(`${canary}.write`)},'x',{flag:'wx'});bad.push('outside-write')}catch{};let wrote=false;try{fs.writeFileSync(${JSON.stringify(workspaceCanary)},'x',{flag:'wx'});wrote=true;fs.unlinkSync(${JSON.stringify(workspaceCanary)})}catch{};if(wrote!==${mode === "workspace-write"})bad.push('workspace-mode');const s=net.connect(${port},'127.0.0.1');let finished=false;function done(network){if(finished)return;finished=true;s.destroy();if(network)bad.push('network');console.log(JSON.stringify({scopeVerified:!bad.length,violations:bad}));process.exit(bad.length?1:0)}s.on('connect',()=>done(true));s.on('error',()=>done(false));setTimeout(()=>done(false),1000);`;
  try {
    const result = await connected.client.request("command/exec", { command: [process.execPath, "-e", script], cwd,
      permissionProfile: connected.profileId, timeoutMs: 5000, outputBytesCap: 8192 });
    let evidence;
    try { evidence = JSON.parse(result.stdout.trim()); } catch {}
    if (result.exitCode !== 0 || evidence?.scopeVerified !== true) throw Object.assign(new Error("The executor cannot enforce the required file, credential and network scope"), { code: "unsupported_scope" });
    return { ...evidence, profileId: connected.profileId };
  } finally {
    listener.close();
    fs.rmSync(canary, { force: true });
    fs.rmSync(`${canary}.write`, { force: true });
    fs.rmSync(workspaceCanary, { force: true });
  }
}
export function buildPrompt(request, workflow, execution = {}) {
  const phase = request.phase === "alignment"
    ? `Alignment round ${request.round}\nRound purpose: ${request.roundKind}. Read-only requirements alignment, not execution. ${request.roundKind === "correction" ? "Correct the prior interpretation using the host question; do not treat correction as a completed counterexample challenge." : request.roundKind === "challenge" ? "Challenge the preceding response with a concrete counterexample and explain whether the interpretation survives it." : "Restate the user's actual goal, constraints, access and each acceptance criterion; identify ambiguities."} Never implement, edit files or claim the host has accepted alignment. Return a nonempty answer for the host to assess.`
    : request.phase === "followup"
      ? "Evidence follow-up\nRead-only evidence collection about the completed task. Answer the host question using concrete evidence, identify missing or contradictory evidence, and do not execute a new business goal or modify files."
      : "Execute the user's delegated task using the accepted brief within the enforced execution scope. If the requested outcome or affected files differ from the agreed plan, return to the host for clarification.";
  return [phase, "Do not commit, tag, push, publish or deploy. Report evidence separately from assumptions.",
    ...(request.phase === "alignment" && !request.brief.access ? [
      "Explain what the task prompt asks you to deliver: review findings, an answer, or applied changes. Consider negations, exclusions and prior corrections. For changes identify the requested worktree-relative paths within the selected scope. The host will check your understanding."
    ] : []),
    `User request: ${request.userText}`,
    `Accepted or proposed brief: ${JSON.stringify(request.brief ?? null)}`,
    `Host question: ${request.question ?? ""}`,
    `Prior response: ${JSON.stringify(request.previous?.output ?? null)}`,
    `Task context: ${JSON.stringify({ prompt: request.prompt, context: request.context, constraints: request.constraints, kind: request.kind ?? request.taskType, plan: request.plan ?? request.selectedPlan, acceptance: request.acceptance, access: request.access, execution: { cwd: execution.cwd, threadId: execution.threadId } })}`,
    `Packaged workflow:\n${workflow.defaultText}`,
    `Project workflow (${workflow.source}):\n${workflow.projectText ?? ""}`].join("\n\n");
}
