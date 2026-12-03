function invalid(message) {
  return Object.assign(new Error(message), { code: "invalid_native_decision" });
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function copyJson(value) {
  const seen = new Set();
  function validate(entry) {
    if (entry === null || typeof entry === "string" || typeof entry === "boolean") return;
    if (typeof entry === "number" && Number.isFinite(entry)) return;
    if (!entry || typeof entry !== "object" || seen.has(entry)) throw invalid("Content must contain only JSON values.");
    if (!Array.isArray(entry) && Object.getPrototypeOf(entry) !== Object.prototype && Object.getPrototypeOf(entry) !== null) {
      throw invalid("Content must contain only plain JSON objects.");
    }
    seen.add(entry);
    for (const child of Object.values(entry)) validate(child);
    seen.delete(entry);
  }
  validate(value);
  return JSON.parse(JSON.stringify(value));
}

function inputAnswers(params, request) {
  if (request.decision !== "approve") return { answers: {} };
  if (!Array.isArray(params.questions) || !isObject(request.answers)) throw invalid("Explicit answers to the requested questions are required.");
  const ids = new Set(params.questions.map(question => question.id));
  if (Object.keys(request.answers).some(id => !ids.has(id))) throw invalid("Answers include a question that Codex did not request.");
  const answers = params.questions.map(question => {
    const entry = request.answers[question.id];
    const values = Array.isArray(entry) ? entry : entry?.answers;
    if (!Array.isArray(values) || !values.length || values.some(value => typeof value !== "string" || !value.trim())) {
      throw invalid(`An explicit answer is required for question ${question.id}.`);
    }
    if (question.options?.length && !question.isOther && values.some(value => !question.options.some(option => option.label === value))) {
      throw invalid(`Answer is not an available option for question ${question.id}.`);
    }
    return [question.id, { answers: [...values] }];
  });
  return { answers: Object.fromEntries(answers) };
}

/**
 * Translate a host's explicit decision to the native response, never accepting
 * raw RPC results, policy amendments, session grants, or permission overrides.
 * For URL elicitations, approve means the user confirmed the external action
 * has completed; this mapper does not perform that action or attest identity.
 */
export function createDecisionResponse(method, params, request) {
  if (!isObject(request) || !["approve", "decline", "cancel"].includes(request.decision)) {
    throw invalid("Decision must be approve, decline, or cancel.");
  }
  const allowed = new Set(["decision",
    ...(method === "item/tool/requestUserInput" ? ["answers"] : []),
    ...(method === "mcpServer/elicitation/request" ? ["content"] : [])]);
  if (Object.keys(request).some(key => !allowed.has(key))) throw invalid("Unsupported decision fields; only this request's decision and user input are accepted.");
  const { decision } = request;
  const modern = decision === "approve" ? "accept" : decision;
  switch (method) {
    case "item/commandExecution/requestApproval":
      if (params.availableDecisions != null && (!Array.isArray(params.availableDecisions) || !params.availableDecisions.includes(modern))) {
        throw invalid(`Codex did not offer the ${modern} decision for this request.`);
      }
      return { decision: modern };
    case "item/fileChange/requestApproval":
    case "applyPatchApproval":
      if (decision === "approve" && params.grantRoot != null) throw invalid("Session write-root grants are not supported by this-request approval.");
      if (method === "item/fileChange/requestApproval") return { decision: modern };
      // Fall through to the legacy ReviewDecision encoding.
    case "execCommandApproval":
      return { decision: decision === "approve" ? "approved" : decision === "cancel" ? "abort" : { denied: { rejection: "Declined by user." } } };
    case "item/permissions/requestApproval": {
      if (decision !== "approve") return { permissions: {}, scope: "turn" };
      if (!isObject(params.permissions)) throw invalid("Codex did not provide a permission profile to approve.");
      const permissions = {};
      for (const key of ["network", "fileSystem"]) {
        if (params.permissions[key] != null) permissions[key] = copyJson(params.permissions[key]);
      }
      return { permissions, scope: "turn" };
    }
    case "item/tool/requestUserInput":
      return inputAnswers(params, request);
    case "mcpServer/elicitation/request": {
      if (decision !== "approve") return { action: decision, content: null, _meta: null };
      if (params.mode === "openai/userVerification") throw invalid("User verification must be completed by the user in a native supported flow.");
      if (params.mode === "url") {
        if (request.content != null) throw invalid("URL elicitation does not accept form content.");
        return { action: "accept", content: null, _meta: null };
      }
      if (!["form", "openai/form", "openaiForm"].includes(params.mode)) throw invalid("Unsupported MCP elicitation mode.");
      if (!Object.hasOwn(request, "content") || request.content === null) throw invalid("Accepted MCP forms require explicit user content.");
      if (params.mode === "form" && !isObject(request.content)) throw invalid("MCP form content must be an object.");
      return { action: "accept", content: copyJson(request.content), _meta: null };
    }
    default:
      throw invalid(`Unsupported native decision method: ${method}`);
  }
}
