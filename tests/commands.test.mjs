import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PLUGIN_ROOT = path.join(ROOT, 'plugins/codex');
const read = name => fs.readFileSync(path.join(PLUGIN_ROOT, name), 'utf8');

for (const name of ['review', 'adversarial-review', 'rescue']) {
  test(`${name} routes work through the original host and shared alignment protocol`, () => {
    const doc = read(`commands/${name}.md`);
    assert.match(doc, /delegate-to-codex/);
    assert.match(doc, /align/);
    assert.match(doc, /accept-alignment/);
    assert.match(doc, /two.*rounds|both.*rounds/i);
    assert.match(doc, /host.*assess|host.*accept/i);
    assert.doesNotMatch(doc, /output verbatim|stdout.*as-is|companion\.mjs" (task|review|adversarial-review)(?:[\s`]|$)|subagent_type:/i);
    assert.doesNotMatch(doc, /^context:\s*fork/m);
  });
}
for (const name of ['review', 'adversarial-review']) {
  test(`${name} preserves read-only target selection and wait preference`, () => {
    const doc = read(`commands/${name}.md`);
    assert.match(doc, /review-only/i);
    assert.match(doc, /read-only/);
    assert.match(doc, /review-target/);
    assert.match(doc, /--base/);
    assert.match(doc, /--scope/);
    assert.match(doc, /--wait/);
    assert.match(doc, /--background/);
    assert.match(doc, /AskUserQuestion/);
    assert.match(doc, /untracked/i);
    assert.match(doc, /target.*brief|brief.*target/i);
  });
}
test('rescue keeps explicit runtime selection and task identity without auto-resume', () => {
  const doc = read('commands/rescue.md');
  for (const flag of ['--resume', '--fresh', '--model', '--effort', '--background', '--wait']) assert.ok(doc.includes(flag), flag);
  assert.match(doc, /taskId/);
  assert.match(doc, /jobId/);
  assert.match(doc, /spark.*gpt-5\.3-codex-spark/);
  assert.match(doc, /no (?:extra|additional).*permission confirmation/i);
  assert.doesNotMatch(doc, /task-resume-candidate|--resume-last|default.*write-capable/i);
});
for (const name of ['result', 'status', 'cancel']) {
  test(`${name} uses bound task/job identities and host assessment`, () => {
    const doc = read(`commands/${name}.md`);
    assert.match(doc, /delegate-to-codex/);
    assert.match(doc, /taskId/);
    assert.match(doc, /jobId/);
    assert.match(doc, /conversation/i);
    assert.doesNotMatch(doc, /!`.*companion|(?:Return|Present) (?:the )?output verbatim|full command output/i);
  });
}
test('legacy agent and internal skills cannot reinstate raw forwarding or one-step execution', () => {
  for (const file of ['agents/codex-rescue.md', 'skills/codex-cli-runtime/SKILL.md', 'skills/codex-result-handling/SKILL.md', 'skills/gpt-5-4-prompting/SKILL.md']) {
    const doc = read(file);
    assert.match(doc, /delegate-to-codex/);
    assert.doesNotMatch(doc, /companion\.mjs" task|--resume-last|return.*stdout.*(as-is|unchanged)|return nothing|Use built-in `review`/i);
  }
  const agent = read('agents/codex-rescue.md');
  assert.match(agent, /original.*conversation|original.*host/i);
  assert.match(agent, /explicit.*rescue/i);
});
test('same command names remain available without a recursive continue command', () => {
  assert.deepEqual(fs.readdirSync(path.join(PLUGIN_ROOT, 'commands')).sort(), ['adversarial-review.md', 'cancel.md', 'rescue.md', 'result.md', 'review.md', 'setup.md', 'status.md', 'transfer.md']);
});
test('session hooks and shared owner binding remain registered with a short Stop handoff', () => {
  const hooks = JSON.parse(read('hooks/hooks.json')).hooks;
  for (const event of ['SessionStart', 'SessionEnd', 'Stop', 'PreToolUse']) assert.ok(hooks[event], event);
  assert.equal(hooks.UserPromptSubmit, undefined);
  assert.ok(hooks.Stop[0].hooks[0].timeout <= 10);
});
test('setup and transfer retain their explicit non-work runtime commands', () => {
  assert.match(read('commands/setup.md'), /codex-companion\.mjs" setup --json \$ARGUMENTS/);
  assert.match(read('commands/setup.md'), /AskUserQuestion/);
  assert.match(read('commands/transfer.md'), /codex-companion\.mjs" transfer "\$ARGUMENTS"/);
});


test('review commands use directory inputs and natural-language calibration without mandatory waiting questions', () => {
  for (const name of ['review', 'adversarial-review']) {
    const doc = read(`commands/${name}.md`);
    for (const word of ['--directory', '--cwd', 'directory', 'requestId', 'deliveredAnswer']) assert.ok(doc.includes(word), `${name}: ${word}`);
    assert.match(doc, /current contents/);
    assert.match(doc, /natural.language|own words/i);
    assert.match(doc, /omit.*(?:hash|version)|(?:hash|version).*omit/i);
    assert.doesNotMatch(doc, /Use `AskUserQuestion` once|with taskId, alignmentVersion|previous jobId\/resultVersion/);
  }
});
test('task commands allow directory-bound identities and acknowledge the answer actually delivered', () => {
  for (const name of ['rescue', 'status', 'result', 'cancel']) {
    const doc = read(`commands/${name}.md`);
    assert.match(doc, /directory/);
    assert.match(doc, /requestId/);
    assert.match(doc, /taskId/);
  }
  for (const name of ['rescue', 'result']) assert.match(read(`commands/${name}.md`), /deliveredAnswer/);
});

test('review commands preserve a single file through target selection and shared requests', () => {
  for (const name of ['review', 'adversarial-review']) {
    const doc = read(`commands/${name}.md`);
    assert.match(doc, /--file/);
    assert.match(doc, /positional.*files/i);
    assert.match(doc, /current contents/);
    assert.match(doc, /absolute `file`/);
    assert.match(doc, /`brief\.file`/);
    assert.match(doc, /mutually exclusive/i);
    assert.match(doc, /file.*(?:hash|digest).*omit|omit.*(?:hash|digest)/i);
    assert.match(doc, /single file|selected file/i);
  }
});

test('review commands require the host to understand and reconcile every finding before delivery', () => {
  for (const name of ['review', 'adversarial-review']) {
    const doc = read(`commands/${name}.md`);
    assert.match(doc, /each.*finding/i);
    assert.match(doc, /trigger.*cause.*impact.*evidence/i);
    assert.match(doc, /same.*(?:thread|task)/i);
    assert.match(doc, /followup/);
    assert.match(doc, /own words/i);
    assert.match(doc, /confirmed.*withdrawn.*unverified/i);
    assert.match(doc, /contradict/i);
    assert.match(doc, /round.by.round/i);
  }
});

for (const file of ['commands/review.md', 'commands/adversarial-review.md', 'commands/rescue.md', 'skills/codex-cli-runtime/SKILL.md']) {
  test(`${file} describes prompt-only alignment and direct accepted-task execution`, () => {
    const doc = read(file);
    const example = doc.match(/`(\{"operation":"align"[^\n]+?\})`/);
    assert.ok(example, 'A usable first alignment request is documented');
    const request = JSON.parse(example[1]);
    assert.equal(request.operation, 'align');
    assert.ok(request.prompt?.trim());
    assert.ok(request.requestId?.trim());
    assert.ok(Boolean(request.file) !== Boolean(request.directory));
    assert.equal(request.userText, undefined);
    assert.equal(request.access, undefined);
    assert.match(doc, /own words/i);
    assert.match(doc, /kind/);
    assert.match(doc, /brief/);
    assert.match(doc, /start.*continue/);
    assert.match(doc, /(?:top-level|host-authored).*`prompt`|top-level `prompt`/i);
    assert.match(doc, /(?:sent|sends).*verbatim/i);
    assert.match(doc, /original worktree/i);
    assert.match(doc, /isolatedWorkspace/);
    assert.match(doc, /permissionProfile/);
    assert.doesNotMatch(doc, /preserve exact `?userText|write.*requires.*original user's authoriz|only use workspace-write.*explicitly authorized|read-only investigation is the default unless/i);
  });
}

const workflowDocs = [
  'skills/delegate-to-codex/SKILL.md',
  'skills/delegate-to-codex/references/workflow.md',
  'skills/codex-cli-runtime/SKILL.md',
  'commands/rescue.md',
];
for (const file of workflowDocs) {
  test(`${file} routes each pending decision to the current host without ending the turn`, () => {
    const doc = read(file);
    for (const field of ['pendingDecisions', 'params', 'requestId', 'taskId', 'jobId', 'expectedTurnId', 'decisionId', 'approve', 'decline', 'cancel', 'answers', 'content', 'source']) assert.ok(doc.includes(field), `${file}: ${field}`);
    assert.match(doc, /respond/);
    assert.match(doc, /same.*(?:process|worker).*turn/i);
    assert.match(doc, /command.*path.*impact.*authoriz/i);
    assert.match(doc, /continue.*watch|watch.*continue/i);
    assert.match(doc, /approvalPolicy/);
    assert.match(doc, /approvalsReviewer/);
    assert.match(doc, /omit/i);
    assert.match(doc, /never.*(?:blind|blanket).*approv/i);
    assert.match(doc, /permanent.*(?:permission|escalat)|(?:permission|escalat).*permanent/i);
    assert.doesNotMatch(doc, /native_decision_required|pending native handling|never approve.*behalf|leave defaults unset/i);
  });
  test(`${file} inherits local Codex settings and preserves explicit per-field overrides`, () => {
    const doc = read(file);
    for (const field of ['approvalMode', 'host', 'user', 'preferences', 'configure', 'reset', 'brief']) assert.ok(doc.includes(field), `${file}: ${field}`);
    assert.match(doc, /local Codex defaults/i);
    assert.match(doc, /only.*explicitly.*(?:fields|settings)/i);
    assert.match(doc, /omit.*(?:model.*effort|effort.*model)/i);
    assert.match(doc, /only.*model.*effort.*(?:unset|omitted)|only.*effort.*model.*(?:unset|omitted)/i);
    assert.doesNotMatch(doc, /executor defaults are.*gpt-|default execution uses `gpt-|default model `gpt-/i);
    assert.match(doc, /new task|next task/i);
    assert.match(doc, /(?:bound|existing).*tasks?.*keep|already bound task/i);
    assert.match(doc, /global.*config/i);
  });
}

const publicDocs = [
  'README.md', 'README.zh-CN.md',
  'plugins/codex/release/README.md', 'plugins/codex/release/README_CN.md',
  'docs/host-support.md', 'docs/host-support.zh-CN.md',
];
for (const file of publicDocs) {
  test(`${file} documents host approval and conversation preferences consistently`, () => {
    const doc = fs.readFileSync(path.join(ROOT, file), 'utf8');
    for (const field of ['approvalMode', 'preferences', 'configure', 'pendingDecisions', 'respond']) assert.ok(doc.includes(field), `${file}: ${field}`);
    assert.match(doc, /local Codex defaults|本机 Codex.*默认/);
    assert.match(doc, /only.*explicitly.*fields|只.*明确选择.*字段/i);
    assert.match(doc, /omit.*model.*effort|省略.*model.*effort/i);
    assert.match(doc, /reset.*(?:local Codex|本机 Codex)/i);
    assert.doesNotMatch(doc, /execution defaults to|Default task settings are.*model|执行默认使用|默认任务设置为.*模型/);
    assert.doesNotMatch(doc, /native_decision_required|pending native handling|plugin does not approve|不会代同意/);
  });
}

test('rescue leaves unselected model and effort fields to local Codex defaults', () => {
  const doc = read('commands/rescue.md');
  assert.match(doc, /--model.*--effort.*explicitly selected/i);
  assert.match(doc, /local Codex defaults/);
  assert.doesNotMatch(doc, /default model `gpt-/);
});

for (const file of ['commands/review.md', 'commands/adversarial-review.md', 'commands/result.md', 'commands/status.md', 'skills/codex-result-handling/SKILL.md', 'skills/gpt-5-4-prompting/SKILL.md']) {
  test(`${file} keeps compatibility instructions on the shared decision workflow`, () => {
    const doc = read(file);
    assert.match(doc, /pendingDecisions/);
    assert.match(doc, /respond/);
    assert.match(doc, /delegate-to-codex/);
    assert.doesNotMatch(doc, /native_decision_required|pending native handling|leave defaults unset/i);
  });
}
