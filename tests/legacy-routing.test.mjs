import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import test from 'node:test';
import { setConfig, upsertJob, writeJobFile, resolveStateDir } from '../plugins/codex/scripts/lib/state.mjs';

const plugin = fileURLToPath(new URL('../plugins/codex/', import.meta.url));
const script = path.join(plugin, 'scripts/codex-companion.mjs');
const hook = path.join(plugin, 'scripts/stop-review-gate-hook.mjs');
function fixture(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'codex-legacy-routing-')));
  const previousData = process.env.CLAUDE_PLUGIN_DATA;
  process.env.CLAUDE_PLUGIN_DATA = path.join(dir, 'legacy-data');
  t.after(() => {
    if (previousData === undefined) delete process.env.CLAUDE_PLUGIN_DATA;
    else process.env.CLAUDE_PLUGIN_DATA = previousData;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  const called = path.join(dir, 'called');
  fs.writeFileSync(path.join(bin, 'codex'), '#!/bin/sh\necho invoked >> "' + called + '"\nexit 1\n', { mode: 0o755 });
  return { dir, called, env: { ...process.env, PATH: bin + path.delimiter + process.env.PATH } };
}
function invoke(file, args, f, input) {
  return spawnSync(process.execPath, [file, ...args], { cwd: f.dir, env: f.env, input: input && JSON.stringify(input), encoding: 'utf8', timeout: 10000 });
}
for (const command of ['task', 'review', 'adversarial-review', 'task-worker', 'task-resume-candidate']) {
  test(`production ${command} cannot launch or resume a legacy job`, t => {
    const f = fixture(t);
    const job = { id: 'task-old', status: 'queued', workspaceRoot: f.dir,
      request: { cwd: f.dir, prompt: 'Do real work', write: true, resumeLast: false } };
    upsertJob(f.dir, job);
    writeJobFile(f.dir, job.id, job);
    const before = fs.readFileSync(path.join(resolveStateDir(f.dir), 'state.json'), 'utf8');
    const result = invoke(script, [command, '--write', '--resume-last', '--job-id', 'task-old', 'Do work'], f);
    assert.equal(fs.readFileSync(path.join(resolveStateDir(f.dir), 'state.json'), 'utf8'), before);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /delegate-to-codex/);
    assert.equal(fs.existsSync(f.called), false);
  });
}
for (const command of ['status', 'result', 'cancel']) {
  test(`${command} never guesses the latest legacy task`, t => {
    const f = fixture(t);
    const result = invoke(script, [command], f);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /delegate-to-codex/);
    assert.equal(fs.existsSync(f.called), false);
  });
}
test('explicit legacy result exposes diagnostic evidence with a host acceptance warning', t => {
  const f = fixture(t);
  const job = { id: 'task-old', status: 'completed', title: 'Old task', jobClass: 'task', threadId: 'old-thread', workspaceRoot: f.dir };
  upsertJob(f.dir, job);
  writeJobFile(f.dir, job.id, { ...job, rawOutput: 'Unassessed claim', rendered: 'Unassessed claim' });
  const result = invoke(script, ['result', job.id, '--json'], f);
  assert.equal(result.status, 0, result.stderr);
  const data = JSON.parse(result.stdout);
  assert.equal(data.legacy, true);
  assert.equal(data.readOnly, true);
  assert.equal(data.accepted, false);
  assert.match(data.notice, /host.*assess/i);
  assert.equal(data.storedJob.rawOutput, 'Unassessed claim');
});
test('legacy cancellation is disabled rather than interrupting an unowned job', t => {
  const f = fixture(t);
  const job = { id: 'task-old', status: 'running', pid: 99999999, workspaceRoot: f.dir };
  upsertJob(f.dir, job);
  const result = invoke(script, ['cancel', job.id, '--json'], f);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /read-only|delegate-to-codex/);
  assert.equal(fs.existsSync(f.called), false);
});
test('enabled Stop gate requests host review without launching Codex or claiming acceptance', t => {
  const f = fixture(t);
  setConfig(f.dir, 'stopReviewGate', true);
  const result = invoke(hook, [], f, { cwd: f.dir, session_id: 'A', stop_hook_active: false, last_assistant_message: 'Done' });
  assert.equal(result.status, 0, result.stderr);
  const data = JSON.parse(result.stdout);
  assert.equal(data.decision, 'block');
  assert.match(data.reason, /delegate-to-codex/);
  assert.match(data.reason, /two.*alignment|two.*rounds/i);
  assert.match(data.reason, /not.*passed|not.*accepted/i);
  assert.equal(fs.existsSync(f.called), false);
});
test('reentrant Stop emits a pending notice without another block or execution', t => {
  const f = fixture(t);
  setConfig(f.dir, 'stopReviewGate', true);
  const result = invoke(hook, [], f, { cwd: f.dir, session_id: 'A', stop_hook_active: true });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /pending|unverified/i);
  assert.equal(fs.existsSync(f.called), false);
});
test('disabled Stop gate never dispatches work', t => {
  const f = fixture(t);
  const result = invoke(hook, [], f, { cwd: f.dir, session_id: 'A' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '');
  assert.equal(fs.existsSync(f.called), false);
});

test('review-target preserves base, scope, focus and runtime selection without dispatch', t => {
  const f = fixture(t);
  assert.equal(spawnSync('git', ['init', '--quiet', f.dir]).status, 0);
  const result = invoke(script, ['review-target', '--adversarial', '--base', 'main', '--background', '--model', 'spark', '--effort', 'high', 'challenge retries'], f);
  assert.equal(result.status, 0, result.stderr);
  const data = JSON.parse(result.stdout);
  assert.equal(data.target.mode, 'branch');
  assert.equal(data.target.baseRef, 'main');
  assert.equal(data.focusText, 'challenge retries');
  assert.equal(data.model, 'gpt-5.3-codex-spark');
  assert.equal(data.effort, 'high');
  assert.equal(data.execution, 'background');
  assert.match(data.brief.goal, /branch diff against main/);
  assert.deepEqual(data.brief.reviewTarget, data.target);
  assert.equal(data.brief.model, data.model);
  assert.equal(data.brief.effort, data.effort);
  assert.equal(data.brief.kind, "adversarial-review");
  assert.ok(data.brief.acceptance.length > 0);
  assert.equal(data.brief.access.mode, "read-only");
  assert.match(data.brief.goal, /challenge retries/);
  assert.match(data.brief.goal, /Challenge.*design|assumptions/);
  assert.equal(fs.existsSync(f.called), false);
});
test('review-target includes untracked files when resolving auto scope', t => {
  const f = fixture(t);
  assert.equal(spawnSync('git', ['init', '--quiet', f.dir]).status, 0);
  fs.writeFileSync(path.join(f.dir, 'new.txt'), 'new');
  const result = invoke(script, ['review-target', '--scope', 'auto'], f);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).target.mode, 'working-tree');
});
for (const args of [['--scope', 'staged'], ['--scope', 'unstaged'], ['focus'], ['--wait', '--background']]) {
  test('review-target rejects unsupported or conflicting options: ' + args.join(' '), t => {
    const f = fixture(t);
    assert.equal(spawnSync('git', ['init', '--quiet', f.dir]).status, 0);
    const result = invoke(script, ['review-target', ...args], f);
    assert.notEqual(result.status, 0);
    assert.equal(fs.existsSync(f.called), false);
  });
}

