---
description: Check the identified shared Codex delegation in this conversation
argument-hint: '[task-id] [job-id]'
disable-model-invocation: true
allowed-tools: Read, Bash(node:*), AskUserQuestion, Skill
---

Raw arguments:
`$ARGUMENTS`

Read `delegate-to-codex` and use its owner-bound shell marker from this original host conversation. Include the selected `file` or `directory` in public requests and a short distinct `requestId` for mutations; retry an unchanged request with the same ID. These selectors are mutually exclusive; ordinary file/directory requests allow all hash/version digest fields to be omitted. A single owned task can be selected by its path; when several tasks match, use `list` and their goals to select an explicit `taskId`. Supply a known `jobId` when referring to a particular round. An explicit reference must match this conversation and selected path. Do not infer the latest repository thread or fall back from a failed new-task lookup to legacy state.

Use `operation=status` with the selected file/directory and any explicit taskId/jobId; use wait/watch from the shared skill when the user requested waiting. Present execution and delivery/acceptance state separately, with the specific references. Do not assume a completed job has passed host review. A running task's clarification uses the shared steering protocol, not a new legacy task.

Only for a user explicitly asking about an old legacy job ID, the helper's `status <legacy-job-id> --json` is a read-only diagnostic path. Resolve the exact ID, distinguish legacy evidence from the shared task protocol, and assess it in the host. Its old verdict is not current acceptance. Do not forward its output verbatim or resume it. New work uses a new aligned shared task.

Handle `pendingDecisions` through `delegate-to-codex`: the current host reviews each request against the user's existing authorization, sends `respond` for the exact task/job/turn/decision, then continues watching the same job. An approval response does not establish completion. Honor this conversation's approval mode and model/effort settings; ask the user only when the shared workflow requires their information or decision.
