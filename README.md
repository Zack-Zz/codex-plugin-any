# Codex Plugin Any

English | [简体中文](README.zh-CN.md)

<img src="plugins/codex/assets/codex-plugin-any.png" width="80" alt="Codex Plugin Any icon" />

Discuss and plan in Claude Code, ZCode or Antigravity. Delegate work to local Codex in a specific Git worktree and have the same host check the result. The shared skill is **delegate-to-codex**. Claude also includes the upstream review, rescue, transfer and optional stop-review commands.

## Installation

Requirements for the shared task runtime are Node.js 18.18 or newer, Git, an available local Codex CLI and Python 3 on supported POSIX systems. Check the release's host verification record for the versions actually tested.

Once a stable version is published, use the existing **ai-code** marketplace:

- Claude Code: add `Zack-Zz/ai-code#main` once, refresh the marketplace, and install `codex-plugin-any@ai-code`.
- ZCode: add the [ai-code ZCode manifest](https://raw.githubusercontent.com/Zack-Zz/ai-code/refs/heads/main/marketplace.json). Refresh the personal marketplace, search for `codex-plugin-any`, and enable it.
- Antigravity: open the versioned `published/antigravity/codex-plugin-any/<version>/` directory in the [ai-code repository](https://github.com/Zack-Zz/ai-code) or use the native installer ZIP from the [source Releases](https://github.com/Zack-Zz/codex-plugin-any/releases). Official Marketplace discovery requires separate Google acceptance.

Start a new local conversation or reload the plugin. The host must enable its native pre-tool hook. For the new workflow, ask for the plugin explicitly if several delegation plugins are installed.

## Use and customize

Give the host a file or directory, for example “Have Codex review `src/orders/handler.ts` and tell me whether finding 3 is fixed.” In Claude Code, use `/codex-plugin-any:review src/orders/handler.ts` for one file or `/codex-plugin-any:review src/orders` for the directory. A path is sufficient. You can also name a comparison branch or commit when it matters.

The host checks what triggers each finding and what the evidence actually establishes. If Codex's explanation is unclear, the host asks focused questions in the same thread. It then reconciles corrections with the original findings and tells you which issues remain, why they matter and how they affect your decision.

Describe the complete task and select a file or directory. The host writes the prompt for every alignment round, execution, follow-up and steering message using the actual task, current phase, permitted read-only or write scope and useful prior answers. A supplied top-level `prompt` is sent to Codex verbatim. Before execution, Codex restates the goal and acceptance checks in at least two internal read-only turns. If access was not specified, it explains whether the result should be a review, an answer or changes, and which files are involved. The host corrects misunderstandings and tests the understanding with a counterexample, then starts the accepted task directly. You do not need to repeat your original wording, select an access mode or confirm a separate plugin permission question.

When Codex returns, the host checks each criterion. For an answer such as “tests passed,” the host asks which test covered the disputed behavior and what it asserted. The host then reports its own conclusion, evidence and remaining gaps. Raw Codex output stays available for inspection.

Ask “Have Codex review the previous items 2 and 3 in this worktree. Tell me whether the change is ready.” Then ask “Look at the concurrency condition in item 3 again.” For an edit, describe the desired result and target paths, for example “Fix finding 3 in `src/orders` and verify the two-request case.” The host continues the owned task with its saved scope and acceptance checks. Foreground and background support, native callbacks and model authentication depend on your installed host and Codex versions.

Add a plain UTF-8 Markdown file at `.codex-plugin-any/workflow.md` in the target worktree to customize handoff, evidence and reply style. For example:

```markdown
---
alignment_rounds: 3
---

## Handoff
Include the issue number and the selected approach.
## Acceptance
For a persistence change, report what happens after a page refresh.
## Reply
Keep the original finding numbers and list checks that did not run.
```

The optional header `alignment_rounds` sets a minimum (default 2). Add task-specific questions or change the reply format in the Markdown body. The host previews the combined workflow before dispatch and uses it to compose each prompt. Each job retains its snapshot; the runtime does not append the workflow to a supplied prompt. New alignments use the current file. Evidence follow-ups use the workflow captured for that execution. You can also change the packaged default in `skills/delegate-to-codex/references/workflow.md` when maintaining a fork. Optional task acceptance checks and narrower worktree-relative paths can be included in the host's brief. The selected file or directory and path limits describe the authorized task scope; they are not an operating-system access boundary. Workflow text cannot widen that authorization, publish a release, or select another conversation's jobs.

By default Codex works directly in the original worktree. Edits can already be present before a turn fails or is cancelled, and cancellation does not roll them back. Direct execution reports `differences.tracked: false`; inspect the worktree for the actual changes.

If you explicitly request isolation, the host sets `brief.isolatedWorkspace: true`. Codex then edits a temporary copy and applies changes within the accepted paths only after successful completion. The result lists applied files and recovery paths for original files. Failed or cancelled isolated turns report their changes without applying them to the original worktree. Ignored build dependencies are not copied into this optional snapshot.

Task receipts distinguish execution, evidence and delivery. A timed-out wait can be repeated for the same job. If the original turn's outcome is unknown, inspect its persisted state before starting any new write. If an installed host cannot return a background result to the original conversation, use foreground waiting or explicitly retrieve the job in that conversation.

## Development

[Host support and evidence](docs/host-support.md) · [Publishing guide](docs/publishing.md) · [Architecture and acceptance criteria (Chinese)](docs/design/2026-12-03-multi-host-codex-delegation.md)

## Claude commands

These commands run in the original Claude conversation. Delegation, scope correction and host assessment use the same workflow as ZCode and Antigravity.

| Command | Use |
| --- | --- |
| `/codex-plugin-any:review` | Read-only working tree or branch review. Use `--base main` to specify the comparison. The resolved target becomes part of the accepted brief. |
| `/codex-plugin-any:adversarial-review` | Read-only review of the selected target with a specific challenge, such as “would overlapping updates lose data?” |
| `/codex-plugin-any:rescue` | Delegate investigation or changes; carry the complete task and original decisions into goal calibration. Optional model/effort and path limits are chosen before execution. |
| `/codex-plugin-any:status`, `:result`, `:cancel` | Select an owned task in this conversation, inspect progress, check the evidence or cancel the active job. Old job IDs support explicit read-only diagnostics. |
| `/codex-plugin-any:transfer` | Import the Claude transcript into a Codex thread. Importing context does not start delegated execution. |
| `/codex-plugin-any:setup` | Check Codex availability and authentication, or enable/disable the optional Stop review. When enabled, the Stop hook asks Claude to coordinate the review in its current conversation. |

Examples:

```text
/codex-plugin-any:review --base main
/codex-plugin-any:adversarial-review --background check the concurrent-write case
/codex-plugin-any:rescue fix finding 3 only and verify the two-request example
/codex-plugin-any:setup --enable-review-gate
```

## Local Codex settings and approvals

The plugin uses the installed Codex CLI's model provider and authentication. Without an explicit selection, execution inherits local Codex defaults: native requests omit `model` and `effort`. The current host agent handles approvals by default (`approvalMode: "host"`); it does not start a separate approval model. Native `approvalPolicy` and `approvalsReviewer` fields remain omitted, preserving Codex's native approval policy. Global Codex and host configuration are unchanged.

You can say “Ask me for approvals in this chat,” “Use gpt-6.2-sol,” “Use max effort,” or “Restore this chat's defaults.” The host queries `preferences` or sends `configure` with a requestId and `preferences` containing only the explicitly selected fields: `approvalMode` (`"host"` or `"user"`), `model` and/or `effort`. An approval-only update does not select a model or effort; selecting only one of those leaves the other inherited unless already selected in this chat. `reset: true` clears conversation overrides, restores local Codex defaults for model/effort and returns approval mode to host. Settings apply to new tasks in this conversation. A task's explicit brief overrides only the corresponding fields; existing tasks retain their captured settings, including older model/effort selections.

When Codex requests approval, the same worker process and turn wait, and task receipts expose `pendingDecisions`. The host checks the request's parameters, command, paths, impact and your original authorization, then sends `respond` to approve, decline or cancel that specific decision. It asks you only for missing information or authority, or when you chose user mode. It reuses answers already in the conversation and never blindly approves, grants permanent permissions or fabricates identity or authentication. One response is not task completion: the host keeps watching, and Codex may continue after one action is declined.

The plugin inherits the installed Codex permissions by default and does not impose a permission profile or sandbox override. Native Codex settings determine actual file access, networking and approval requirements; a prompt asking for read-only work describes the task intent. Only when you explicitly request a profile does the host set `brief.permissionProfile` to an existing named native Codex profile, including a built-in name such as `:read-only`. Profile selection is separate from optional workspace isolation. The host checks any native approval request against the actual command, its effects and your existing authorization. For provider rejection, use the host's setup command or check local Codex sign-in. Foreground/background behavior and original-chat callbacks still require verification for your installed host version.

For a separate handoff of a Claude transcript to Codex, use `/codex-plugin-any:transfer`.
