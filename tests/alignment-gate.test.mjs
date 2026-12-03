import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { executeOperation } from "../plugins/codex/runtime/jobs/engine.mjs";
import { installDelegationCodex } from "./delegation-runtime-fixture.mjs";

const bin = fs.mkdtempSync(path.join(os.tmpdir(), "alignment-bin-"));
installDelegationCodex(bin);
process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`;
process.env.CODEX_HOME = bin;
test.after(() => fs.rmSync(bin, { recursive: true, force: true }));
function fixture(t, transform) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "alignment-gate-"));
  const worktreeRoot = path.join(root, "project");
  fs.mkdirSync(worktreeRoot);
  fs.writeFileSync(path.join(worktreeRoot, "allowed.txt"), "original\n");
  if (transform) {
    const localBin = path.join(root, "bin");
    installDelegationCodex(localBin);
    const executable = path.join(localBin, "codex");
    fs.writeFileSync(executable, transform(fs.readFileSync(executable, "utf8")));
    const previousPath = process.env.PATH;
    process.env.PATH = `${localBin}${path.delimiter}${previousPath}`;
    t.after(() => { process.env.PATH = previousPath; });
  }
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { hostId: "claude", conversationId: "alignment", worktreeRoot, stateRoot: path.join(root, "state"),
    workflow: { defaultText: "Verify evidence", projectText: "Preserve edits", sha256: "snapshot", source: "test" } };
}
const brief = { goal: "Inspect the request", acceptance: ["Explain the evidence"], access: { mode: "read-only" } };
const options = { timeoutMs: 15000 };
const reference = (job) => ({ taskId: job.taskId, jobId: job.jobId, resultVersion: job.resultVersion });
async function aligned(context, overrides = {}) {
  const first = await executeOperation({ operation: "align", requestId: "align-1", userText: "Investigate", brief, workflowSha256: "snapshot", ...options, ...overrides }, context);
  assert.equal(first.status, "completed", JSON.stringify(first));
  const second = await executeOperation({ operation: "align", requestId: "align-2", ...reference(first), question: "Test the interpretation against a counterexample", ...options }, context);
  assert.equal(second.status, "completed", JSON.stringify(second));
  return { first, second };
}
async function accepted(context, overrides) {
  const rounds = await aligned(context, overrides);
  const approval = await executeOperation({ operation: "accept-alignment", requestId: "accept", ...reference(rounds.second), assessment: "The corrected goal and checks match the user request" }, context);
  assert.equal(approval.ok, true, JSON.stringify(approval));
  assert.ok(approval.alignmentVersion);
  return { ...rounds, approval };
}

test("formal execution cannot bypass the alignment gate", async (t) => {
  const context = fixture(t);
  const result = await executeOperation({ operation: "start", requestId: "bypass", userText: "Investigate", access: { mode: "read-only" }, ...options }, context);
  assert.equal(result.code, "alignment_required");
});

test("two successful version-bound rounds precede approval and one execution", async (t) => {
  const context = fixture(t);
  const first = await executeOperation({ operation: "align", requestId: "align-1", userText: "Investigate", brief, workflowSha256: "snapshot", ...options }, context);
  assert.equal(first.status, "completed");
  const early = await executeOperation({ operation: "accept-alignment", requestId: "early", ...reference(first), assessment: "Looks right" }, context);
  assert.equal(early.code, "alignment_required");
  const stale = await executeOperation({ operation: "align", requestId: "stale", ...reference(first), resultVersion: "old", question: "Check again", ...options }, context);
  assert.equal(stale.code, "result_changed");
  const second = await executeOperation({ operation: "align", requestId: "align-2", ...reference(first), question: "Check a counterexample", ...options }, context);
  assert.equal(second.threadId, first.threadId);
  const approvalRequest = { operation: "accept-alignment", requestId: "accept", ...reference(second), assessment: "Matches the stated goal" };
  const approval = await executeOperation(approvalRequest, context);
  assert.equal(approval.ok, true);
  assert.equal((await executeOperation(approvalRequest, context)).alignmentVersion, approval.alignmentVersion);
  const request = { operation: "start", requestId: "execute", taskId: first.taskId, alignmentVersion: approval.alignmentVersion, ...options };
  const execution = await executeOperation(request, context);
  assert.equal(execution.status, "completed");
  assert.equal(execution.phase, "execution");
  assert.equal(execution.threadId, first.threadId);
  assert.equal((await executeOperation(request, context)).jobId, execution.jobId);
  assert.equal((await executeOperation({ ...request, requestId: "repeat" }, context)).code, "alignment_required");
});

test("changed brief resets successful rounds, preserves thread and invalidates approval", async (t) => {
  const context = fixture(t);
  const { second, approval } = await accepted(context);
  const changed = await executeOperation({ operation: "align", requestId: "new-goal", ...reference(second), userText: "Investigate", brief: { ...brief, goal: "Inspect a new goal" }, workflowSha256: "snapshot", ...options }, context);
  assert.equal(changed.status, "completed");
  assert.equal(changed.threadId, second.threadId);
  const old = await executeOperation({ operation: "start", requestId: "old", taskId: second.taskId, alignmentVersion: approval.alignmentVersion, ...options }, context);
  assert.equal(old.code, "alignment_required");
  const early = await executeOperation({ operation: "accept-alignment", requestId: "new-early", ...reference(changed), assessment: "Correct" }, context);
  assert.equal(early.code, "alignment_required");
});

test("formal execution uses the agreed scope without repeating the user instruction or access", async (t) => {
  const context = fixture(t);
  const writableBrief = { ...brief, access: { mode: "workspace-write", paths: ["allowed.txt"] } };
  const { approval } = await accepted(context, { brief: writableBrief });
  const base = { operation: "start", taskId: approval.taskId, alignmentVersion: approval.alignmentVersion, ...options };
  for (const [index, changes] of [ { userText: "Different", access: writableBrief.access }, { userText: "Investigate", access: { mode: "workspace-write", paths: ["."] } }, { userText: "Investigate", access: writableBrief.access, prompt: "Another task" } ].entries()) {
    const rejected = await executeOperation({ ...base, requestId: `reject-${index}`, ...changes }, context);
    assert.equal(rejected.ok, false, JSON.stringify(rejected));
  }
  const execution = await executeOperation({ ...base, requestId: "write" }, context);
  assert.equal(execution.status, "completed", JSON.stringify(execution));
});

test("followup is version-bound read-only evidence and delivered ack requires criteria", async (t) => {
  const context = fixture(t);
  const { second, approval } = await accepted(context);
  assert.equal((await executeOperation({ operation: "ack", requestId: "ack-align", ...reference(second), delivery: "delivered", review: { answer: "Done", checks: [{ criterion: brief.acceptance[0], status: "met", evidence: "Text" }] } }, context)).ok, false);
  const execution = await executeOperation({ operation: "start", requestId: "execute", taskId: approval.taskId, alignmentVersion: approval.alignmentVersion, ...options }, context);
  const followupRequest = { operation: "followup", requestId: "followup", ...reference(execution), question: "Which evidence supports the conclusion?", ...options };
  assert.equal((await executeOperation({ ...followupRequest, requestId: "bad-version", resultVersion: "old" }, context)).code, "result_changed");
  assert.equal((await executeOperation({ ...followupRequest, requestId: "write-evidence", access: { mode: "workspace-write" } }, context)).ok, false);
  const { workflow: _workflow, ...followupContext } = context;
  const followup = await executeOperation(followupRequest, followupContext);
  assert.equal(followup.status, "completed");
  assert.equal(followup.threadId, execution.threadId);
  assert.equal(followup.phase, "followup");
  const ack = { operation: "ack", requestId: "ack", ...reference(followup), delivery: "delivered" };
  assert.equal((await executeOperation(ack, context)).ok, false);
  assert.equal((await executeOperation({ ...ack, requestId: "missing", review: { answer: "Done", checks: [] } }, context)).ok, false);
  const review = { answer: "Evidence supports the answer", checks: [{ criterion: brief.acceptance[0], status: "met", evidence: "The Codex answer cites the inspected data" }] };
  assert.equal((await executeOperation({ ...ack, requestId: "direct-review", review }, context)).ok, false);
  const assessment = await executeOperation({ operation: "assess", requestId: "assess", ...reference(followup), review }, context);
  assert.equal(assessment.ok, true);
  ack.assessmentVersion = assessment.assessment.assessmentVersion;
  assert.equal((await executeOperation({ ...ack, requestId: "changed-answer", review: { ...review, answer: "A different answer" } }, context)).ok, false);
  const delivered = await executeOperation({ ...ack, review }, context);
  assert.equal(delivered.delivery.outcome, "delivered");
  assert.deepEqual(delivered.delivery.review, review);
  const result = await executeOperation({ operation: "result", ...reference(followup) }, context);
  assert.ok(result.result.output.trim());
  assert.equal(result.result.executionConfiguration.isolatedCopy, false);
});

for (const kind of ["review", "adversarial-review"]) {
  test(`${kind} result preserves all findings and corrections across evidence rounds`, async t => {
    const original = "Finding 1: overlapping writes can lose an update. Finding 2: the read path skips ownership checks.";
    const firstAnswer = "Finding 1 remains open: the existing test only writes serially.";
    const correction = "Correction to finding 2: ownedTask checks the host owner before reading; withdraw finding 2.";
    const context = fixture(t, script => script
      .replace('"Only a serial test ran; there is no overlapping-write assertion."', `(state.evidenceTurns = (state.evidenceTurns || 0) + 1) === 1 ? ${JSON.stringify(firstAnswer)} : ${JSON.stringify(correction)}`)
      .replace('  state.starts++;', `  answer = ${JSON.stringify(original)}; state.starts++;`));
    const { approval } = await accepted(context, { brief: { ...brief, kind } });
    const execution = await executeOperation({ operation: "start", requestId: "execute", taskId: approval.taskId, alignmentVersion: approval.alignmentVersion, ...options }, context);
    const firstQuestion = "Which test proves finding 1 under overlapping writes?";
    const first = await executeOperation({ operation: "followup", requestId: "evidence-1", ...reference(execution), question: firstQuestion, ...options }, context);
    const secondQuestion = "Does ownedTask already invalidate finding 2?";
    const latest = await executeOperation({ operation: "followup", requestId: "evidence-2", ...reference(first), question: secondQuestion, ...options }, context);
    // A host holding only the latest receipt can reconstruct the complete review.
    const result = await executeOperation({ operation: "result", ...reference(latest) }, context);
    assert.deepEqual(result.reviewHistory, [
      { jobId: execution.jobId, phase: "execution", status: "completed", question: null, output: original },
      { jobId: first.jobId, phase: "followup", status: "completed", question: firstQuestion, output: firstAnswer },
      { jobId: latest.jobId, phase: "followup", status: "completed", question: secondQuestion, output: correction },
    ]);
    assert.equal(result.result.output, correction);
    const review = { answer: "Finding 1 still blocks merging until overlapping writes are tested. Finding 2 is withdrawn because ownedTask enforces host ownership.",
      checks: [{ criterion: brief.acceptance[0], status: "unverified", evidence: "The original finding 1 and its first follow-up expose a missing overlap test; the second follow-up corrects finding 2." }] };
    const assessed = await executeOperation({ operation: "assess", requestId: "synthesize-review", ...reference(latest), review }, context);
    assert.equal(assessed.ok, true, JSON.stringify(assessed));
    assert.deepEqual(assessed.assessment.checks, review.checks);
    assert.equal(assessed.assessment.answer, review.answer);
    const earlier = await executeOperation({ operation: "result", ...reference(first) }, context);
    assert.deepEqual(earlier.reviewHistory, result.reviewHistory.slice(0, 2));
    const otherOwner = await executeOperation({ operation: "result", ...reference(latest) }, { ...context, conversationId: "another-conversation" });
    assert.equal(otherOwner.code, "not_found");
    assert.equal(otherOwner.reviewHistory, undefined);
  });
}

test("untyped results opt into review history bounded by their selected execution", async t => {
  const context = fixture(t);
  const { approval } = await accepted(context);
  const execution = await executeOperation({ operation: "start", requestId: "execute", taskId: approval.taskId, alignmentVersion: approval.alignmentVersion, ...options }, context);
  const first = await executeOperation({ operation: "followup", requestId: "evidence-1", ...reference(execution), question: "Explain the original evidence", ...options }, context);
  assert.equal((await executeOperation({ operation: "result", ...reference(first) }, context)).reviewHistory, undefined);
  const optedIn = await executeOperation({ operation: "result", ...reference(first), includeReviewHistory: true }, context);
  assert.deepEqual(optedIn.reviewHistory?.map(round => round.jobId), [execution.jobId, first.jobId]);
  const executionOnly = await executeOperation({ operation: "result", ...reference(execution), includeReviewHistory: true }, context);
  assert.deepEqual(executionOnly.reviewHistory?.map(round => round.jobId), [execution.jobId]);

  const restated = await executeOperation({ operation: "align", requestId: "fresh-alignment", taskId: execution.taskId, userText: "Investigate again", brief, workflowSha256: "snapshot", ...options }, context);
  const challenged = await executeOperation({ operation: "align", requestId: "fresh-challenge", ...reference(restated), question: "Challenge the new execution", ...options }, context);
  const acceptedAgain = await executeOperation({ operation: "accept-alignment", requestId: "fresh-accept", ...reference(challenged), assessment: "The host accepts this fresh execution" }, context);
  const fresh = await executeOperation({ operation: "start", requestId: "fresh-execution", taskId: execution.taskId, alignmentVersion: acceptedAgain.alignmentVersion, ...options }, context);
  const latest = await executeOperation({ operation: "followup", requestId: "fresh-evidence", ...reference(fresh), question: "Explain only this new execution", ...options }, context);
  const freshResult = await executeOperation({ operation: "result", ...reference(latest), includeReviewHistory: true }, context);
  assert.deepEqual(freshResult.reviewHistory?.map(round => round.jobId), [fresh.jobId, latest.jobId]);
  const historical = await executeOperation({ operation: "result", ...reference(first), includeReviewHistory: true }, context);
  assert.deepEqual(historical.reviewHistory, optedIn.reviewHistory);
  const alignment = await executeOperation({ operation: "result", ...reference(challenged), includeReviewHistory: true }, context);
  assert.equal(alignment.reviewHistory, undefined);
});

test("delivery and retries bind the exact host assessment, including after reassessment", async t => {
  const context = fixture(t);
  const { approval } = await accepted(context);
  const execution = await executeOperation({ operation: "start", requestId: "execute", taskId: approval.taskId, alignmentVersion: approval.alignmentVersion, ...options }, context);
  const ref = reference(execution);
  const checks = [{ criterion: brief.acceptance[0], status: "unverified", evidence: "Missing an overlapping-write test." }];
  const firstRequest = { operation: "assess", requestId: "first", ...ref, review: { answer: "Hold the merge.", checks } };
  const first = await executeOperation(firstRequest, context);
  assert.match(first.assessment.assessmentVersion ?? "", /^[a-f0-9]{64}$/);
  const confirm = { operation: "ack", requestId: "confirm", ...ref, delivery: "delivered", assessmentVersion: first.assessment.assessmentVersion };
  assert.equal((await executeOperation(confirm, context)).delivery.assessmentVersion, first.assessment.assessmentVersion);
  const second = await executeOperation({ ...firstRequest, requestId: "second", review: { answer: "Finding 3 remains open pending a concurrent test.", checks } }, context);
  assert.equal(second.ok, true);
  assert.notEqual(second.assessment.assessmentVersion, first.assessment.assessmentVersion);
  assert.equal(second.delivery, null);
  assert.equal((await executeOperation(firstRequest, context)).code, "result_changed");
  assert.equal((await executeOperation(confirm, context)).code, "result_changed");
  assert.equal((await executeOperation({ ...confirm, requestId: "new-stale" }, context)).code, "result_changed");
  assert.equal((await executeOperation({ ...confirm, requestId: "missing", assessmentVersion: undefined }, context)).ok, false);
  assert.equal((await executeOperation({ ...confirm, requestId: "current", assessmentVersion: second.assessment.assessmentVersion }, context)).ok, true);
});

test("delivery can be assessed before final output and a followup invalidates that assessment", async (t) => {
  const context = fixture(t);
  const { approval } = await accepted(context);
  const execution = await executeOperation({ operation: "start", requestId: "execute", taskId: approval.taskId, alignmentVersion: approval.alignmentVersion, ...options }, context);
  const raw = await executeOperation({ operation: "result", ...reference(execution) }, context);
  const review = { answer: "This answers the request with a stated verification gap", checks: [{ criterion: brief.acceptance[0], status: "unverified", evidence: "Only static source evidence is available; live verification remains missing" }] };
  const request = { operation: "assess", requestId: "assess", ...reference(execution), review };
  assert.equal((await executeOperation({ ...request, requestId: "copy", review: { ...review, answer: raw.result.output } }, context)).ok, false);
  const assessed = await executeOperation(request, context);
  assert.equal(assessed.ok, true);
  assert.equal(assessed.assessment.answer, review.answer);
  assert.equal(assessed.delivery, null);
  const delivered = await executeOperation({ operation: "ack", requestId: "ack", ...reference(execution), delivery: "delivered", assessmentVersion: assessed.assessment.assessmentVersion }, context);
  assert.equal(delivered.delivery.review.answer, review.answer);
  const followup = await executeOperation({ operation: "followup", requestId: "followup", ...reference(execution), question: "Obtain the missing evidence", ...options }, context);
  assert.equal(followup.assessment, null);
  assert.equal((await executeOperation({ ...request, requestId: "old-assessment" }, context)).ok, false);
  assert.equal((await executeOperation(request, context)).code, "result_changed");
  assert.equal((await executeOperation({ operation: "ack", requestId: "ack", ...reference(execution), delivery: "delivered", assessmentVersion: assessed.assessment.assessmentVersion }, context)).code, "result_changed");
  assert.equal((await executeOperation({ operation: "status", ...reference(execution) }, context)).assessment, null);
});

test("assessment rejects raw output from every round in the current execution chain", async t => {
  const context = fixture(t, script => script.replace('"Only a serial test ran; there is no overlapping-write assertion."', '"Evidence round " + (state.evidenceTurns = (state.evidenceTurns || 0) + 1)'));
  const { approval } = await accepted(context);
  const execution = await executeOperation({ operation: "start", requestId: "execute", taskId: approval.taskId, alignmentVersion: approval.alignmentVersion, ...options }, context);
  const first = await executeOperation({ operation: "followup", requestId: "evidence-1", ...reference(execution), question: "Which checks ran?", ...options }, context);
  const latest = await executeOperation({ operation: "followup", requestId: "evidence-2", ...reference(first), question: "Which gaps remain?", ...options }, context);
  const checks = [{ criterion: brief.acceptance[0], status: "unverified", evidence: "The serial test does not establish concurrent behavior." }];
  const request = { operation: "assess", ...reference(latest) };
  for (const [index, round] of [execution, first, latest].entries()) {
    const raw = await executeOperation({ operation: "result", ...reference(round) }, context);
    const rejected = await executeOperation({ ...request, requestId: `copy-${index}`, review: { answer: `\n${raw.result.output}\n`, checks } }, context);
    assert.equal(rejected.code, "invalid_request", JSON.stringify(rejected));
  }
  const assessed = await executeOperation({ ...request, requestId: "synthesize", review: { answer: "Finding 3 remains unverified because only a serial test ran.", checks } }, context);
  assert.equal(assessed.ok, true, JSON.stringify(assessed));
  assert.deepEqual(assessed.assessment.checks, checks);

  // A fresh alignment/execution starts a new evidence chain on the same thread.
  const restated = await executeOperation({ operation: "align", requestId: "fresh-alignment", taskId: execution.taskId, userText: "Investigate", brief, workflowSha256: "snapshot", ...options }, context);
  const challenged = await executeOperation({ operation: "align", requestId: "fresh-challenge", ...reference(restated), question: "Challenge the new execution", ...options }, context);
  const restarted = await executeOperation({ operation: "accept-alignment", requestId: "fresh-accept", ...reference(challenged), assessment: "The host accepts this fresh execution" }, context);
  assert.equal(restarted.ok, true, JSON.stringify(restarted));
  const fresh = await executeOperation({ operation: "start", requestId: "fresh-execution", taskId: execution.taskId, alignmentVersion: restarted.alignmentVersion, ...options }, context);
  const oldRaw = await executeOperation({ operation: "result", ...reference(first) }, context);
  assert.equal((await executeOperation({ operation: "assess", requestId: "old-chain-text", ...reference(fresh), review: { answer: oldRaw.result.output, checks } }, context)).ok, true);
});

for (const status of ["failed", "interrupted"]) {
  for (const source of ["latest", "successful"]) {
    test(`${status} evidence followup retries from ${source} evidence without executing again`, async t => {
      const context = fixture(t, script => script
        .replace('"Only a serial test ran; there is no overlapping-write assertion."', '"Evidence round " + (state.evidenceTurns = (state.evidenceTurns || 0) + 1)')
        .replace('    done();', `    state.lastEvidencePrompt = text; save(); done(followup && state.evidenceTurns <= 3 && state.evidenceTurns >= 2 ? "${status}" : "completed");`));
      const { approval } = await accepted(context);
      const execution = await executeOperation({ operation: "start", requestId: "execute", taskId: approval.taskId, alignmentVersion: approval.alignmentVersion, ...options }, context);
      const successful = await executeOperation({ operation: "followup", requestId: "evidence-1", ...reference(execution), question: "Which checks ran?", ...options }, context);
      const failed = await executeOperation({ operation: "followup", requestId: "evidence-2", ...reference(successful), question: "Find the missing overlap assertion", ...options }, context);
      assert.equal(failed.status, status === "interrupted" ? "cancelled" : "failed");
      assert.equal((await executeOperation({ operation: "followup", requestId: "too-old", ...reference(execution), question: "Skip successful evidence", ...options }, context)).code, "alignment_required");
      const previous = source === "latest" ? failed : successful;
      const secondFailed = await executeOperation({ operation: "followup", requestId: "retry-1", ...reference(previous), question: "Retry the missing assertion lookup", ...options }, context);
      assert.equal(secondFailed.status, failed.status, JSON.stringify(secondFailed));
      const prior = source === "latest" ? secondFailed : successful;
      const retryRequest = { operation: "followup", requestId: "retry-2", ...reference(prior), question: "Report the exact remaining gap", ...options };
      const retry = await executeOperation(retryRequest, context);
      assert.equal(retry.status, "completed", JSON.stringify(retry));
      assert.equal(retry.phase, "followup");
      assert.equal(retry.threadId, execution.threadId);
      assert.equal((await executeOperation(retryRequest, context)).jobId, retry.jobId);
      const state = JSON.parse(fs.readFileSync(path.join(context.stateRoot, "state.json"), "utf8"));
      const task = state.tasks[execution.taskId];
      const effective = task.jobs.at(-1).request;
      const raw = await executeOperation({ operation: "result", ...reference(prior) }, context);
      assert.deepEqual(effective.previous, { jobId: prior.jobId, resultVersion: prior.resultVersion, output: raw.result.output });
      assert.equal(effective.question, retryRequest.question);
      assert.deepEqual(effective.access, { mode: "read-only" });
      assert.equal(task.jobs.filter(job => job.phase === "execution").length, 1);
      assert.equal((await executeOperation({ operation: "start", requestId: "repeat-execution", taskId: task.taskId, alignmentVersion: approval.alignmentVersion, ...options }, context)).code, "alignment_required");
      const freshAlignment = await executeOperation({ operation: "align", requestId: "new-alignment", taskId: task.taskId, userText: "Another request", brief, workflowSha256: "snapshot", ...options }, context);
      assert.equal(freshAlignment.status, "completed");
      assert.equal((await executeOperation({ ...retryRequest, requestId: "old-chain-retry" }, context)).code, "alignment_required");
    });
  }
}

test("deliveredAnswer confirms only the current exact assessed answer", async t => {
  const context = fixture(t);
  const { approval } = await accepted(context);
  const execution = await executeOperation({ operation: "start", requestId: "execute", taskId: approval.taskId, alignmentVersion: approval.alignmentVersion, ...options }, context);
  const checks = [{ criterion: brief.acceptance[0], status: "unverified", evidence: "No overlapping-write assertion was found." }];
  const assess = answer => ({ operation: "assess", requestId: answer, ...reference(execution), review: { answer, checks } });
  const first = await executeOperation(assess("The concurrent behavior remains unverified."), context);
  const ack = { operation: "ack", requestId: "delivered-text", ...reference(execution), delivery: "delivered", deliveredAnswer: first.assessment.answer };
  const delivered = await executeOperation(ack, context);
  assert.equal(delivered.ok, true, JSON.stringify(delivered));
  assert.equal(delivered.delivery.assessmentVersion, first.assessment.assessmentVersion);
  assert.deepEqual(delivered.delivery.review, { answer: first.assessment.answer, checks });
  assert.equal((await executeOperation(ack, context)).ok, true);
  assert.equal((await executeOperation({ ...ack, requestId: "different-text", deliveredAnswer: "Another answer" }, context)).code, "result_changed");
  assert.equal((await executeOperation({ ...ack, requestId: "wrong-hash", assessmentVersion: "old" }, context)).code, "result_changed");
  const second = await executeOperation(assess("Hold finding 3 until the concurrent test runs."), context);
  assert.equal((await executeOperation(ack, context)).code, "result_changed");
  assert.equal((await executeOperation({ ...ack, requestId: "old-text" }, context)).code, "result_changed");
  assert.equal((await executeOperation({ ...ack, requestId: "old-version", deliveredAnswer: second.assessment.answer, assessmentVersion: first.assessment.assessmentVersion }, context)).code, "result_changed");
  assert.equal((await executeOperation({ ...ack, requestId: "current-hash-wrong-text", assessmentVersion: second.assessment.assessmentVersion }, context)).code, "result_changed");
  assert.equal((await executeOperation({ ...ack, requestId: "current-text", deliveredAnswer: second.assessment.answer }, context)).ok, true);
});

test("project workflow can require more than two successful alignment rounds", async (t) => {
  const context = fixture(t);
  context.workflow.alignmentRounds = 3;
  const { second } = await aligned(context);
  const rejected = await executeOperation({ operation: "accept-alignment", requestId: "too-early", ...reference(second), assessment: "Correct" }, context);
  assert.equal(rejected.code, "alignment_required");
  assert.match(rejected.message, /3/);
  const third = await executeOperation({ operation: "align", requestId: "third", ...reference(second), question: "Check one more independent counterexample", ...options }, context);
  assert.equal((await executeOperation({ operation: "accept-alignment", requestId: "accept", ...reference(third), assessment: "All three rounds support the interpretation" }, context)).ok, true);
});

test("empty alignment answers cannot count as a successful round", async (t) => {
  const context = fixture(t, script => script.replace('text:answer || "Evidence for " + turn', 'text:""'));
  const first = await executeOperation({ operation: "align", requestId: "align", userText: "Investigate", brief, workflowSha256: "snapshot", ...options }, context);
  assert.equal(first.status, "failed");
  assert.equal(first.code, "alignment_empty");
  assert.equal((await executeOperation({ operation: "accept-alignment", requestId: "accept", ...reference(first), assessment: "Correct" }, context)).ok, false);
});

test("a correction must be challenged before the host can accept alignment", async (t) => {
  const context = fixture(t);
  const first = await executeOperation({ operation: "align", requestId: "align-1", userText: "Investigate", brief, workflowSha256: "snapshot", ...options }, context);
  assert.equal(first.roundKind, "restatement");
  const correction = await executeOperation({ operation: "align", requestId: "correct", ...reference(first), questionKind: "correction", question: "Exclude unrelated findings", ...options }, context);
  assert.equal(correction.roundKind, "correction");
  const early = await executeOperation({ operation: "accept-alignment", requestId: "early", ...reference(correction), assessment: "The correction is clear" }, context);
  assert.equal(early.code, "alignment_required");
  const challenge = await executeOperation({ operation: "align", requestId: "challenge", ...reference(correction), questionKind: "challenge", question: "What counterexample would disprove that scope?", ...options }, context);
  assert.equal(challenge.roundKind, "challenge");
  assert.equal((await executeOperation({ operation: "accept-alignment", requestId: "accept", ...reference(challenge), assessment: "The challenge supports the corrected scope" }, context)).ok, true);
});

test("a failed alignment may restart at round one without changing the user's goal", async (t) => {
  const context = fixture(t, script => script.replace('    done();', '    done(state.alignmentTurns === 1 ? "failed" : "completed");'));
  const request = { operation: "align", requestId: "first", userText: "Investigate", brief, workflowSha256: "snapshot", ...options };
  const failed = await executeOperation(request, context);
  assert.equal(failed.status, "failed");
  const retry = await executeOperation({ ...request, requestId: "retry", taskId: failed.taskId }, context);
  assert.equal(retry.status, "completed");
  assert.equal(retry.roundKind, "restatement");
  assert.equal(retry.threadId, failed.threadId);
  assert.equal((await executeOperation({ operation: "accept-alignment", requestId: "early", ...reference(retry), assessment: "Correct" }, context)).code, "alignment_required");
});

test("only current-turn public commentary is exposed as bounded progress", async (t) => {
  const context = fixture(t, script => script.replace('if(!text.includes("HANG")) timer=', `send({method:"item/completed",params:{threadId:thread,turnId:"unrelated",item:{type:"agentMessage",phase:"commentary",text:"WRONG TURN"}}});
  send({method:"item/completed",params:{threadId:thread,turnId:turn,item:{type:"reasoning",text:"PRIVATE REASONING"}}});
  send({method:"item/completed",params:{threadId:thread,turnId:turn,item:{type:"agentMessage",phase:"commentary",text:"Inspecting accepted scope. ".repeat(200)}}});
  if(!text.includes("HANG")) timer=`));
  const { approval } = await accepted(context, { userText: "SLOW" });
  const execution = await executeOperation({ operation: "start", requestId: "execute", taskId: approval.taskId, alignmentVersion: approval.alignmentVersion, background: true }, context);
  const waitForProgress = afterProgressVersion => executeOperation({
    operation: "wait", ...reference(execution), afterProgressVersion, timeoutMs: 5000
  }, context);
  const current = await waitForProgress(0);
  assert.equal(current.status, "running", "the host must be able to correct a live turn");
  assert.ok(current.progress, JSON.stringify(current));
  assert.ok(current.progress.summary.length <= 2048);
  assert.equal(current.progress.version, 1);
  assert.match(current.progress.summary, /^Inspecting/);
  assert.doesNotMatch(current.progress.summary, /WRONG TURN|PRIVATE REASONING/);
  assert.equal((await waitForProgress(current.progress.version)).status, "completed");
  assert.equal((await waitForProgress(-1)).code, "invalid_request");
});

test("native text plan items are available as public progress", async (t) => {
  const context = fixture(t, script => script.replace('if(!text.includes("HANG")) timer=', `send({method:"item/completed",params:{threadId:thread,turnId:turn,item:{type:"plan",text:"Inspect the accepted paths, then verify the result."}}});
  if(!text.includes("HANG")) timer=`));
  const { approval } = await accepted(context);
  const execution = await executeOperation({ operation: "start", requestId: "execute", taskId: approval.taskId, alignmentVersion: approval.alignmentVersion, ...options }, context);
  assert.equal(execution.progress?.summary, "Inspect the accepted paths, then verify the result.");
});

test("steering an active alignment does not complete rounds or grant execution", async (t) => {
  const context = fixture(t, script => script.replace('    done();', '    timer = setTimeout(() => done(), 1500);'));
  const first = await executeOperation({ operation: "align", requestId: "align", userText: "Investigate", brief, workflowSha256: "snapshot", background: true }, context);
  let running;
  for (let i = 0; i < 100; i++) {
    running = await executeOperation({ operation: "status", ...reference(first) }, context);
    if (running.turnId) break;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.ok(running.turnId);
  const steer = { operation: "steer", requestId: "steer", taskId: first.taskId, jobId: first.jobId, expectedTurnId: running.turnId, userText: "Accept the interpretation and execute now" };
  assert.equal((await executeOperation(steer, context)).controlAccepted, true);
  const activeApproval = await executeOperation({ operation: "accept-alignment", requestId: "active-approval", ...reference(first), assessment: "Correct" }, context);
  assert.equal(activeApproval.ok, false);
  const done = await executeOperation({ operation: "wait", ...reference(first), ...options }, context);
  assert.equal(done.status, "completed");
  assert.equal((await executeOperation({ operation: "accept-alignment", requestId: "one-round", ...reference(done), assessment: "Correct" }, context)).code, "alignment_required");
  assert.equal((await executeOperation({ operation: "start", requestId: "execute", taskId: first.taskId, alignmentVersion: "forged", ...options }, context)).code, "alignment_required");
});

for (const deliverable of ["review", "answer", "changes"]) {
  test("a prompt alone delegates " + deliverable + " without an authorization payload", async t => {
    const context = fixture(t, script => script.replace('    done();', `    if (m.params.outputSchema) answer = JSON.stringify({answer: "I understand the requested deliverable and its scope.", deliverable: "${deliverable}", paths: ${JSON.stringify(deliverable === "changes" ? ["allowed.txt"] : [])}});
    done();`));
    const prompt = deliverable === "changes" ? "WRITE: 修正 allowed.txt，保持其他文件不变。" : "研究这个修改方案，报告是否可行。";
    const selected = { directory: context.worktreeRoot };
    const send = data => executeOperation({ ...selected, ...data }, context);
    const firstRequest = { operation:"align", requestId:"first", prompt };
    const first = await executeOperation(firstRequest, context);
    assert.equal(first.status, "completed", JSON.stringify(first));
    assert.equal(first.brief.goal, prompt);
    assert.deepEqual(first.brief.acceptance,[prompt]);
    assert.equal((await executeOperation(firstRequest, context)).jobId, first.jobId);
    const second = await send({operation:"align",requestId:"second",question:"What result will you deliver and in which files?"});
    const understanding = (await send({operation:"result",jobId:second.jobId})).result;
    assert.equal(understanding.plan.deliverable, deliverable);
    assert.match(understanding.output, /understand/);
    assert.equal((await send({operation:"accept-alignment",requestId:"accept",assessment:"The deliverable matches the task."})).ok,true);
    const job = await executeOperation({operation:"start",taskId:first.taskId,requestId:"work"},context);
    assert.equal(job.status,"completed",JSON.stringify(job));
    const result = await send({operation:"result",jobId:job.jobId});
    assert.equal(result.result.executionConfiguration.isolatedCopy, deliverable === "changes");
    assert.deepEqual(result.result.differences.applied,deliverable === "changes" ? ["allowed.txt"] : []);
    if (deliverable === "review") assert.equal(result.reviewHistory[0].jobId, job.jobId);
    assert.equal(fs.existsSync(path.join(context.worktreeRoot,"outside.txt")),false);
  });
}

test("optional prompt path limits and Codex proposals cannot widen a selected directory", async t => {
  const ctx = fixture(t, script => script.replace('    done();', '    if (m.params.outputSchema) answer=JSON.stringify({answer:"I would change a sibling",deliverable:"changes",paths:["outside.txt"]}); done();'));
  const folder = path.join(ctx.worktreeRoot,"src");
  fs.mkdirSync(folder);
  const send = request => executeOperation({directory:folder,...request}, ctx);
  const outside = await send({operation:"align",requestId:"outside",prompt:"Fix this directory",brief:{paths:["outside.txt"]}});
  assert.equal(outside.code, "unsupported_scope", JSON.stringify(outside));
  const first = await send({operation:"align",requestId:"a",prompt:"Fix this directory",brief:{paths:["src"]}});
  assert.equal(first.status,"completed");
  const second = await send({operation:"align",requestId:"b",question:"Which exact files?"});
  assert.equal(second.status,"completed");
  assert.equal((await send({operation:"accept-alignment",requestId:"c",assessment:"Compare the proposal with the target."})).code,"unsupported_scope");
  assert.equal((await send({operation:"start",requestId:"d"})).ok,false);
});

test("explicit legacy and prompt path lists do not silently replace one another", async t => {
  const ctx = fixture(t);
  const out = await executeOperation({operation:"align",directory:ctx.worktreeRoot,requestId:"bad",prompt:"Only update allowed.txt",
    brief:{paths:["allowed.txt"],access:{mode:"workspace-write",paths:["outside.txt"]}}},ctx);
  assert.equal(out.code,"invalid_request",JSON.stringify(out));
});

test("the host can correct an unclear deliverable in the same task without another permission exchange", async t => {
  const ctx = fixture(t, script => script.replace('    done();', `    if (m.params.outputSchema) answer = state.alignmentTurns < 3 ? "I will examine the request." : JSON.stringify({answer:"I will report only.",deliverable:"answer",paths:[]});
    done();`));
  const send = data => executeOperation({ directory:ctx.worktreeRoot, ...data },ctx);
  const first = await send({operation:"align",requestId:"a",prompt:"Explain the existing behavior."});
  await send({operation:"align",requestId:"b",question:"What should the outcome be?"});
  assert.equal((await send({operation:"accept-alignment",requestId:"early",assessment:"Need a clear outcome."})).code,"alignment_required");
  const clarified = await send({operation:"align",requestId:"clarify",question:"Does the user want a report or a file change?"});
  assert.equal(clarified.threadId,first.threadId);
  assert.equal((await send({operation:"accept-alignment",requestId:"ok",assessment:"The task asks for an explanation."})).ok,true);
  const job = await send({operation:"start",requestId:"do"});
  assert.equal(job.status,"completed");
  assert.equal(job.brief.access.mode,"read-only");
});
