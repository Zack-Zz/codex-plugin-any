import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { applyWorkspace, normalizePaths, snapshotWorkspace } from "../plugins/codex/runtime/codex/isolation.mjs";

function fixture(t, files = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cpa-copyback-"));
  const source = path.join(root, "source"), copy = path.join(root, "copy");
  fs.mkdirSync(source);
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(source, name), text, { mode: 0o755 });
  const baseline = snapshotWorkspace(source, copy, ["."]);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, source, copy, baseline, journal: path.join(root, "journal.json") };
}
function duringPublication(target, callback, run) {
  const rename = fs.renameSync, link = fs.linkSync;
  let injected = false;
  const intercept = (from, to) => {
    if (!injected && to === target && String(from).endsWith(".stage")) { injected = true; callback(); }
  };
  fs.renameSync = (from, to) => { intercept(from, to); return rename(from, to); };
  fs.linkSync = (from, to) => { intercept(from, to); return link(from, to); };
  try { const result = run(); assert.equal(injected, true); return result; }
  finally { fs.renameSync = rename; fs.linkSync = link; }
}

test("an editor occupying a new path during publication is never overwritten", (t) => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.copy, "new.txt"), "codex");
  const target = path.join(f.source, "new.txt");
  const result = duringPublication(target, () => fs.writeFileSync(target, "editor"), () => applyWorkspace(f.source, f.copy, f.baseline, ["."], true, f.journal));
  assert.equal(fs.readFileSync(target, "utf8"), "editor");
  assert.deepEqual(result.applied, []);
  assert.ok(result.applyError);
});

test("an editor saving an existing path at the final publication keeps its new file and the original backup", (t) => {
  const f = fixture(t, { "a.txt": "original" });
  fs.writeFileSync(path.join(f.copy, "a.txt"), "codex");
  const target = path.join(f.source, "a.txt");
  const result = duringPublication(target, () => fs.writeFileSync(target, "editor"), () => applyWorkspace(f.source, f.copy, f.baseline, ["."], true, f.journal));
  assert.equal(fs.readFileSync(target, "utf8"), "editor");
  assert.ok(result.applyError);
  assert.ok(result.recoveryArtifacts.some((file) => fs.existsSync(file) && fs.statSync(file).isFile() && fs.readFileSync(file, "utf8") === "original"));
  const journal = JSON.parse(fs.readFileSync(f.journal));
  assert.equal(journal.phase, "failed");
  assert.ok(journal.recoveryArtifacts.length);
});

test("rollback never replaces an editor save after an earlier file was published", (t) => {
  const f = fixture(t, { "a.txt": "original a", "b.txt": "original b" });
  fs.writeFileSync(path.join(f.copy, "a.txt"), "codex a"); fs.writeFileSync(path.join(f.copy, "b.txt"), "codex b");
  const targetA = path.join(f.source, "a.txt"), targetB = path.join(f.source, "b.txt");
  const rename = fs.renameSync, link = fs.linkSync;
  let saveDuringRollback = false;
  fs.renameSync = (from, to) => {
    if (from === targetA && String(to).includes("rollback")) { const result = rename(from, to); fs.writeFileSync(targetA, "editor a"); saveDuringRollback = true; return result; }
    if (String(from).endsWith(".backup") && to === targetA) { fs.writeFileSync(targetA, "editor a"); saveDuringRollback = true; }
    if (String(from).endsWith(".stage") && to === targetB) throw new Error("publish b failed");
    return rename(from, to);
  };
  fs.linkSync = (from, to) => {
    if (String(from).endsWith(".stage") && to === targetB) throw new Error("publish b failed");
    return link(from, to);
  };
  let result;
  try { result = applyWorkspace(f.source, f.copy, f.baseline, ["."], true, f.journal); }
  finally { fs.renameSync = rename; fs.linkSync = link; }
  assert.equal(fs.readFileSync(targetA, "utf8"), "editor a");
  assert.equal(fs.readFileSync(targetB, "utf8"), "original b");
  assert.ok(result.applyError);
  assert.ok(result.rollbackConflicts.includes("a.txt"));
  assert.ok(saveDuringRollback);
});

