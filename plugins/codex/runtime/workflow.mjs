import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const maxBytes = 64 * 1024;

function readText(file) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
  try {
    const info = fs.fstatSync(fd);
    if (!info.isFile() || info.size > maxBytes) throw new Error("Workflow must be a regular UTF-8 file of at most 64 KiB.");
    const buffer = Buffer.alloc(maxBytes + 1);
    let size = 0;
    while (size < buffer.length) {
      const count = fs.readSync(fd, buffer, size, buffer.length - size, null);
      if (!count) break;
      size += count;
    }
    if (size > maxBytes) throw new Error("Workflow exceeds 64 KiB.");
    return new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, size));
  } finally {
    fs.closeSync(fd);
  }
}

// Only this integer setting is interpreted. All other Markdown stays host guidance.
function alignmentRounds(markdown) {
  const lines = markdown.replace(/^\uFEFF/, "").split(/\r?\n/);
  if (lines[0]?.trim() !== "---") return 2;
  const end = lines.findIndex((line, index) => index > 0 && line.trim() === "---");
  const header = lines.slice(1, end === -1 ? lines.length : end);
  const settings = header.filter(line => /^alignment_rounds\s*:/.test(line));
  if (!settings.length) return 2;
  const raw = settings[0].slice(settings[0].indexOf(":") + 1).trim();
  const value = Number(raw);
  if (end === -1 || settings.length !== 1 || !/^[1-9]\d*$/.test(raw) || !Number.isSafeInteger(value) || value < 2) {
    throw new Error("Use one alignment_rounds integer of at least 2 in a closed project workflow header.");
  }
  return value;
}

export function readWorkflow(installationRoot, worktreeRoot) {
  const defaultText = readText(path.join(installationRoot, "skills/delegate-to-codex/references/workflow.md"));
  const folder = path.join(worktreeRoot, ".codex-plugin-any");
  const file = path.join(folder, "workflow.md");
  let projectText = "";
  let source = "bundled";
  try {
    if (!fs.lstatSync(folder).isDirectory()) throw new Error("Workflow directory must be a real directory, not a symbolic link.");
    if (!fs.lstatSync(file).isFile()) throw new Error("Project workflow must be a regular file, not a symbolic link.");
    projectText = readText(file);
    source = ".codex-plugin-any/workflow.md";
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const sha256 = crypto.createHash("sha256").update(JSON.stringify([source, defaultText, projectText])).digest("hex");
  return { defaultText, projectText, sha256, source, alignmentRounds: alignmentRounds(projectText) };
}
