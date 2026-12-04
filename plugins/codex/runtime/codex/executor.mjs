import fs from "node:fs";
import path from "node:path";
import { CodexAppServerClient } from "../../scripts/lib/app-server.mjs";

export function connectExecutor(cwd, taskDirectory, hostId) {
  const tmp = path.join(taskDirectory, "tmp");
  fs.mkdirSync(tmp, { recursive: true, mode: 0o700 });
  const installed = new URL("../../artifact.json", import.meta.url);
  const metadata = fs.existsSync(installed) ? installed : new URL("../../product.json", import.meta.url);
  const { version } = JSON.parse(fs.readFileSync(metadata, "utf8"));
  return CodexAppServerClient.connect(cwd, { disableBroker: true, env: { ...process.env, TMPDIR: tmp },
    clientInfo: { name: "codex_plugin_any", title: `Codex delegation (${hostId})`, version },
    capabilities: { experimentalApi: true } });
}

export function threadParameters(cwd, request, threadId) {
  return { ...(threadId ? { threadId } : { ephemeral: false, serviceName: "codex_plugin_any" }),
    cwd, ...(request.model ? { model: request.model } : {}),
    ...(request.brief?.permissionProfile ? { permissions: request.brief.permissionProfile } : {}) };
}

export async function nativePermissionDefaults(client, cwd) {
  // A cold resume can restore a saved profile ahead of local defaults. Resolve
  // the latter with a new ephemeral thread, without dispatching a model turn.
  const response = await client.request("thread/start", { cwd, ephemeral: true });
  if (response.activePermissionProfile?.id) return { permissions: response.activePermissionProfile.id };
  const sandbox = { readOnly: "read-only", workspaceWrite: "workspace-write", dangerFullAccess: "danger-full-access" }[response.sandbox?.type];
  if (sandbox) return { sandbox };
  throw Object.assign(new Error("Codex did not report its native permissions for resuming this thread"), { code: "unsupported_scope" });
}