test("a delete races with editor replacement without unlinking the replacement", (t) => {
  const f = fixture(t, { "a.txt": "original" });
  fs.unlinkSync(path.join(f.copy, "a.txt"));
  const target = path.join(f.source, "a.txt");
  const unlink = fs.unlinkSync, rename = fs.renameSync;
  let injected = false;
  fs.unlinkSync = (file) => { if (file === target) { injected = true; fs.writeFileSync(target, "editor"); } return unlink(file); };
  fs.renameSync = (from, to) => {
    if (from === target && String(to).includes("backup")) { const result = rename(from, to); injected = true; fs.writeFileSync(target, "editor"); return result; }
    return rename(from, to);
  };
  let result;
  try { result = applyWorkspace(f.source, f.copy, f.baseline, ["."], true, f.journal); }
  finally { fs.unlinkSync = unlink; fs.renameSync = rename; }
  assert.equal(injected, true);
  assert.equal(fs.readFileSync(target, "utf8"), "editor");
  assert.ok(result.applyError);
  assert.ok(result.recoveryArtifacts.length);
});

test("failed or interrupted work lists differences without publishing or making recovery artifacts", (t) => {
  const f = fixture(t, { "a.txt": "original" });
  fs.writeFileSync(path.join(f.copy, "a.txt"), "codex");
  const result = applyWorkspace(f.source, f.copy, f.baseline, ["."], false, f.journal);
  assert.equal(fs.readFileSync(path.join(f.source, "a.txt"), "utf8"), "original");
  assert.equal(result.changes.length, 1); assert.deepEqual(result.applied, []);
  assert.equal(fs.existsSync(f.journal), false);
});

test("a filesystem without no-clobber hard links fails before detaching an original", (t) => {
  const f = fixture(t, { "a.txt": "original" });
  fs.writeFileSync(path.join(f.copy, "a.txt"), "codex");
  const link = fs.linkSync;
  fs.linkSync = () => { throw Object.assign(new Error("hard links unsupported"), { code: "ENOTSUP" }); };
  let result;
  try { result = applyWorkspace(f.source, f.copy, f.baseline, ["."], true, f.journal); }
  finally { fs.linkSync = link; }
  assert.equal(fs.readFileSync(path.join(f.source, "a.txt"), "utf8"), "original");
  assert.ok(result.applyError);
  assert.deepEqual(result.applied, []);
});

for (const timing of ["during publication", "after publication"]) {
  test(`an original writable fd remains recoverable when saved ${timing}`, (t) => {
    const f = fixture(t, { "a.txt": "original" });
    const target = path.join(f.source, "a.txt");
    const fd = fs.openSync(target, "r+");
    t.after(() => fs.closeSync(fd));
    const identity = fs.fstatSync(fd);
    fs.writeFileSync(path.join(f.copy, "a.txt"), "codex");
    const save = () => { fs.writeSync(fd, Buffer.from("editor fd"), 0, 9, 0); fs.ftruncateSync(fd, 9); fs.fsyncSync(fd); };
    const run = () => applyWorkspace(f.source, f.copy, f.baseline, ["."], true, f.journal);
    const result = timing === "during publication" ? duringPublication(target, save, run) : run();
    if (timing === "after publication") save();
    assert.equal(fs.readFileSync(target, "utf8"), "codex");
    assert.ok(fs.fstatSync(fd).nlink > 0, "the editor's original inode needs a retained pathname");
    const retained = result.recoveryArtifacts.find((file) => {
      const stat = fs.statSync(file); return stat.dev === identity.dev && stat.ino === identity.ino;
    });
    assert.ok(retained);
    assert.equal(fs.readFileSync(retained, "utf8"), "editor fd");
    assert.ok(retained.startsWith(`${path.dirname(f.journal)}${path.sep}`));
    assert.equal(fs.statSync(path.dirname(retained)).mode & 0o077, 0);
    assert.equal(result.recoveryRetention, "until_explicit_cleanup");
    assert.ok(JSON.parse(fs.readFileSync(f.journal)).recoveryArtifacts.includes(retained));
  });
}

