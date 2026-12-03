import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import readline from "node:readline";
import { CodexAppServerClient } from "../plugins/codex/scripts/lib/app-server.mjs";
import { createDecisionResponse } from "../plugins/codex/runtime/jobs/native-decision.mjs";

async function connection(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "rpc-"));
  const endpoint = path.join(directory, "a.sock");
  let peer;
  const received = [];
  const server = net.createServer(socket => {
    peer = socket;
    readline.createInterface({ input: socket }).on("line", line => {
      const message = JSON.parse(line);
      if (message.method === "initialize") socket.write(JSON.stringify({ id: message.id, result: {} }) + "\n");
      else received.push(message);
    });
  });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(endpoint, resolve); });
  t.after(async () => { peer?.destroy(); await new Promise(resolve => server.close(resolve)); fs.rmSync(directory, { recursive: true, force: true }); });
  const client = await CodexAppServerClient.connect(directory, { brokerEndpoint: `unix:${endpoint}` });
  t.after(() => client.close());
  return { client, received, send: message => peer.write(JSON.stringify(message) + "\n") };
}

async function waitFor(check) {
  for (let attempt = 0; attempt < 200; attempt++) {
    const result = check();
    if (result) return result;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.fail("Timed out waiting for JSON-RPC response");
}

test("native reverse requests remain alive, concurrent, and retain their RPC ids", async t => {
  const { client, received, send } = await connection(t);
  assert.equal(typeof client.setServerRequestHandler, "function");
  const pending = new Map();
  client.setServerRequestHandler(message => new Promise(resolve => pending.set(message.id, { message, resolve })));
  send({ id: "first", method: "item/commandExecution/requestApproval", params: { itemId: "one" } });
  send({ id: 0, method: "item/fileChange/requestApproval", params: { itemId: "two" } });
  await waitFor(() => pending.size === 2);
  assert.deepEqual(pending.get(0).message.params, { itemId: "two" });
  assert.equal(received.some(message => Object.hasOwn(message, "error")), false);
  pending.get(0).resolve({ decision: "decline" });
  await waitFor(() => received.some(message => message.id === 0));
  pending.get("first").resolve({ decision: "accept" });
  await waitFor(() => received.some(message => message.id === "first"));
  assert.deepEqual(received.filter(message => message.id !== undefined), [
    { id: 0, result: { decision: "decline" } }, { id: "first", result: { decision: "accept" } }
  ]);
  assert.equal(client.closed, false);
  assert.equal(client.exitError, null);
});

test("handler errors return one RPC error and unknown methods retain method-not-found", async t => {
  const { client, received, send } = await connection(t);
  assert.equal(typeof client.setServerRequestHandler, "function");
  let calls = 0;
  let reject;
  client.setServerRequestHandler(() => { calls++; return new Promise((_resolve, fail) => { reject = fail; }); });
  const request = { id: "duplicate", method: "execCommandApproval", params: {} };
  send(request);
  send(request);
  send({ id: "unsupported", method: "item/tool/call", params: {} });
  await waitFor(() => reject && received.some(message => message.id === "unsupported"));
  assert.equal(calls, 1);
  reject(new Error("Decision could not be collected"));
  await waitFor(() => received.some(message => message.id === "duplicate"));
  assert.deepEqual(received.filter(message => message.id === "duplicate"), [
    { id: "duplicate", error: { code: -32603, message: "Decision could not be collected" } }
  ]);
  assert.equal(received.find(message => message.id === "unsupported").error.code, -32601);
  assert.equal(client.closed, false);
});

test("clients without a native handler reject requests without closing the thread", async t => {
  const { client, received, send } = await connection(t);
  send({ id: "unsupported", method: "item/commandExecution/requestApproval", params: {} });
  const response = await waitFor(() => received.find(message => message.id === "unsupported"));
  assert.equal(response.error.code, -32601);
  assert.equal(Object.hasOwn(response, "result"), false);
  assert.equal(client.closed, false);
  assert.equal(client.exitError, null);
});

test("resolved native requests and closed connections suppress late handler replies", async t => {
  const { client, received, send } = await connection(t);
  const pending = new Map();
  const notifications = [];
  client.setNotificationHandler(message => notifications.push(message));
  client.setServerRequestHandler(message => new Promise(resolve => pending.set(message.id, resolve)));
  send({ id: "resolved", method: "item/tool/requestUserInput", params: {} });
  await waitFor(() => pending.has("resolved"));
  send({ method: "serverRequest/resolved", params: { requestId: "resolved", threadId: "thread" } });
  await waitFor(() => notifications.length);
  pending.get("resolved")({ answers: {} });
  send({ id: "closed", method: "applyPatchApproval", params: {} });
  await waitFor(() => pending.has("closed"));
  await client.close();
  pending.get("closed")({ decision: "approved" });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(received.some(message => ["resolved", "closed"].includes(message.id)), false);
  assert.equal(client.serverRequests.size, 0);
  assert.equal(notifications[0].method, "serverRequest/resolved");
});

test("a request resolved in the same chunk never starts a stale user decision", async t => {
  const { client, received } = await connection(t);
  let calls = 0;
  client.setServerRequestHandler(async () => { calls++; return { decision: "accept" }; });
  client.handleChunk(JSON.stringify({ id: "immediate", method: "item/fileChange/requestApproval", params: {} }) + "\n" +
    JSON.stringify({ method: "serverRequest/resolved", params: { requestId: "immediate", threadId: "thread" } }) + "\n");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 0);
  assert.equal(received.some(message => message.id === "immediate"), false);
});

