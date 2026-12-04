---
description: Cancel the identified shared Codex delegation in this conversation
argument-hint: '[task-id] [job-id]'
disable-model-invocation: true
allowed-tools: Read, Bash(node:*), AskUserQuestion, Skill
---

Raw arguments:
`$ARGUMENTS`

Read `delegate-to-codex` and use its owner-bound shell marker from this original host conversation. Include the selected `file` or `directory` in public requests and a short distinct `requestId` for mutations; retry an unchanged request with the same ID. These selectors are mutually exclusive; ordinary file/directory requests allow all hash/version digest fields to be omitted. A single owned task can be selected by its path; when several tasks match, use `list` and their goals to select an explicit `taskId`. Supply a known `jobId` when referring to a particular round. An explicit reference must match this conversation and selected path. Do not infer the latest repository thread or fall back from a failed new-task lookup to legacy state.

Use `operation=cancel` with the selected file/directory and explicit taskId/jobId when needed for the intended owned job. Report the actual cancellation status and any changes already made. If cancellation is uncertain, preserve the references and check status. Default execution writes directly in the original worktree, so edits may already be present. Cancellation does not undo those edits or mark review accepted. Only an explicitly isolated turn keeps unapplied changes in its temporary copy. Never kill an arbitrary PID or select a repository's latest job.

Legacy cancellation is disabled: old IDs support only explicit read-only status/result diagnostics. Report this limitation; do not reinterpret an old ID as a shared task or use the retired cancel helper.
