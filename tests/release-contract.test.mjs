import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));

test("the three host presentations reference the same packaged icon", () => {
  const plugin = path.join(root, "plugins/codex");
  const readManifest = file => JSON.parse(fs.readFileSync(path.join(plugin, file), "utf8"));
  const product = readManifest("product.json");
  const listing = product.host_listings?.zcode;
  assert.ok(listing, "ZCode needs a marketplace icon");
  const asset = listing.icon_path;
  assert.ok(product.resources.some(resource => resource.source === asset && resource.target === asset));
  assert.equal(readManifest("adapters/claude/plugin.json").icon, "./" + asset);
  assert.equal(readManifest("adapters/antigravity/plugin.json").logo, asset);
  assert.ok(new URL(listing.icon_url).pathname.endsWith("/plugins/codex/" + asset));
});

test("the source provides a main-only release workflow and registers only verified stable releases", () => {
  const dir = path.join(root, ".github/workflows");
  const workflows = fs.readdirSync(dir).map(file => fs.readFileSync(path.join(dir,file),"utf8"));
  const release = workflows.find(value => value.includes("workflow_dispatch:"));
  assert.ok(release, "Source must expose its own build/publish workflow");
  assert.match(release, /refs\/heads\/main/);
  assert.match(release, /environment: plugin-release/);
  assert.match(release, /notify-marketplace:/);
  assert.match(release, /kind == 'stable'/);
  assert.match(release, /publish_release\.py/);
});

test("marketplace notification skips token creation when an App setting is missing", t => {
  const release = fs.readFileSync(path.join(root, ".github/workflows/release.yml"), "utf8");
  const step = release.match(/- name: Check marketplace App configuration\n([\s\S]*?)(?=\n      - name: Mint a short-lived central dispatch token)/);
  assert.ok(step, "Validate App settings before requesting a token");
  assert.match(step[1], /MARKETPLACE_APP_ID: \$\{\{ vars\.MARKETPLACE_APP_ID \}\}/);
  assert.match(step[1], /MARKETPLACE_APP_PRIVATE_KEY: \$\{\{ secrets\.MARKETPLACE_APP_PRIVATE_KEY \}\}/);
  const script = step[1].split("        run: |\n")[1];
  const clientId = "test-client-id";
  const privateKey = "test-private-key";
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "market-app-config-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const outputFile = path.join(dir, "output");
  for (const [env, missing] of [
    [{}, ["MARKETPLACE_APP_ID", "MARKETPLACE_APP_PRIVATE_KEY"]],
    [{MARKETPLACE_APP_ID: clientId}, ["MARKETPLACE_APP_PRIVATE_KEY"]],
    [{MARKETPLACE_APP_PRIVATE_KEY: privateKey}, ["MARKETPLACE_APP_ID"]],
    [{MARKETPLACE_APP_ID: clientId, MARKETPLACE_APP_PRIVATE_KEY: privateKey}, []]
  ]) {
    fs.writeFileSync(outputFile, "");
    const result = spawnSync("bash", ["-c", script], {
      env: { ...env, GITHUB_OUTPUT: outputFile }, encoding: "utf8"
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(fs.readFileSync(outputFile, "utf8"), `configured=${missing.length === 0}\n`);
    const output = result.stdout + result.stderr;
    assert.deepEqual(output.match(/MARKETPLACE_APP_(?:ID|PRIVATE_KEY)/g) ?? [], missing);
    assert.ok(!output.includes(clientId) && !output.includes(privateKey));
  }
  assert.match(release, /name: Mint a short-lived central dispatch token\n\s+if: \$\{\{ steps\.marketplace_app\.outputs\.configured == 'true' \}\}/);
  assert.match(release, /name: Register the verified Release\n\s+if: \$\{\{ steps\.marketplace_app\.outputs\.configured == 'true' \}\}/);
  assert.match(release, /name: Show manual marketplace registration inputs\n\s+if: \$\{\{ steps\.marketplace_app\.outputs\.configured == 'false' \}\}/);
  assert.match(release, /repositories: ai-code\n\s+permission-actions: write/);
});

test("market notification derives the central request from a verified immutable receipt", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "market-notify-"));
  t.after(() => fs.rmSync(dir, {recursive:true,force:true}));
  const receipt = {ok:true, publication_verified:true,published:true,draft:false,prerelease:false,kind:"stable",
    release_id:12,tag:"codex-plugin-any/v1.0.0",revision:"a".repeat(40),
    assets_sha256:{"codex-plugin-any-1.0.0-release-bundle.zip":"b".repeat(64)}};
  const file = path.join(dir,"receipt.json");
  const run = (record) => {
    fs.writeFileSync(file,JSON.stringify(record));
    return spawnSync("python3",[path.join(root,".github/scripts/notify_marketplace.py"),file,"--preview"],{encoding:"utf8"});
  };
  const result=run(receipt);
  assert.equal(result.status,0,result.stderr);
  assert.deepEqual(JSON.parse(result.stdout),{ref:"main",inputs:{plugin:"codex-plugin-any",version:"1.0.0",release_id:"12",source_sha:receipt.revision,bundle_sha256:"b".repeat(64)}});
  for (const overrides of [{published:false},{draft:true},{kind:"preview"},{publication_verified:false},{assets_sha256:{}},{release_id:true}]) {
    assert.notEqual(run({...receipt,...overrides}).status,0);
  }
});