test("modern and legacy approvals map to this-request decisions only", () => {
  for (const method of ["item/commandExecution/requestApproval", "item/fileChange/requestApproval"]) {
    for (const [decision, expected] of [["approve", "accept"], ["decline", "decline"], ["cancel", "cancel"]]) {
      assert.deepEqual(createDecisionResponse(method, {}, { decision }), { decision: expected });
    }
  }
  for (const method of ["execCommandApproval", "applyPatchApproval"]) {
    assert.deepEqual(createDecisionResponse(method, {}, { decision: "approve" }), { decision: "approved" });
    assert.deepEqual(createDecisionResponse(method, {}, { decision: "decline" }), { decision: { denied: { rejection: "Declined by user." } } });
    assert.deepEqual(createDecisionResponse(method, {}, { decision: "cancel" }), { decision: "abort" });
  }
});

test("approval decisions cannot broaden available choices or create lasting grants", () => {
  const method = "item/commandExecution/requestApproval";
  const params = { availableDecisions: ["acceptForSession", "decline", { acceptWithExecpolicyAmendment: { execpolicy_amendment: ["sh"] } }] };
  assert.throws(() => createDecisionResponse(method, params, { decision: "approve" }), { code: "invalid_native_decision" });
  assert.deepEqual(createDecisionResponse(method, params, { decision: "decline" }), { decision: "decline" });
  assert.throws(() => createDecisionResponse(method, { availableDecisions: [] }, { decision: "cancel" }), { code: "invalid_native_decision" });
  for (const decision of ["acceptForSession", "approved_for_session", "always", "accept", {}]) {
    assert.throws(() => createDecisionResponse(method, {}, { decision }), { code: "invalid_native_decision" });
  }
  for (const field of ["scope", "permissions", "result", "rawResponse"]) {
    assert.throws(() => createDecisionResponse(method, {}, { decision: "approve", [field]: "session" }), { code: "invalid_native_decision" });
  }
  for (const method of ["item/fileChange/requestApproval", "applyPatchApproval"]) {
    assert.throws(() => createDecisionResponse(method, { grantRoot: "/project" }, { decision: "approve" }), { code: "invalid_native_decision" });
    assert.ok(createDecisionResponse(method, { grantRoot: "/project" }, { decision: "decline" }));
  }
});

test("permission grants copy only the requested profile for one turn", () => {
  const params = { permissions: { network: { enabled: true }, fileSystem: { read: ["/docs"], write: ["/project"], entries: [{ path: { type: "path", path: "/project" }, access: "write" }] } } };
  const response = createDecisionResponse("item/permissions/requestApproval", params, { decision: "approve" });
  assert.deepEqual(response, { permissions: params.permissions, scope: "turn" });
  response.permissions.fileSystem.write.push("/other");
  assert.deepEqual(params.permissions.fileSystem.write, ["/project"]);
  assert.deepEqual(createDecisionResponse("item/permissions/requestApproval", { permissions: { network: null, fileSystem: null } }, { decision: "approve" }), { permissions: {}, scope: "turn" });
  for (const decision of ["decline", "cancel"]) {
    assert.deepEqual(createDecisionResponse("item/permissions/requestApproval", params, { decision }), { permissions: {}, scope: "turn" });
  }
});

test("user input maps explicit answers by requested question id without inventing answers", () => {
  const method = "item/tool/requestUserInput";
  const params = { questions: [{ id: "choice", options: [{ label: "A" }], isOther: false }, { id: "text", options: null, isOther: true }] };
  assert.deepEqual(createDecisionResponse(method, params, { decision: "approve", answers: { choice: ["A"], text: { answers: ["User text"] } } }),
    { answers: { choice: { answers: ["A"] }, text: { answers: ["User text"] } } });
  for (const answers of [{ choice: ["A"] }, { choice: ["B"], text: ["text"] }, { choice: ["A"], text: [], unknown: ["value"] }]) {
    assert.throws(() => createDecisionResponse(method, params, { decision: "approve", answers }), { code: "invalid_native_decision" });
  }
  for (const decision of ["decline", "cancel"]) assert.deepEqual(createDecisionResponse(method, params, { decision }), { answers: {} });
});

test("MCP input preserves explicit content and never fabricates verification", () => {
  const method = "mcpServer/elicitation/request";
  for (const mode of ["form", "openai/form", "openaiForm"]) {
    const content = { choice: "User choice", enabled: true };
    assert.deepEqual(createDecisionResponse(method, { mode }, { decision: "approve", content }), { action: "accept", content, _meta: null });
    assert.throws(() => createDecisionResponse(method, { mode }, { decision: "approve" }), { code: "invalid_native_decision" });
  }
  assert.deepEqual(createDecisionResponse(method, { mode: "url" }, { decision: "approve" }), { action: "accept", content: null, _meta: null });
  for (const decision of ["decline", "cancel"]) {
    assert.deepEqual(createDecisionResponse(method, { mode: "form" }, { decision }), { action: decision, content: null, _meta: null });
  }
  assert.throws(() => createDecisionResponse(method, { mode: "openai/userVerification" }, { decision: "approve" }), { code: "invalid_native_decision" });
  assert.throws(() => createDecisionResponse(method, { mode: "unknown" }, { decision: "approve", content: {} }), { code: "invalid_native_decision" });
  assert.throws(() => createDecisionResponse(method, { mode: "form" }, { decision: "approve", content: { value: undefined } }), { code: "invalid_native_decision" });
  assert.throws(() => createDecisionResponse("item/tool/call", {}, { decision: "approve" }), { code: "invalid_native_decision" });
});
