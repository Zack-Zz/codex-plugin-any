---
name: delegate-to-codex
description: Coordinate local Codex from the current host. Review a file or directory, delegate implementation, correct the scope and verify the evidence before answering in the host conversation.
---

# Coordinate a Codex task

You own the conversation, the interpretation of the user's goal and the final decision. Apply this workflow to every delegation, including reviews and Claude commands. Keep calibration between you and Codex. Ask the user when a decision needs information or authority only they have.

## Select a file or directory

Use `file` for one regular file or `directory` for a folder. A relative path is resolved against the native tool's working directory. Use "." for the current directory. Review the selected contents by default. If the user specifies a Git comparison or supplies a revision as context, carry it into the brief. A path alone is sufficient. For a file selection keep the exact file throughout dispatch, follow-up and delivery.

In the original conversation's Bash (Claude Code or ZCode) or run_command (Antigravity), send a one-line shell marker with one serialized JSON request. For example:

```sh
node -e "process.exit(78)" # codex-plugin-any {"schemaVersion":1,"operation":"workflow","file":"src/orders/handler.ts"}
```

The native hook supplies the conversation and resolves the selected path. Exit 78 means the hook did not run. Read the returned workflow and [default guidance](references/workflow.md). Use the returned absolute file or directory path on subsequent calls. For each mutation choose a short unique requestId. Retry the same action with the same requestId and payload after a missing receipt.

When there is one matching task, the selected path identifies it. When inspecting a particular answer or continuing a known task, pass its retained jobId or taskId. If the path matches several tasks, use the returned choices to identify the one the user meant. Another conversation's tasks are private. If a job is still running, wait or watch it before using its answer.

## Compose each prompt in the host

Write the top-level `prompt` for every `align` round, `start` or `continue`, `followup` and `steer`. Use the actual task, current phase, read-only intent or authorized write scope, concrete checks and relevant prior answers. Read the workflow guidance and decide what belongs in this message. The runtime sends a supplied prompt verbatim and prefers it over legacy `userText`, `brief.goal` and `question` fallbacks; it does not append a fixed workflow or task wrapper. Those fallback fields remain valid for existing callers.

When a phase prompt differs from the overall task, keep the actual task in `brief.goal` and its observable checks in `brief.acceptance` on the initial alignment. Later rounds retain that accepted task while their prompts ask the current question.

Alignment keeps the required rounds. When `brief.access` is omitted, the runtime asks for a structured response with `answer`, `deliverable` (`review`, `answer` or `changes`) and `paths`. In your prompt, ask for a substantive answer and worktree-relative paths for proposed changes. Use an empty `paths` array for a report or when the user requested the whole selected scope. The host still accepts the agreed brief before execution.

## Workspace and native permissions

Normally omit `brief.isolatedWorkspace` and `brief.permissionProfile`. Codex runs in the original worktree using its installed native permissions. Native settings determine actual file reads, writes, networking and approvals. Keep each prompt inside the selected task and accepted paths; these are authorization limits, not an operating-system boundary. A read-only prompt describes intended behavior without replacing native permission enforcement.

Only when the user explicitly asks for isolation, set `brief.isolatedWorkspace: true` for a temporary editable copy and scoped application after successful completion. Only when the user explicitly asks for a permission profile, set `brief.permissionProfile` to an existing named native Codex profile, including a built-in name such as `:read-only`. Do not invent a profile, change global settings or infer either option from a review task alone. Isolation and permission profiles are independent options.

Direct writes may remain after cancellation or an error; there is no automatic rollback. Direct results mark `differences.tracked: false`, so inspect the original worktree to identify changes. Isolated writes are applied only after success within the accepted paths; failed or cancelled isolated turns retain their changes in the copy.

## Align before formal work

