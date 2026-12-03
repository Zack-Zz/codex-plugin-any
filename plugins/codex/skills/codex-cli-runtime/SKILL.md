---
name: codex-cli-runtime
description: Compatibility guidance for legacy Claude Codex runtime references
user-invocable: false
---

# Codex Runtime

All new Codex work uses `delegate-to-codex` in the original host conversation. Read that skill's workflow and owner-bound marker protocol. Start alignment with a selected absolute `file` or `directory`, a short `requestId` and the complete task in your own words: `{"operation":"align","directory":"/absolute/project","requestId":"scope-1","prompt":"Fix finding 3 and verify the two-request example."}`. An optional `kind`, such as `review`, identifies the business task; optional `brief.acceptance` adds observable checks and `brief.paths` narrows allowed paths relative to the worktree.

Complete two alignment rounds and `accept-alignment` before `start` or `continue`. If access is unspecified, Codex explains the intended review, answer or changes and the files involved during the same read-only goal calibration. The host checks its understanding and corrects gaps; the user does not confirm a plugin permission prompt. Start or continue the accepted task with its path or `taskId` and `requestId`, without repeating `userText`, access mode or authorization confirmation. Preserve the calibrated selection, path limits and writeback boundaries. Retain taskId/jobId, inspect result, use followup for missing evidence and assess(review) only after host acceptance.

The legacy rescue agent is a compatibility notice, not an executor. It must return control to the original host. Do not use old execution, implicit latest-thread resume, detached task workers, direct CLI calls or environment overrides to bypass the shared protocol. Preserve explicit model and effort selections through supported shared runtime fields. Use the installed Codex model provider and authentication; the shared workflow handles pending decisions in the original host conversation.

The companion only retains setup, session import, review-target selection and explicit legacy-ID read-only diagnostics. Diagnostics are evidence for the host to assess; they cannot resume work, cancel an unowned process or establish current acceptance. Surface setup failures and unsupported requests instead of hiding them.

Before presenting the answer, submit `assess` with the host-authored review (answer and criterion/status/evidence checks) as specified by `delegate-to-codex`. Reply from that assessed answer; call `ack` only after actual confirmed delivery, never at dispatch or merely because execution finished.

## Pending decisions and settings

Follow `delegate-to-codex` for the full owner-bound approval relay. The current host agent reviews each `pendingDecisions` item's `params`, command, paths, impact and original authorization. The same worker process and turn stay waiting. Send `respond` with `requestId`, `taskId`, `jobId`, `expectedTurnId`, `decisionId` and `decision` (`approve`, `decline` or `cancel`), with `answers` or `content` when needed. Set `source: "user"` only for an actual user response. A response is not completion: continue to watch the same job; declining one action can let Codex continue. Never blindly approve, grant permanent permissions or fabricate identity/verification. Ask the user only for missing external information, authority beyond the existing scope, or their chosen user approval mode. Reuse answers already in the conversation.

Preserve native approval policy and omit `approvalPolicy` and `approvalsReviewer`; do not change global configuration or create a separate approval model. Default execution uses `gpt-6.2-sol`, effort `max`, and `approvalMode: "host"`. Natural-language requests in this conversation map to `preferences` (query) or `configure` with `requestId` and `preferences: {approvalMode: "host" | "user", model, effort}`. `configure` with `reset: true` restores defaults. These settings affect the next task (new tasks); an explicit task `brief` overrides them. Already bound tasks keep their settings. User mode requires the actual user's answer, then `respond` with `source: "user"`.
