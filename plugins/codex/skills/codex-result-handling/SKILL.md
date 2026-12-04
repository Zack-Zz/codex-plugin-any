---
name: codex-result-handling
description: Host acceptance and evidence handling for shared Codex delegation
user-invocable: false
---

# Codex Result Handling

Use `delegate-to-codex` in the original host conversation. Read results for the exact taskId/jobId retained there. Execution completion, delivery and host acceptance are separate facts. Compare actual evidence with every accepted scope and acceptance check; compilation proves compilation only.

- For direct execution, `differences.tracked: false` means no scoped copyback diff was generated; inspect the original worktree for actual edits. Changes may remain after errors or cancellation, which do not trigger rollback. Distinguish this from explicitly requested isolated execution and its applied files.
- Inspect material claims and file/line evidence. Preserve severity, original re-review numbering, uncertainty and verification limits. Report actual edits and touched files when supplied.
- For reviews, read reviewHistory and reconcile all findings with their later corrections. Continue focused followup questions with host-authored read-only prompts on the same thread until you can explain each issue, or identify the specific missing external evidence. Submit assess(review) before presenting the host-authored answer. Acknowledge only after confirmed delivery. Never assess or acknowledge a result version you did not inspect.
- Reply in the user's language with the requested decision or behavior first, then relevant checks and gaps. Do not forward raw worker output as the final answer.
- Review-only requests remain read-only. Findings do not grant edit permission. Continue repairs only inside an already applicable user grant.
- Failed, cancelled, malformed or uninvoked work needs an honest status and actionable error, never a substitute answer that suggests Codex completed the work. Point setup/auth errors to `/codex-plugin-any:setup`.
- Explicit legacy-ID diagnostics are read-only historical evidence. State that they were not produced through the current alignment and acceptance workflow. They do not become accepted merely because an old verdict says success.

Before presenting the answer, submit `assess` with the host-authored review (answer and criterion/status/evidence checks) as specified by `delegate-to-codex`. Reply from that assessed answer; call `ack` only after actual confirmed delivery, never at dispatch or merely because execution finished.

Handle `pendingDecisions` through `delegate-to-codex`: the current host reviews each request against the user's existing authorization, sends `respond` for the exact task/job/turn/decision, then continues watching the same job. An approval response does not establish completion. Honor this conversation's approval mode and model/effort settings; ask the user only when the shared workflow requires their information or decision.