1. Send **align** with a task prompt in your own words and a short requestId. Pass the file or directory named by the user, or use the current working directory. Include the intended outcome, exclusions and useful context in the prompt. When useful, add kind "review" or "adversarial-review", or supply explicit checks in brief.acceptance and worktree-relative limits in brief.paths. For example:

   ```json
   {"schemaVersion":1,"operation":"align","file":"src/orders/handler.ts","requestId":"orders-1","brief":{"goal":"Fix the lost update in this file.","acceptance":["Two overlapping requests preserve both updates."]},"prompt":"The task is to fix the lost update in this file. For this alignment turn, stay read-only and return the structured alignment response with the intended changes, paths and a check for two overlapping requests."}
   ```

   The first turn is read-only. Read its **result** and compare Codex's answer with what the user asked. For a general prompt Codex also describes its intended deliverable (review, answer or changes) and proposed paths in result.plan. Compare both with the instructions. The task is already delegated; only the host and Codex participate in this alignment.
2. If the scope or evidence is wrong, send **align** with a host-authored `prompt`, questionKind "correction" and the jobId you just read. State the correction, keep the round read-only and request the structured alignment response. Test the corrected understanding with a separate questionKind "challenge" and a new prompt. Even if the first reply is correct, ask a counterexample. For concurrent writes, ask what can go wrong while all serial tests pass. Continue until you agree and the project's minimum number of rounds is met.
3. Accept the challenge answer with **accept-alignment** and a short assessment. If the proposed work still differs from the prompt, ask Codex to correct it on the same thread. Start the accepted task with **start** or **continue**, the target path or taskId, a fresh requestId and a host-authored `prompt` for the accepted execution. State the requested work and its permitted read-only or write scope. Both edits and reviews use this same start. Codex retains its native approval policy; handle pending decisions through the approval relay below. Keep direct work within the agreed paths; optional isolated application uses those same limits. A changed goal goes through a fresh alignment on the same task.

## Handle approvals in this conversation

The current host agent is the default approver (`approvalMode: "host"`); do not create a separate approval model. Preserve the installed Codex provider and authentication and omit both `approvalPolicy` and `approvalsReviewer` on native thread and turn requests. This relay does not change the native approval policy or global configuration.

When `start`, `wait`, `watch` or `status` returns `pendingDecisions`, the same worker process and turn remain waiting. Inspect each decision's `params`, command, paths, impact and original authorization. Approve a suitable action directly from this host; decline an unsuitable action, or cancel the requested decision when appropriate. Never blindly approve, grant permanent permissions, bypass authentication or fabricate the user's identity or verification. Ask the user only for information or authority unavailable in the existing conversation, or when they selected user approval mode. Do not ask the same question repeatedly when the answer is already available.

Respond through the owner-bound marker with `operation: "respond"`, a fresh `requestId`, the retained `taskId`, `jobId`, `expectedTurnId`, and the pending `decisionId`. Set `decision` to `"approve"`, `"decline"` or `"cancel"`. Include `answers` or `content` when the request needs an answer. Use `source: "user"` only after actually collecting that user's response; do not label a host decision as a user response. For example:

```json
{"schemaVersion":1,"operation":"respond","requestId":"approve-1","taskId":"TASK","jobId":"JOB","expectedTurnId":"TURN","decisionId":"DECISION","decision":"approve"}
```

A response is not completion. Continue to watch the same job, handle subsequent pending decisions and assess its final result. Declining one action may allow Codex to continue with another approach. Do not restart the task just to answer an approval request. If the worker outcome is unknown, inspect its state before retrying execution.

## Apply conversation settings

Approval defaults to `approvalMode: "host"`. Without an explicit model or effort selection, inherit local Codex defaults: omit `model` and `effort` from native thread and turn requests. The approver remains the current host agent, whatever model the host conversation uses. A user can say “Ask me for approvals in this chat,” “Use gpt-6.2-sol,” “Use max effort,” or “Restore this chat's defaults.” Translate the request into the settings protocol rather than editing global host or Codex configuration.

Query with `{"schemaVersion":1,"operation":"preferences"}`. Send `configure` with only the explicitly selected fields in `preferences`. For example, `{"schemaVersion":1,"operation":"configure","requestId":"settings-1","preferences":{"approvalMode":"user"}}` changes only approval routing. Selecting only model uses `preferences: {"model":"gpt-6.2-sol"}` and leaves effort unset unless already selected in this conversation; selecting only effort uses `preferences: {"effort":"max"}` and leaves model omitted unless already selected. The allowed approval modes are `"host"` and `"user"`; user mode requires the actual user's answer for each pending decision. Reset with `{"schemaVersion":1,"operation":"configure","requestId":"settings-reset-1","reset":true}` to clear conversation overrides, restore local Codex defaults for model/effort and return approval mode to host. Use a new requestId for each changed update, and reuse it only for an identical retry.

