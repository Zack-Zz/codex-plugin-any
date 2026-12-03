---
description: Assess the result of the identified shared Codex delegation
argument-hint: '[task-id] [job-id]'
disable-model-invocation: true
allowed-tools: Read, Bash(node:*), AskUserQuestion, Skill
---

Raw arguments:
`$ARGUMENTS`

Read `delegate-to-codex` and use its owner-bound shell marker from this original host conversation. Include the selected `file` or `directory` in public requests and a short distinct `requestId` for mutations; retry an unchanged request with the same ID. These selectors are mutually exclusive; ordinary file/directory requests allow all hash/version digest fields to be omitted. A single owned task can be selected by its path; when several tasks match, use `list` and their goals to select an explicit `taskId`. Supply a known `jobId` when referring to a particular round. An explicit reference must match this conversation and selected path. Do not infer the latest repository thread or fall back from a failed new-task lookup to legacy state.

Use `operation=result` with the selected file/directory and any explicit taskId/jobId. The host must assess the result against the accepted alignment/workflow and each acceptance check, validate material evidence, and present the decision, actual changes/checks and gaps in the user's language. Use followup for missing evidence and submit assess(review) before presenting the assessed answer. Do not forward raw output as the final answer or equate completed with accepted.

Only for a user explicitly asking about an old legacy job ID, the helper's `result <legacy-job-id> --json` is a read-only diagnostic path. Resolve the exact ID, distinguish legacy evidence from the shared task protocol, and assess it in the host. Its old verdict is not current acceptance. Do not forward its output verbatim or resume it. New work uses a new aligned shared task.

Before presenting the answer, submit `assess` with the host-authored review (answer and criterion/status/evidence checks) as specified by `delegate-to-codex`. Reply from that assessed answer; after actual delivery call `ack` with `delivery="delivered"` and `deliveredAnswer` equal to the exact answer actually sent. Never acknowledge at dispatch or merely because execution finished.

Handle `pendingDecisions` through `delegate-to-codex`: the current host reviews each request against the user's existing authorization, sends `respond` for the exact task/job/turn/decision, then continues watching the same job. An approval response does not establish completion. Honor this conversation's approval mode and model/effort settings; ask the user only when the shared workflow requires their information or decision.
