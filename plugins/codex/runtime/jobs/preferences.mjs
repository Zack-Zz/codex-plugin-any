import { digest, transact } from "./store.mjs";
import { fail, stable } from "./alignment.mjs";

export const defaultPreferences = Object.freeze({approvalMode: "host", model: "gpt-6.2-sol", effort: "max"});
const fields = Object.keys(defaultPreferences);
const efforts = new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]);

function conversationKey(context) {
  if (![context.hostId, context.conversationId].every(value => typeof value === "string" && value.trim() && value.length <= 1024)) {
    fail("invalid_request", "Native host and conversation identity are required for preferences");
  }
  return digest([context.hostId, context.conversationId]);
}

function validatePreferences(value, allowEmpty = false) {
  if (!value || typeof value !== "object" || Array.isArray(value) || (!allowEmpty && !Object.keys(value).length) || Object.keys(value).some(key => !fields.includes(key))) {
    fail("invalid_request", "preferences requires approvalMode, model or effort");
  }
  if (Object.hasOwn(value, "approvalMode") && !["host", "user"].includes(value.approvalMode)) fail("invalid_request", "approvalMode must be host or user");
  if (Object.hasOwn(value, "model") && (typeof value.model !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,255}$/.test(value.model))) fail("invalid_request", "model must be an explicit model identifier");
  if (Object.hasOwn(value, "effort") && !efforts.has(value.effort)) fail("invalid_request", "effort must be none, minimal, low, medium, high, xhigh, max or ultra");
  return value;
}

export function bindTaskPreferences(state, context, task, brief) {
  const explicit = Object.fromEntries(fields.filter(key => Object.hasOwn(brief, key)).map(key => [key, brief[key]]));
  validatePreferences(explicit, true);
  // Existing tasks retain the settings already accepted in their brief. A chat
  // change only affects tasks first created after that change.
  const baseline = task.preferences ?? (task.alignment
    ? {...defaultPreferences, ...Object.fromEntries(fields.filter(key => task.alignment.brief[key] !== undefined).map(key => [key, task.alignment.brief[key]]))}
    : {...defaultPreferences, ...state.conversationPreferences?.[conversationKey(context)]});
  task.preferences = {...baseline, ...explicit};
  return {...brief, ...task.preferences};
}

export async function preferencesOperation(request, context) {
  const key = conversationKey(context);
  const allowed = request.operation === "preferences" ? ["schemaVersion", "operation", "requestId"] : ["schemaVersion", "operation", "requestId", "preferences", "reset"];
  if (Object.keys(request).some(field => !allowed.includes(field))) fail("invalid_request", "Unexpected preference operation parameter");
  if (request.operation === "configure") {
    if (request.reset !== undefined && request.reset !== true) fail("invalid_request", "reset must be true");
    if (request.reset === true) {
      if (request.preferences !== undefined) fail("invalid_request", "Reset cannot also set preferences");
    } else validatePreferences(request.preferences);
  }
  return transact(context.stateRoot, state => {
    state.conversationPreferences ??= {};
    const requestKey = `preferences:${key}:${request.requestId}`;
    const sha256 = digest(stable(request));
    if (request.operation === "configure") {
      const previous = state.requests[requestKey];
      if (previous) {
        if (previous.sha256 !== sha256) fail("request_conflict", "requestId was already used with different input");
        return previous.response;
      }
      if (request.reset) delete state.conversationPreferences[key];
      else state.conversationPreferences[key] = {...state.conversationPreferences[key], ...request.preferences};
    }
    const overrides = state.conversationPreferences[key] ?? {};
    const response = {schemaVersion: 1, ok: true, requestId: request.requestId ?? null, scope: "conversation",
      preferences: {...defaultPreferences, ...overrides}, overrides: {...overrides}, appliesTo: "new-tasks"};
    if (request.operation === "configure") state.requests[requestKey] = {sha256, response};
    return response;
  });
}
