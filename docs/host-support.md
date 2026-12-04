# Host verification

English | [简体中文](host-support.zh-CN.md)

For the 1.0.1 candidate on 2026-12-04, Codex CLI 0.173.0 on macOS ran the
packaged runtime against a loopback model provider. With the fixture account
configured for `gpt-6.2-astra` and `high`, the provider observed that pair
through alignment, execution and follow-up. A task that selected `gpt-6.2-sol`
and `medium` used those settings and resumed after host approval. The three
desktop hosts' live conversations remain outside this check.

Local macOS development checks for the 1.0.0 candidate on 2026-12-03. The release manifest keeps native acceptance pending until the shipped bytes have complete host evidence.

| Scope | Evidence | Still to verify |
| --- | --- | --- |
| Claude Code 2.1.296 | Native manifest validation. Local hook fixtures bind independent conversations and pass an owned job to the worker. | Desktop completion in the original chat. A headless Claude probe with a local model fixture reached the host permission classifier and stopped there. |
| ZCode 4.1.2, bundled CLI 0.18.3 | Native plugin validation and hook contract fixtures. | Implicit invocation, native tool rewriting and background callback in a desktop conversation. |
| Antigravity CLI 1.5.13 | Validator discovered one skill and one hook. Hook contract fixtures use the native conversation ID and tool arguments. | Desktop tool invocation, background notification, and delivery to the original conversation after reopening. |
| Codex CLI 0.173.0 | Real App Server, empty account directory and loopback Responses fixture. Read-only alignment, correction, challenge, a real OS-sandboxed edit, and an evidence follow-up reuse the same thread. A synthetic provider credential reaches only the fixture endpoint, the tool sees neither environment canary, and an unrelated configured MCP never starts. | User-provider authentication and configuration in each desktop host. |
| Shared delegation across all three hosts | Native-format hook fixtures go through conversation binding, a single-use ticket, the CLI and a simulated Codex. They cover a wrong first interpretation, correction, a counterexample, execution, evidence follow-up, host assessment and versioned delivery. A second conversation cannot read the result. | Each desktop model’s adherence to the questions and reply style, and automatic delivery in the original chat. |
| Directory review and recovery | Hook fixtures for all three packages complete a directory review and confirm the delivered text. Regression tests cover pre-dispatch worker exits, unrelated edits, evidence retries, cross-worktree authorization, copied answers and single-file prompt size. A real sandboxed Codex CLI with a local model fixture applied only the authorized file. | Live desktop model behavior, original-chat wake-up and delivery while the user is silent. |
| File targets and review follow-ups | Three packaged host fixtures exercised independent files, original-chat ownership and successive evidence questions. The runtime can return the original findings and subsequent corrections together. Two native Codex CLI runs with a loopback model verified scoped edits for file and directory selections. | How each real desktop host model explains ambiguous findings to a user. |
| Host approval and configured model | An extracted candidate ZIP used the real Codex CLI 0.173.0 with a loopback Responses fixture. A temporary file stayed unchanged while a command awaited approval. The same thread and turn ran the command after the host response; the fixture observed gpt-6.2-sol with max effort under the settings used at that time. Native-format fixtures for all hosts exercised approvals and chat settings. | Inheritance of local model/effort defaults in the current candidate, live desktop judgment, manual settings and background wake-up. |
| Publication | Local packaging against the pinned ai-code revision, independent content verification and standalone imports. | First protected GitHub build/publish, marketplace readback, and search/install from the published marketplace. |

The current approval contract keeps the worker and turn waiting, exposes `pendingDecisions` and accepts `respond` from the current host after it checks each request. Approval defaults to `approvalMode: "host"`. Without an explicit selection, inherit local Codex defaults: native requests omit `model` and `effort`. Conversation `preferences` / `configure` update only the explicitly selected fields for new tasks; a task brief overrides only corresponding fields. An approval-only update leaves model/effort inherited, and selecting only model or effort leaves the other inherited unless already selected in this chat. `reset: true` clears conversation overrides, restores local Codex defaults for model/effort and returns approval mode to host. Existing tasks retain their captured settings, including older model/effort selections. The historical fixture observation above does not verify the current inheritance behavior. These protocol and guidance changes do not establish real desktop approval, configuration changes by natural language, original-chat callbacks or authentication acceptance; those remain to be verified on all three hosts.

Run `npm test` for protocol fixtures. Run `npm run test:native` separately where the OS permits Codex to start its sandbox. Linux support depends on a working Codex sandbox. The shared execution path currently supports POSIX systems with Python 3 and fcntl. Back up or retain your original Claude installation if you use upstream commands on another platform.
