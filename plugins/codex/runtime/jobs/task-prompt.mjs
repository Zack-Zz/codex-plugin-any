// A planning reply describes the requested work. It never changes the local Codex approval policy.
export const planOutputSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    answer: {type: "string"},
    deliverable: {type: "string", enum: ["review", "answer", "changes"]},
    paths: {type: "array", items: {type: "string"}}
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