test('review-target accepts the slash command quoted raw adversarial arguments', t => {
  const f = fixture(t);
  assert.equal(spawnSync('git', ['init', '--quiet', f.dir]).status, 0);
  const result = invoke(script, ['review-target', '--adversarial', '--base main challenge retries'], f);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).brief.reviewTarget.baseRef, 'main');
  assert.equal(JSON.parse(result.stdout).focusText, 'challenge retries');
});

test('legacy diagnostics reject ID prefixes and leave missing job directories untouched', t => {
  const f = fixture(t);
  const stateDir = resolveStateDir(f.dir);
  fs.mkdirSync(stateDir, { recursive: true });
  const original = JSON.stringify({version:1, config:{}, jobs:[{id:'task-specific',status:'completed'}]});
  fs.writeFileSync(path.join(stateDir, 'state.json'), original);
  const prefix = invoke(script, ['result', 'task-spec', '--json'], f);
  assert.notEqual(prefix.status, 0);
  const result = invoke(script, ['result', 'task-specific', '--json'], f);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).storedJob, null);
  assert.equal(fs.readFileSync(path.join(stateDir, 'state.json'), 'utf8'), original);
  assert.equal(fs.existsSync(path.join(stateDir, 'jobs')), false);
});

test('importing the production helper does not expose retired dispatch functions', async () => {
  const module = await import('../plugins/codex/scripts/codex-companion.mjs');
  for (const name of ['handleTask', 'handleReview', 'handleReviewCommand', 'handleTaskWorker', 'handleTaskResumeCandidate', 'handleCancel']) {
    assert.equal(module[name], undefined, name);
  }
});


