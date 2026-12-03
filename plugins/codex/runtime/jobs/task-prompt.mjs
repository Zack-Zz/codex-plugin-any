// A planning reply describes the requested work. It never changes the local Codex approval policy.
export const planOutputSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    answer: {type: "string", description: "Your substantive answer to the host, in the language of the task."},
    deliverable: {type: "string", enum: ["review", "answer", "changes"], description: "The user's requested outcome. A review, diagnosis or proposed patch without applying it does not change files."},
    paths: {type: "array", items: {type: "string"}, description: "For changes, name the worktree-relative paths the task asks you to modify. Use an empty array for a report, or when the whole selected scope was requested."}
  },
  required: ["answer", "deliverable", "paths"]
};

export function planningReply(text) {
  let response;
  try { response = JSON.parse(text); } catch { return { output: text }; }
  if (!response || typeof response.answer !== "string") return {output: text};
  const { answer: output, deliverable, paths } = response;
  if (!["review", "answer", "changes"].includes(deliverable) || !Array.isArray(paths) ||
      paths.some(name => typeof name !== "string" || !name.trim()) || (deliverable !== "changes" && paths.length)) return {output};
  return {output, plan: {deliverable, paths}};
}
