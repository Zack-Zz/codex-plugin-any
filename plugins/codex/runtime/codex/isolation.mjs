import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { atomicJson, digest } from "../jobs/store.mjs";

const excluded = new Set([".git", ".codex", ".ssh", ".aws", ".azure", ".gnupg"]);
const protectedComponent = (component) => excluded.has(component.toLowerCase()) || component.toLowerCase().startsWith(".cpa-");
export function normalizePaths(paths) {
  if (paths === undefined) return ["."];
  if (!Array.isArray(paths) || !paths.length) throw Object.assign(new Error("access.paths must contain relative paths"), { code: "invalid_request" });
  return paths.map((entry) => {
    if (typeof entry !== "string" || !entry || entry.includes("\\") || entry.includes("\0") || path.posix.isAbsolute(entry) || entry.split("/").includes("..")) {
      throw Object.assign(new Error("Access path escapes the worktree"), { code: "unsupported_scope" });
    }
    const normalized = path.posix.normalize(entry).replace(/\/$/, "");
    if (normalized.split("/").some(protectedComponent)) throw Object.assign(new Error("Git and credential directories are excluded"), { code: "unsupported_scope" });
    return normalized;
  });
}
export function gitReadRoots(root) {
  try {
    return ["--absolute-git-dir", "--git-common-dir"].map((flag) => path.resolve(root, execFileSync("git", ["rev-parse", flag], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim()));
  } catch { return []; }
}
function withinPaths(name, paths) {
  return paths.some(entry => entry === "." || name === entry || name.startsWith(entry + "/"));
}
function entries(root, { writePaths, selectedFile } = {}) {
  const result = Object.create(null);
  let bytes = 0;
  let count = 0;
  function add(next) {
    if (Object.hasOwn(result, next) || next.split("/").some(protectedComponent)) return;
    // A link outside the requested write paths is neither input to copy nor output to publish.
    const file = safeFile(root, next, { skipLinks: writePaths && !withinPaths(next, writePaths) });
    if (!file || !fs.existsSync(file) || !fs.lstatSync(file).isFile()) return;
    const stat = fs.statSync(file);
    bytes += stat.size;
    if (bytes > 256 * 1024 * 1024 || ++count > 25000) throw Object.assign(new Error("Worktree snapshot exceeds the local isolation limit"), { code: "unsupported_scope" });
    result[next] = { sha256: digest(fs.readFileSync(file)), mode: stat.mode & 0o777 };
  }
  if (selectedFile) add(selectedFile);
  if (writePaths && gitReadRoots(root).length) {
    const files = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: root, encoding: "utf8", maxBuffer: 16 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
    for (const relative of new Set(files.split("\0").filter(Boolean))) add(relative);
    return result;
  }
  function visit(relative) {
    for (const name of fs.readdirSync(path.join(root, relative)).sort()) {
      if (protectedComponent(name) || writePaths && ["node_modules", "target", "dist", "build", "coverage", ".venv", "__pycache__"].includes(name)) continue;
      const next = path.posix.join(relative, name);
      const file = path.join(root, next);
      const stat = fs.lstatSync(file);
      if (stat.isSymbolicLink()) {
        if (!writePaths) throw Object.assign(new Error(`Output contains a symbolic link: ${next}`), { code: "scope_conflict" });
        continue;
      }
      if (stat.isDirectory()) visit(next);
      else if (stat.isFile()) {
        add(next);
      }
    }
  }
  visit("");
  return result;
}
function safeFile(root, relative, { skipLinks = false } = {}) {
  const parts = relative.split("/");
  if (parts.some(protectedComponent)) throw Object.assign(new Error("Metadata and credential directories cannot be written"), { code: "unsupported_scope" });
  let current = root;
  for (const part of parts) {
    current = path.join(current, part);
    if (fs.existsSync(current) || (() => { try { return fs.lstatSync(current).isSymbolicLink(); } catch { return false; } })()) {
      if (fs.lstatSync(current).isSymbolicLink()) {
        if (skipLinks) return null;
        throw Object.assign(new Error(`Symbolic link prevents safe write: ${relative}`), { code: "scope_conflict" });
      }
    }
  }
  return current;
}
export function snapshotWorkspace(source, destination, paths, selectedFile) {
  for (const relative of paths) safeFile(source, relative);
  const baseline = entries(source, { writePaths: paths, selectedFile });
  if (selectedFile && !Object.hasOwn(baseline, selectedFile)) {
    throw Object.assign(new Error("The selected file is no longer a regular file: " + selectedFile), { code: "scope_conflict" });
  }
  fs.rmSync(destination, { recursive: true, force: true });
  fs.mkdirSync(destination, { recursive: true, mode: 0o700 });
  for (const [relative, entry] of Object.entries(baseline)) {
    const target = path.join(destination, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(safeFile(source, relative), target);
    fs.chmodSync(target, entry.mode);
    if (digest(fs.readFileSync(target)) !== entry.sha256) throw Object.assign(new Error("Worktree changed while creating snapshot"), { code: "scope_conflict" });
  }
  return baseline;
}
export function applyWorkspace(source, destination, baseline, paths, publish, journalPath, exactFile) {
  const after = entries(destination);
  const changed = [...new Set([...Object.keys(baseline), ...Object.keys(after)])]
    .filter((name) => JSON.stringify(baseline[name]) !== JSON.stringify(after[name]));
  const allowed = (name) => exactFile ? name === exactFile : withinPaths(name, paths);
  const changes = changed.map((name) => ({ path: name, action: !after[name] ? "delete" : !baseline[name] ? "add" : "modify", authorized: allowed(name) }));
  const conflicts = [];
  if (!publish) return { changes, applied: [], conflicts };
  const selectedOutput = exactFile && fs.lstatSync(safeFile(destination, exactFile), { throwIfNoEntry: false });
  if (selectedOutput && !selectedOutput.isFile()) {
    return { changes, applied: [], conflicts: [exactFile] };
  }
  const currentEntry = (name) => {
    const target = safeFile(source, name);
    return fs.existsSync(target) && fs.lstatSync(target).isFile() ? { sha256: digest(fs.readFileSync(target)), mode: fs.statSync(target).mode & 0o777 } : undefined;
  };
  for (const change of changes.filter((entry) => entry.authorized)) {
    try {
      const current = currentEntry(change.path);
      if (JSON.stringify(current) !== JSON.stringify(baseline[change.path])) conflicts.push(change.path);
    } catch { conflicts.push(change.path); }
  }
  if (conflicts.length) return { changes, applied: [], conflicts };
  const prepared = [];
  const applied = [];
  const recoveryArtifacts = [];
  const rollbackConflicts = [];
  let applyError;
  const retain = (file) => { if (fs.existsSync(file) && !recoveryArtifacts.includes(file)) recoveryArtifacts.push(file); };
  const occupied = (file) => { try { fs.lstatSync(file); return true; } catch (error) { if (error.code === "ENOENT") return false; throw error; } };
  const metadata = (file) => {
    const stat = fs.lstatSync(file);
    if (!stat.isFile()) return null;
    return { sha256: digest(fs.readFileSync(file)), mode: stat.mode & 0o777, dev: stat.dev, ino: stat.ino };
  };
  const matches = (actual, expected) => actual && expected && actual.sha256 === expected.sha256 && actual.mode === expected.mode;
  const retention = () => recoveryArtifacts.length ? {
    recoveryRetention: "until_explicit_cleanup",
    recoveryNotice: { en: "Recovery files are retained until you explicitly authorize cleanup.", "zh-CN": "恢复文件将保留，直至你明确授权清理。" }
  } : {};
  const saveJournal = (phase) => { if (journalPath) atomicJson(journalPath, { phase, prepared, applied, conflicts, rollbackConflicts, recoveryArtifacts, ...retention() }); };
  const conflict = (item, message) => {
    if (!conflicts.includes(item.path)) conflicts.push(item.path);
    throw new Error(`${message}: ${item.path}`);
  };
  const restore = (item, file) => {
    // link is an atomic no-clobber operation. A concurrent editor may win the
    // pathname, in which case both its file and our recovery file remain intact.
    safeFile(source, item.path);
    fs.linkSync(file, item.target);
  };
  try {
    // Staging directories are exclusive and on the target filesystem. The
    // journal names each recovery location before any original is detached.
    for (const change of changes.filter((entry) => entry.authorized)) {
      const target = safeFile(source, change.path);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      const privateDirectory = fs.mkdtempSync(path.join(path.dirname(target), ".cpa-"));
      const item = { ...change, target, privateDirectory, stage: path.join(privateDirectory, "content.stage"),
        backup: path.join(privateDirectory, "original.backup"), rollback: path.join(privateDirectory, "published.rollback"),
        probe: path.join(privateDirectory, "link-probe"), probeLink: path.join(privateDirectory, "link-probe.link"),
        hadOriginal: Boolean(baseline[change.path]), detached: false, published: false };
      prepared.push(item);
      if (item.hadOriginal && journalPath) {
        item.evidenceDirectory = fs.mkdtempSync(path.join(path.dirname(journalPath), "copyback-original-"));
        item.evidenceLink = path.join(item.evidenceDirectory, "original");
      }
      // Unsupported filesystems must fail while originals are still in place;
      // the same no-clobber primitive is required for both publication and undo.
      fs.writeFileSync(item.probe, "", { flag: "wx", mode: 0o600 });
      fs.linkSync(item.probe, item.probeLink);
      fs.rmSync(item.probeLink);
      fs.rmSync(item.probe);
      if (change.action !== "delete") {
        fs.copyFileSync(safeFile(destination, change.path), item.stage, fs.constants.COPYFILE_EXCL);
        fs.chmodSync(item.stage, after[change.path].mode);
        item.publicationIdentity = metadata(item.stage);
      }
    }
    saveJournal("prepared");
    for (const item of prepared) {
      safeFile(source, item.path);
      if (item.hadOriginal) {
        item.detachmentAttempted = true;
        saveJournal("detaching");
        fs.renameSync(item.target, item.backup);
        item.detached = true;
        saveJournal("detached");
        // Compare the actual inode removed from the pathname, rather than a
        // prior pathname read which an editor could replace before the move.
        if (!matches(metadata(item.backup), baseline[item.path])) conflict(item, "Target changed during detachment");
        // An editor may still hold a writable fd to this inode. Preserve a
        // hard link, not a byte copy, even after a completely successful publish.
        // Nothing here automatically removes the retained recovery link.
        if (item.evidenceLink) {
          try {
            fs.linkSync(item.backup, item.evidenceLink);
            retain(item.evidenceLink);
          } catch (error) {
            if (error.code !== "EXDEV") throw error;
            retain(item.backup);
          }
        } else retain(item.backup);
        saveJournal("original-retained");
      }
      if (item.action === "delete") {
        if (occupied(item.target)) conflict(item, "An editor recreated the deleted path");
      } else {
        try { fs.linkSync(item.stage, item.target); }
        catch (error) { if (error.code === "EEXIST") conflict(item, "An editor occupied the publication path"); throw error; }
        item.published = true;
      }
      applied.push(item.path);
      saveJournal("applying");
    }
    saveJournal("applied");
  } catch (error) {
    applyError = { code: "scope_apply_failed", message: error.message };
    for (const item of [...prepared].reverse()) {
      if (!item.detached && !item.published) continue;
      const name = item.path;
      try {
        if (item.published) {
          safeFile(source, name);
          // Detach before inspecting. Never unlink a pathname after checking
          // it, and never use an overwriting rename to restore an old file.
          fs.renameSync(item.target, item.rollback);
          const removed = metadata(item.rollback);
          if (!matches(removed, after[name]) || removed.dev !== item.publicationIdentity.dev || removed.ino !== item.publicationIdentity.ino) {
            retain(item.rollback);
            try { restore(item, item.rollback); } catch {}
            throw new Error("Editor replacement was detached during rollback");
          }
        }
        if (item.detached) restore(item, item.backup);
        if (applied.includes(name)) applied.splice(applied.indexOf(name), 1);
      } catch {
        rollbackConflicts.push(name);
        retain(item.backup);
        retain(item.rollback);
      }
    }
  } finally {
    for (const item of prepared) {
      for (const artifact of [item.stage, item.backup, item.rollback, item.probe, item.probeLink].filter((file) => !recoveryArtifacts.includes(file))) {
        try { fs.rmSync(artifact, { force: true }); }
        catch (error) {
          recoveryArtifacts.push(artifact);
          applyError ??= { code: "scope_cleanup_failed", message: error.message };
        }
      }
      try { fs.rmdirSync(item.privateDirectory); }
      catch (error) {
        if (error.code !== "ENOTEMPTY") {
          retain(item.privateDirectory);
          applyError ??= { code: "scope_cleanup_failed", message: error.message };
        }
      }
      if (item.evidenceDirectory && !recoveryArtifacts.includes(item.evidenceLink)) {
        try { fs.rmdirSync(item.evidenceDirectory); }
        catch (error) {
          retain(item.evidenceDirectory);
          applyError ??= { code: "scope_cleanup_failed", message: error.message };
        }
      }
    }
  }
  try { saveJournal(applyError ? "failed" : "applied"); }
  catch (error) { retain(journalPath); applyError ??= { code: "scope_journal_failed", message: error.message }; }
  return { changes, applied, conflicts, recoveryArtifacts, ...retention(), ...(applyError ? { applyError, rollbackConflicts } : {}) };
}