for (const selection of ['positional', '--directory', '--cwd']) {
  test(`review-target reviews the selected directory current contents without Git: ${selection}`, t => {
    const f = fixture(t);
    const directory = path.join(f.dir, 'source folder');
    fs.mkdirSync(directory);
    fs.writeFileSync(path.join(directory, 'current.txt'), 'current content');
    const args = selection === 'positional' ? [directory] : [selection, directory];
    const result = invoke(script, ['review-target', ...args], f);
    assert.equal(result.status, 0, result.stderr);
    const data = JSON.parse(result.stdout);
    assert.equal(data.directory, directory);
    assert.deepEqual(data.paths, ['.']);
    assert.equal(data.target.mode, 'directory');
    assert.equal(data.target.directory, directory);
    assert.deepEqual(data.target.paths, data.paths);
    assert.deepEqual(data.brief.reviewTarget, data.target);
    assert.equal(data.brief.directory, '.');
    assert.match(data.brief.goal, /current contents/);
    assert.doesNotMatch(data.brief.goal, /introduced by|merge-base|staged, unstaged/);
    assert.equal(data.brief.access.mode, 'read-only');
    assert.notEqual(data.execution, 'ask');
    assert.equal(fs.existsSync(f.called), false);
  });
}
test('review-target selects a clean repository subdirectory without a base branch', t => {
  const f = fixture(t);
  assert.equal(spawnSync('git', ['init', '--quiet', '--initial-branch=topic', f.dir]).status, 0);
  assert.equal(spawnSync('git', ['-C', f.dir, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--quiet', '--allow-empty', '-m', 'baseline']).status, 0);
  fs.mkdirSync(path.join(f.dir, 'src'));
  const result = invoke(script, ['review-target', './src'], f);
  assert.equal(result.status, 0, result.stderr);
  const data = JSON.parse(result.stdout);
  assert.equal(data.target.mode, 'directory');
  assert.equal(data.directory, path.join(f.dir, 'src'));
  assert.deepEqual(data.paths, ['src']);
  assert.equal(data.brief.directory, 'src');
});
test('review-target limits explicit Git comparisons to the selected directory', t => {
  const f = fixture(t);
  assert.equal(spawnSync('git', ['init', '--quiet', f.dir]).status, 0);
  fs.mkdirSync(path.join(f.dir, 'source folder'));
  for (const flags of [['--base', 'main'], ['--scope', 'working-tree']]) {
    const result = invoke(script, ['review-target', '--directory', 'source folder', ...flags], f);
    assert.equal(result.status, 0, result.stderr);
    const data = JSON.parse(result.stdout);
    assert.equal(data.target.mode, flags[0] === '--base' ? 'branch' : 'working-tree');
    assert.deepEqual(data.paths, ['source folder']);
    assert.match(data.brief.goal, /Limit.*source folder/);
    assert.match(data.brief.goal, /Git pathspec/);
  }
});
test('review-target keeps raw adversarial directory, focus and explicit flags', t => {
  const f = fixture(t);
  fs.mkdirSync(path.join(f.dir, 'source folder'));
  const result = invoke(script, ['review-target', '--adversarial', '"./source folder" --wait --model spark --effort high challenge retries'], f);
  assert.equal(result.status, 0, result.stderr);
  const data = JSON.parse(result.stdout);
  assert.equal(data.directory, path.join(f.dir, 'source folder'));
  assert.equal(data.focusText, 'challenge retries');
  assert.equal(data.execution, 'wait');
  assert.equal(data.model, 'gpt-5.3-codex-spark');
  assert.equal(data.effort, 'high');
  assert.match(data.brief.goal, /challenge retries/);
  assert.match(data.brief.goal, /Challenge.*design/);
});
test('review-target rejects a nonexistent directory or a file selected explicitly', t => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.dir, 'file.txt'), 'file');
  for (const directory of ['missing', 'file.txt']) {
    const result = invoke(script, ['review-target', '--directory', directory], f);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /directory/i);
    assert.equal(fs.existsSync(f.called), false);
  }
});


