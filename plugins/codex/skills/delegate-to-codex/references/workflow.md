# Default host workflow

Discuss the goal in the current conversation. Carry the user's chosen approach, constraints, scope and concrete acceptance checks into the handoff.

**Restatement.** Ask Codex to explain the intended outcome, affected scope, exclusions, assumptions and completion evidence. Compare its answer against the conversation. If it proposes fixing both findings 2 and 3 when only finding 3 was authorized, correct that exact point and ask again.

**Challenge.** Ask a question whose answer would reveal a misunderstanding. For concurrent writes, ask what could fail even if every serial test passes and which assertion would detect it. Only accept alignment after Codex describes the right scope and a meaningful check. Resolve implementation details together. Escalate a missing business decision to the user.

**Evidence.** Match the returned observations to each accepted criterion. “Tests passed” requires identifying the tests and the scenario they cover. Ask a read-only follow-up when more evidence is obtainable. Mark remaining checks as unmet or unverified.

**Review clarification.** The coordinating host should be able to explain each finding to the user. Use the original review and later clarifications together. Ask another specific question on the same thread when the mechanism, impact or evidence still needs explanation. If Codex withdraws a finding, carry the correction into the final review and preserve the other findings.

**Delivery.** Answer the original question in the host's own words. Lead with the decision or observable behavior, preserve the original finding numbers, distinguish measurements from inferences, and explain what remains unverified. Preserve the raw Codex response for audit.

Projects may specialize the questions, require more alignment rounds, select validation evidence and choose a reply format. The delegated prompt and selected target determine the work. Codex retains its native approval policy; the current host handles the pending decision relay.

## Pending decisions and settings

Follow `delegate-to-codex` for the full owner-bound approval relay. The current host agent reviews each `pendingDecisions` item's `params`, command, paths, impact and original authorization. The same worker process and turn stay waiting. Send `respond` with `requestId`, `taskId`, `jobId`, `expectedTurnId`, `decisionId` and `decision` (`approve`, `decline` or `cancel`), with `answers` or `content` when needed. Set `source: "user"` only for an actual user response. A response is not completion: continue to watch the same job; declining one action can let Codex continue. Never blindly approve, grant permanent permissions or fabricate identity/verification. Ask the user only for missing external information, authority beyond the existing scope, or their chosen user approval mode. Reuse answers already in the conversation.

Preserve native approval policy and omit `approvalPolicy` and `approvalsReviewer`; do not change global configuration or create a separate approval model. Approval defaults to `approvalMode: "host"`. Without an explicit selection, inherit local Codex defaults: omit `model` and `effort` from native requests. Natural-language requests in this conversation map to `preferences` (query) or `configure` with `requestId` and a `preferences` object containing only the explicitly selected fields. For example, `preferences: {"approvalMode":"user"}` changes only approval routing; `preferences: {"model":"gpt-6.2-sol"}` selects only the model and leaves effort unset unless already selected in this conversation. Choosing only effort likewise leaves model omitted unless already selected. `configure` with `reset: true` clears conversation overrides, restores local Codex defaults for model/effort and returns approval mode to host. These settings affect the next task (new tasks); explicit task `brief.model`, `brief.effort` and `brief.approvalMode` override only their corresponding fields. Already bound tasks keep their captured settings, including older explicit model/effort values. User mode requires the actual user's answer, then `respond` with `source: "user"`.
