import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const workflow = fs.readFileSync(new URL("../.github/workflows/release.yml", import.meta.url), "utf8");
const jobs = Object.fromEntries([...workflow.split("\njobs:\n")[1].matchAll(/^  ([\w-]+):\n(.*?)(?=^  [\w-]+:\n|$(?![\s\S]))/gms)]
  .map(match => [match[1], match[2]]));

test("release retains all pending runs for the same plugin", () => {
  const concurrency = workflow.split("\nconcurrency:\n")[1].split("\njobs:")[0];
  assert.ok(concurrency.includes("group: plugin-release-${{ github.repository }}-${{ inputs.plugin }}"));
  assert.ok(concurrency.includes("cancel-in-progress: false"));
  assert.ok(concurrency.includes("queue: max"));
});

test("release run name is predictable without a fallback run identifier", () => {
  assert.ok(workflow.includes("run-name: Release ${{ inputs.plugin }} / ${{ inputs.operation }} / ${{ inputs.runner_mode || 'hosted' }}"));
});

test("expected SHA is optional and rejects another source commit before checkout", () => {
  const expected = workflow.split("      expected_sha:\n")[1]?.split("\n\n")[0] || "";
  for (const field of ["required: false", "default: ''", "type: string"]) assert.ok(expected.includes(field), field);
  const first = jobs.tools.split("    steps:\n")[1].split("      - uses:")[0];
  assert.ok(first.startsWith("      - name: Verify expected source commit\n"));
  assert.ok(first.includes("EXPECTED_SHA: ${{ inputs.expected_sha }}"));
  assert.ok(first.includes("ACTUAL_SHA: ${{ github.sha }}"));
  const body = first.split("        run: |\n")[1].replace(/^          /gm, "");
  for (const [expectedSha, status] of [["", 0], ["a".repeat(40), 0], ["b".repeat(40), 1]]) {
    const result = spawnSync("bash", ["-e", "-c", body], { env: { ...process.env, EXPECTED_SHA: expectedSha, ACTUAL_SHA: "a".repeat(40) }, encoding: "utf8" });
    assert.equal(result.status, status, result.stdout + result.stderr);
    if (status) assert.match(result.stdout, /::error::expected_sha does not match/);
  }
});

test("runner choice defaults to hosted and every release job supports the dedicated local runner", () => {
  const mode = workflow.split("      runner_mode:\n")[1]?.split("\n\n")[0] || "";
  for (const value of ["required: false", "default: hosted", "type: choice", "options: [hosted, local]"]) {
    assert.ok(mode.includes(value), value);
  }
  assert.deepEqual(Object.keys(jobs), ["tools", "prepare", "publish", "notify-marketplace"]);
  for (const [name, body] of Object.entries(jobs)) {
    const hosted = ["tools", "notify-marketplace"].includes(name) ? "ubuntu-latest" : "macos-26-intel";
    assert.ok(body.includes(`runs-on: \${{ fromJSON(inputs.runner_mode == 'local' && '["self-hosted","macOS","ai-code-release-local"]' || '["${hosted}"]') }}`), name);
    assert.match(body.split("    steps:")[0], /github.ref == 'refs\/heads\/main'/, name);
  }
  assert.match(jobs["notify-marketplace"], /MARKETPLACE_RUNNER_MODE: \$\{\{ inputs.runner_mode \}\}/);
  assert.match(jobs.publish, /environment: plugin-release/);
  assert.match(workflow, /cancel-in-progress: false/);
});

test("Codex installs only in a private runner prefix and reaches the next source test step", t => {
  const install = jobs.prepare.match(/      - name: Install pinned Codex in runner temporary storage\n        run: \|\n([\s\S]*?)(?=      - )/);
  assert.ok(install, "Install must precede a separate source test step so GITHUB_PATH takes effect");
  const sourceTest = jobs.prepare.split("      - name: Test frozen source with read permissions")[1].split("      - name:")[0];
  for (const command of ["npm test", "npm run build", "npm run test:native"]) assert.ok(sourceTest.includes(command));
  assert.doesNotMatch(sourceTest, /npm install --global/);
  assert.ok(jobs.prepare.indexOf(install[0]) < jobs.prepare.indexOf("      - name: Test frozen source"));

  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "workflow-codex-"));
  t.after(() => fs.rmSync(temporary, { recursive: true, force: true }));
  const bin = path.join(temporary, "fake-bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "npm"), `#!/bin/sh\nset -eu\nprintf '%s\\n' "$@" > "$RUNNER_TEMP/npm-args"\nwhile [ "$#" -gt 0 ]; do\n  if [ "$1" = --prefix ]; then shift; prefix="$1"; fi\n  shift\ndone\nmkdir -p "$prefix/bin"\nprintf '#!/bin/sh\\nprintf "pinned-codex\\\\n"\\n' > "$prefix/bin/codex"\nchmod +x "$prefix/bin/codex"\n`, { mode: 0o755 });
  const githubPath = path.join(temporary, "github-path");
  const env = { ...process.env, RUNNER_TEMP: temporary, GITHUB_PATH: githubPath, PATH: `${bin}:${process.env.PATH}` };
  const body = install[1].replace(/^          /gm, "");
  const installed = spawnSync("bash", ["-e", "-c", body], { env, encoding: "utf8" });
  assert.equal(installed.status, 0, installed.stderr);
  const args = fs.readFileSync(path.join(temporary, "npm-args"), "utf8").trim().split("\n");
  assert.ok(args.includes("@openai/codex@0.173.0"));
  assert.ok(args.includes("--global"));
  const prefix = args[args.indexOf("--prefix") + 1];
  assert.ok(prefix.startsWith(`${temporary}${path.sep}`), "Global prefix must be private to this runner job");
  const nextPath = fs.readFileSync(githubPath, "utf8").trim();
  assert.equal(nextPath, path.join(prefix, "bin"));
  const next = spawnSync("bash", ["-e", "-c", "codex --version"], { env: { ...env, PATH: `${nextPath}:${env.PATH}` }, encoding: "utf8" });
  assert.equal(next.status, 0, next.stderr);
  assert.match(next.stdout, /pinned-codex/);
});