test('review-target treats directory names as literal Git paths', t => {
  const f = fixture(t);
  assert.equal(spawnSync('git', ['init', '--quiet', f.dir]).status, 0);
  fs.mkdirSync(path.join(f.dir, '[source]'));
  const result = invoke(script, ['review-target', '--directory', '[source]', '--base', 'main'], f);
  assert.equal(result.status, 0, result.stderr);
  const data = JSON.parse(result.stdout);
  assert.deepEqual(data.paths, ['[source]']);
  assert.match(data.brief.goal, /Git pathspec -- ":\(top,literal\)\[source\]"/);
});

for (const selection of ['positional', '--file']) {
  test(`review-target reviews one literal file without Git: ${selection}`, t => {
    const f = fixture(t);
    const file = path.join(f.dir, 'review [draft].md');
    fs.writeFileSync(file, 'current content');
    const args = selection === 'positional' ? [file] : [selection, file];
    const result = invoke(script, ['review-target', ...args], f);
    assert.equal(result.status, 0, result.stderr);
    const data = JSON.parse(result.stdout);
    assert.equal(data.file, file);
    assert.equal(data.directory, undefined);
    assert.equal(data.target.mode, 'file');
    assert.equal(data.target.file, file);
    assert.deepEqual(data.paths, ['review [draft].md']);
    assert.deepEqual(data.target.paths, data.paths);
    assert.deepEqual(data.brief.reviewTarget, data.target);
    assert.equal(data.brief.file, 'review [draft].md');
    assert.equal(data.brief.directory, undefined);
    assert.match(data.brief.goal, /file.*current contents/);
    assert.doesNotMatch(data.brief.goal, /introduced by|merge-base|staged, unstaged/);
    assert.equal(data.brief.access.mode, 'read-only');
    assert.equal(fs.existsSync(f.called), false);
  });
}

test('review-target resolves a file against cwd and keeps adversarial focus and runtime preferences', t => {
  const f = fixture(t);
  const directory = path.join(f.dir, 'source folder');
  fs.mkdirSync(directory);
  fs.writeFileSync(path.join(directory, '[review].txt'), 'current content');
  const result = invoke(script, ['review-target', '--adversarial', '--cwd "source folder" "[review].txt" --background --model spark --effort high challenge retries'], f);
  assert.equal(result.status, 0, result.stderr);
  const data = JSON.parse(result.stdout);
  assert.equal(data.file, path.join(directory, '[review].txt'));
  assert.equal(data.directory, undefined);
  assert.equal(data.brief.file, '[review].txt');
  assert.equal(data.focusText, 'challenge retries');
  assert.equal(data.execution, 'background');
  assert.equal(data.model, 'gpt-5.3-codex-spark');
  assert.equal(data.effort, 'high');
});

test('review-target limits explicit Git comparisons to one relative file', t => {
  const f = fixture(t);
  assert.equal(spawnSync('git', ['init', '--quiet', f.dir]).status, 0);
  const directory = path.join(f.dir, 'source folder');
  fs.mkdirSync(directory);
  const file = path.join(directory, '[review].txt');
  fs.writeFileSync(file, 'current content');
  for (const flags of [['--base', 'main'], ['--scope', 'working-tree']]) {
    const result = invoke(script, ['review-target', '--cwd', directory, '--file', '[review].txt', ...flags], f);
    assert.equal(result.status, 0, result.stderr);
    const data = JSON.parse(result.stdout);
    assert.equal(data.file, file);
    assert.equal(data.directory, undefined);
    assert.equal(data.target.mode, flags[0] === '--base' ? 'branch' : 'working-tree');
    assert.deepEqual(data.paths, ['source folder/[review].txt']);
    assert.equal(data.brief.file, 'source folder/[review].txt');
    assert.match(data.brief.goal, /Limit the review to file/);
    assert.match(data.brief.goal, /Git pathspec -- ":\(top,literal\)source folder\/\[review\]\.txt"/);
  }
});

test('review-target rejects invalid files and mutually exclusive file and directory selectors', t => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.dir, 'file.txt'), 'file');
  for (const args of [['--file', 'missing'], ['--file', '.'], ['--file', 'file.txt', '--directory', '.']]) {
    const result = invoke(script, ['review-target', ...args], f);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /file/i);
    assert.equal(fs.existsSync(f.called), false);
  }
});
