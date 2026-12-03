import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";

import { selectionOf } from "./jobs/selection.mjs";

const marker = 'node -e "process.exit(78)" # codex-plugin-any ';
const hosts = new Set(["claude", "zcode", "antigravity"]);
const ticketPattern = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const lifetime = 10 * 60 * 1000;

export function defaultStateRoot() {
  const location = process.env.XDG_STATE_HOME || (process.platform === "win32"
    ? process.env.LOCALAPPDATA : process.platform === "darwin" ? path.join(os.homedir(), "Library", "Application Support") : null);
  return path.join(location && path.isAbsolute(location) ? location : path.join(os.homedir(), ".local", "state"), "codex-plugin-any");
}

function directory(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077)))) {
    throw new Error("Expected a private, user-owned directory: " + dir);
  }
}

function tree(cwd, plainRoot) {
  if (typeof cwd !== "string" || !path.isAbsolute(cwd)) throw new Error("A native workspace path is required.");
  try {
    const root = execFileSync("git", ["-C", cwd, "rev-parse", "--show-toplevel"], {
      encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, LC_ALL: "C" }
    }).trimEnd();
    return fs.realpathSync(root);
  } catch (error) {
    if (plainRoot && error.status === 128 && error.stderr?.includes("not a git repository")) return plainRoot;
    throw error;
  }
}

function quote(text) {
  if (process.platform === "win32") return "'" + text.replaceAll("'", "''") + "'";
  return "'" + text.replaceAll("'", "'\\''") + "'";
}

function empty(host) {
  return host === "antigravity" ? { decision: "allow" } : {};
}

export function denial(host, reason) {
  return host === "antigravity" ? { decision: "deny", reason } :
    { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } };
}

export function processHook(host, input, { stateRoot = defaultStateRoot(), installationRoot } = {}) {
  if (!hosts.has(host)) throw new Error("Unknown host.");
  const ag = host === "antigravity";
  const event = ag ? input.hookEventName : input.hook_event_name;
  const args = ag ? input.toolCall?.args : input.tool_input;
  const commandKey = ag ? "CommandLine" : "command";
  const command = args?.[commandKey];
  if (event !== "PreToolUse" || typeof command !== "string" || !command.startsWith(marker)) return empty(host);
  const session = ag ? input.conversationId : input.session_id;
  if (typeof session !== "string" || !session.trim() || session.length > 1024) {
    throw new Error("Native conversation identity unavailable.");
  }
  if (!["Bash", "run_command"].includes(ag ? input.toolCall.name : input.tool_name) || /[\r\n]/.test(command) || Buffer.byteLength(command) > 128 * 1024) {
    throw new Error("Use one native shell invocation with a single JSON request.");
  }
  directory(stateRoot);
  const request = JSON.parse(command.slice(marker.length));
  if (!request || Array.isArray(request) || request.schemaVersion !== 1 || typeof request.operation !== "string") {
    throw new Error("Expected a schemaVersion 1 request.");
  }
  const nativeCwd = ag ? args?.Cwd || input.cwd : input.cwd;
  if (typeof nativeCwd !== "string" || !path.isAbsolute(nativeCwd)) throw new Error("A native working directory is required.");
  if (request.operation === "align" && request.prompt !== undefined && !request.taskId && !request.jobId &&
      request.file === undefined && request.directory === undefined) request.directory = nativeCwd;
  const selection = selectionOf(request);
  let target = nativeCwd;
  let lookupDirectory = nativeCwd;
  if (selection) {
    const location = path.resolve(nativeCwd, selection.path);
    if (selection.kind === "file" && !fs.lstatSync(location, { throwIfNoEntry: false })) {
      // A completed task may have deleted its file. Keep the original path for result retrieval and retries.
      if (request.operation === "workflow") throw new Error("Select an existing file.");
      let ancestor = path.dirname(location);
      while (!fs.lstatSync(ancestor, { throwIfNoEntry: false })) ancestor = path.dirname(ancestor);
      lookupDirectory = fs.realpathSync(ancestor);
      target = path.resolve(lookupDirectory, path.relative(ancestor, location));
    } else {
      target = fs.realpathSync(location);
      lookupDirectory = selection.kind === "file" ? path.dirname(target) : target;
      const stat = fs.statSync(target);
      if (selection.kind === "file" ? !stat.isFile() : !stat.isDirectory()) throw new Error("The selected path must be a " + selection.kind + ".");
    }
    request[selection.kind] = target;
  }
  const plainRoot = selection && (selection.kind === "file" ? path.dirname(target) : target);
  const chatSetting = ["preferences", "configure"].includes(request.operation);
  const root = chatSetting ? fs.realpathSync(nativeCwd) : tree(lookupDirectory, plainRoot);
  if (ag && (!Array.isArray(input.workspacePaths) || !input.workspacePaths.some(item => {
    try {
      const dir = fs.realpathSync(item);
      if (selection) {
        const relative = path.relative(dir, target);
        return relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
      }
      return root === dir || root.startsWith(dir + path.sep) || tree(dir) === root;
    }
    catch { return false; }
  }))) throw new Error("Worktree is outside this host conversation.");
  const token = crypto.randomUUID();
  const folder = path.join(stateRoot, "tickets");
  directory(folder);
  // Prune abandoned pre-tool handoffs, including requests declined by the user.
  for (const name of fs.readdirSync(folder)) {
    if (!ticketPattern.test(name)) continue;
    try { const f = path.join(folder, name); if (Date.now() - fs.lstatSync(f).mtimeMs > lifetime) fs.unlinkSync(f); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
  }
  const context = { hostId: host, conversationId: session, worktreeRoot: root };
  fs.writeFileSync(path.join(folder, token), JSON.stringify({ context, request, createdAt: Date.now() }), { flag: "wx", mode: 0o600 });
  const runner = path.join(installationRoot, "runtime", "cli.mjs");
  const invocation = (process.platform === "win32" ? "& " : "") + quote(process.execPath) + " " + quote(runner) + " --ticket " + token;
  return ag ? { decision: "allow", overwrite: { [commandKey]: invocation } } :
    { hookSpecificOutput: { hookEventName: "PreToolUse", updatedInput: { ...args, [commandKey]: invocation } } };
}

export function consumeTicket(token, { stateRoot = defaultStateRoot() } = {}) {
  if (!ticketPattern.test(token || "")) throw new Error("Missing native hook ticket.");
  const file = path.join(stateRoot, "tickets", token);
  const claimed = file + "." + crypto.randomUUID();
  fs.renameSync(file, claimed);
  try {
    const record = JSON.parse(fs.readFileSync(claimed, "utf8"));
    if (Date.now() - record.createdAt > lifetime) throw new Error("Native hook ticket expired.");
    return { request: record.request, context: { ...record.context, stateRoot } };
  } finally { fs.unlinkSync(claimed); }
}
