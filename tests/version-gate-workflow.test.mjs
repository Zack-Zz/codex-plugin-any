import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

test("version policy runs read-only before the pinned packager freezes new source", () => {
  const workflow = fs.readFileSync(new URL("../.github/workflows/release.yml", import.meta.url), "utf8");
  const prepare = workflow.split("  prepare:")[1].split("\n  publish:")[0];
  assert.match(prepare, /contents: read/);
  assert.doesNotMatch(prepare, /GH_TOKEN:|contents: write/);
  assert.match(prepare, /repository: Zack-Zz\/ai-code\n\s+ref: main\n\s+path: version-policy\n\s+fetch-depth: 0\n\s+persist-credentials: false/);
  assert.match(prepare, /ref: \$\{\{ needs.tools.outputs.revision \}\}\n\s+path: trusted/);
  const policy = 'python3 version-policy/.github/scripts/prepare_release.py --root source --plugin "$PLUGIN_ID" --check-version-only --revision "$DISPATCH_SHA"';
  const freeze = 'python3 trusted/.github/scripts/prepare_release.py --root source --plugin "$PLUGIN_ID" --from-main';
  assert.ok(prepare.includes(policy), "The current policy must check the selected plugin without mutation");
  assert.ok(prepare.indexOf(policy) < prepare.indexOf(freeze), "Version-only rejection must precede old tool tag creation");
});