Settings belong to this host conversation and apply to the next task (new tasks), not an already bound task or running turn. Explicit per-task `brief.model`, `brief.effort` and `brief.approvalMode` override only their corresponding fields. Already bound tasks keep their captured settings through alignment, execution and follow-up, including older explicit model/effort values. A project workflow cannot widen authorization through these settings.

## Understand the review before replying

Read the original findings and clarifications in the result receipt’s reviewHistory. Reviews classified during alignment also receive this history. To request it for another task, set includeReviewHistory to true on **result**. The history ends at the selected job. Keep the conversation with Codex internal.

For each material finding, explain to yourself which ordinary input or action triggers it, which code or condition causes it, what the user or caller would observe, and which evidence supports that explanation. Inspect the relevant source, diff or test when available. A label such as “race condition” or “tests passed” alone leaves a question open.

Ask **followup** on the same task with a host-authored read-only `prompt` about the first missing link. Read the answer and ask the next specific question if it still leaves a gap. For example, if two writes allegedly conflict, first ask which operations overlap, then ask whether the cited test exercises that order. Stop once you can explain the finding and its impact. When further progress requires an unavailable environment or an external decision, say exactly what remains unverified.

Reconcile later corrections with the original list. Keep the user's finding numbers, carry forward findings that still hold and correct any claim the new evidence overturned. For a re-review, give each requested item's current status. When no defects are confirmed, state what was checked. Write the final answer in the user's language and your host's style: lead with the decision they asked for, then describe the issues, evidence and practical consequences in terms they can follow. Choose the format to suit the findings.

## Check progress and deliver your decision

- Use **watch** as described in host.waitInstructions. For progress while work is active, start with afterProgressVersion=0 and then use progress.version. A watch without a progress cursor waits for completion. Use **steer** with the expectedTurnId from that job and a host-authored `prompt` to correct its direction within the agreed scope. When the user changes the goal or authority, stop the identified turn and recalibrate.
- In Antigravity, use `watch` and `result` as the read-only progress and history views throughout alignment, execution and evidence follow-ups. Keep the original desktop conversation link for after delivery. The task maintains one Codex connection until `ack` with `delivery: "delivered"`, confirmed interruption, or ten idle minutes between turns. The idle timer starts when a turn ends.
- After `ack` with `delivery: "delivered"`, use the top-level `desktopResume` receipt. Show the original Codex conversation link when `ready` is true. If handoff is pending, read `status` or `result` for that same job; if it reports an error, explain the error and keep the Antigravity result available. An explicitly isolated execution switches the Desktop working directory back to the original worktree. Desktop messages use native Codex permissions.
- If `start` or `continue` returns `thread_busy` with `recoverable: true`, explain that another Codex client owns the thread. Once the lock is released, send a fresh requestId using the same task and accepted alignment. A retry with the previous requestId retrieves the previous execution attempt. An unknown outcome still needs verification before another execution attempt.
- Read **result**. Check each criterion against an actual change, command, test condition or source location. If Codex says “tests passed,” ask **followup** which test exercised the requested behavior and what it asserted. Follow-ups use the same thread; write each follow-up prompt as a read-only evidence request. If a follow-up fails or is cancelled, use a fresh requestId to retry that question after the cause clears.
- Send **assess** for the result you inspected with review.answer in your own words and review.checks, one entry per criterion with its status (met, unmet or unverified) and evidence. Include the effect of missing evidence on your decision. Exact copies of an execution or follow-up answer are rejected.
- Present the assessed answer in the user's language and the host's style. Only when the host can confirm delivery, send **ack** with delivery "delivered" and deliveredAnswer equal to the answer actually sent. Report failures or unfinished verification plainly.