test("cross-device evidence storage retains the actual original inode beside the target", (t) => {
  const f = fixture(t, { "a.txt": "original" });
  const target = path.join(f.source, "a.txt"), fd = fs.openSync(target, "r+");
  t.after(() => fs.closeSync(fd));
  fs.writeFileSync(path.join(f.copy, "a.txt"), "codex");
  const link = fs.linkSync;
  fs.linkSync = (from, to) => {
    if (String(from).endsWith("original.backup") && !String(to).startsWith(`${f.source}${path.sep}`)) throw Object.assign(new Error("different device"), { code: "EXDEV" });
    return link(from, to);
  };
  let result;
  try { result = applyWorkspace(f.source, f.copy, f.baseline, ["."], true, f.journal); }
  finally { fs.linkSync = link; }
  fs.writeSync(fd, "saved after return", 0, "utf8");
  fs.ftruncateSync(fd, 18);
  assert.ok(fs.fstatSync(fd).nlink > 0);
  assert.equal(fs.readFileSync(target, "utf8"), "codex");
  const retained = result.recoveryArtifacts.find((file) => file.startsWith(`${f.source}${path.sep}`));
  assert.equal(fs.readFileSync(retained, "utf8"), "saved after return");
  assert.equal(result.recoveryRetention, "until_explicit_cleanup");
});

test("deleting a pathname also retains an editor's original writable inode", (t) => {
  const f = fixture(t, { "a.txt": "original" });
  const target = path.join(f.source, "a.txt"), fd = fs.openSync(target, "r+");
  t.after(() => fs.closeSync(fd));
  fs.unlinkSync(path.join(f.copy, "a.txt"));
  const result = applyWorkspace(f.source, f.copy, f.baseline, ["."], true, f.journal);
  assert.equal(fs.existsSync(target), false);
  fs.writeSync(fd, "late save", 0, "utf8"); fs.ftruncateSync(fd, 9);
  assert.equal(fs.readFileSync(result.recoveryArtifacts[0], "utf8"), "late save");
  assert.equal(result.recoveryRetention, "until_explicit_cleanup");
});

test("a caller without a job journal retains the original inode next to the target", (t) => {
  const f = fixture(t, { "a.txt": "original" });
  const target = path.join(f.source, "a.txt"), fd = fs.openSync(target, "r+");
  t.after(() => fs.closeSync(fd));
  fs.writeFileSync(path.join(f.copy, "a.txt"), "codex");
  const result = applyWorkspace(f.source, f.copy, f.baseline, ["."], true);
  fs.writeSync(fd, "late save", 0, "utf8"); fs.ftruncateSync(fd, 9);
  assert.equal(fs.readFileSync(target, "utf8"), "codex");
  assert.ok(result.recoveryArtifacts[0].startsWith(`${f.source}${path.sep}`));
  assert.equal(fs.readFileSync(result.recoveryArtifacts[0], "utf8"), "late save");
});

test("later delegated work cannot copy or target a retained adjacent original", (t) => {
  const f = fixture(t, { "a.txt": "original" });
  fs.writeFileSync(path.join(f.copy, "a.txt"), "codex");
  const result = applyWorkspace(f.source, f.copy, f.baseline, ["."], true);
  const relative = path.relative(f.source, result.recoveryArtifacts[0]);
  const nextCopy = path.join(f.root, "next-copy");
  const nextBaseline = snapshotWorkspace(f.source, nextCopy, ["."]);
  assert.equal(Object.hasOwn(nextBaseline, relative), false);
  assert.equal(fs.existsSync(path.join(nextCopy, relative)), false);
  assert.throws(() => normalizePaths([relative]), { code: "unsupported_scope" });
});
