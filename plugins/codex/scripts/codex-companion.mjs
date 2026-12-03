#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { parseArgs, splitRawArgumentString } from "./lib/args.mjs";
import { getCodexAuthStatus, getCodexAvailability, getSessionRuntimeStatus, importExternalAgentSession } from "./lib/codex.mjs";
import { resolveClaudeSessionPath } from "./lib/claude-session-transfer.mjs";
import { resolveReviewTarget } from "./lib/git.mjs";
import { binaryAvailable } from "./lib/process.mjs";
import { getConfig, listJobs, resolveStateDir, setConfig } from "./lib/state.mjs";
import { resolveWorkspaceRoot } from "./lib/workspace.mjs";
import { renderSetupReport } from "./lib/render.mjs";

const VALID_REASONING_EFFORTS = new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]);
const MODEL_ALIASES = new Map([["spark", "gpt-5.3-codex-spark"]]);
const MIGRATION_NOTICE = "Use delegate-to-codex in the original host conversation: workflow → align → align(question) → accept-alignment → start/continue → result → followup/assess(review)/ack(delivery). Legacy execution and latest-thread inference are disabled.";

function printUsage() {
  console.log(
    [
      "Usage:",
      "  node scripts/codex-companion.mjs setup [--enable-review-gate|--disable-review-gate] [--json]",
      "  node scripts/codex-companion.mjs review-target [file|directory|--file <file>|--directory <dir>] [--cwd <dir>] [--adversarial] [--wait|--background] [--base <ref>] [--scope <auto|working-tree|branch>]",
      "  Work is dispatched only through the host delegate-to-codex skill.",
      "  node scripts/codex-companion.mjs transfer [--source <claude-jsonl>] [--json]",
      "  node scripts/codex-companion.mjs status <legacy-job-id> [--json]",
      "  node scripts/codex-companion.mjs result <legacy-job-id> [--json]",
      "  Legacy status/result are read-only diagnostic evidence, not accepted delivery."
    ].join("\n")
  );
}

function outputResult(value, asJson) {
  if (asJson) {
    console.log(JSON.stringify(value, null, 2));
  } else {
    process.stdout.write(value);
  }
}

function outputCommandResult(payload, rendered, asJson) {
  outputResult(asJson ? payload : rendered, asJson);
}

function normalizeRequestedModel(model) {
  if (model == null) {
    return null;
  }
  const normalized = String(model).trim();
  if (!normalized) {
    return null;
  }
  return MODEL_ALIASES.get(normalized.toLowerCase()) ?? normalized;
}

function normalizeReasoningEffort(effort) {
  if (effort == null) {
    return null;
  }
  const normalized = String(effort).trim().toLowerCase();
  if (!normalized) {
    return null;
  }
  if (!VALID_REASONING_EFFORTS.has(normalized)) {
    throw new Error(
      `Unsupported reasoning effort "${effort}". Use one of: none, minimal, low, medium, high, xhigh, max, ultra.`
    );
  }
  return normalized;
}

function normalizeArgv(argv) {
  if (argv.length === 1) {
    const [raw] = argv;
    if (!raw || !raw.trim()) {
      return [];
    }
    return splitRawArgumentString(raw);
  }
  return argv;
}

function parseCommandInput(argv, config = {}) {
  return parseArgs(normalizeArgv(argv), {
    ...config,
    aliasMap: {
      C: "cwd",
      ...(config.aliasMap ?? {})
    }
  });
}

function resolveCommandCwd(options = {}) {
  return options.cwd ? path.resolve(process.cwd(), options.cwd) : process.cwd();
}

function resolveCommandWorkspace(options = {}) {
  return resolveWorkspaceRoot(resolveCommandCwd(options));
}

async function buildSetupReport(cwd, actionsTaken = []) {
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const nodeStatus = binaryAvailable("node", ["--version"], { cwd });
  const npmStatus = binaryAvailable("npm", ["--version"], { cwd });
  const codexStatus = getCodexAvailability(cwd);
  const authStatus = await getCodexAuthStatus(cwd);
  const config = getConfig(workspaceRoot);

  const nextSteps = [];
  if (!codexStatus.available) {
    nextSteps.push("Install Codex with `npm install -g @openai/codex`.");
  }
  if (codexStatus.available && !authStatus.loggedIn && authStatus.requiresOpenaiAuth) {
    nextSteps.push("Run `!codex login`.");
    nextSteps.push("If browser login is blocked, retry with `!codex login --device-auth` or `!codex login --with-api-key`.");
  }
  if (!config.stopReviewGate) {
    nextSteps.push("Optional: run `/codex-plugin-any:setup --enable-review-gate` to require a fresh review before stop.");
  }

  return {
    ready: nodeStatus.available && codexStatus.available && authStatus.loggedIn,
    node: nodeStatus,
    npm: npmStatus,
    codex: codexStatus,
    auth: authStatus,
    sessionRuntime: getSessionRuntimeStatus(process.env, workspaceRoot),
    reviewGateEnabled: Boolean(config.stopReviewGate),
    actionsTaken,
    nextSteps
  };
}

async function handleSetup(argv) {
  const { options } = parseCommandInput(argv, {
    valueOptions: ["cwd"],
    booleanOptions: ["json", "enable-review-gate", "disable-review-gate"]
  });

  if (options["enable-review-gate"] && options["disable-review-gate"]) {
    throw new Error("Choose either --enable-review-gate or --disable-review-gate.");
  }

  const cwd = resolveCommandCwd(options);
  const workspaceRoot = resolveCommandWorkspace(options);
  const actionsTaken = [];

  if (options["enable-review-gate"]) {
    setConfig(workspaceRoot, "stopReviewGate", true);
    actionsTaken.push(`Enabled the stop-time review gate for ${workspaceRoot}.`);
  } else if (options["disable-review-gate"]) {
    setConfig(workspaceRoot, "stopReviewGate", false);
    actionsTaken.push(`Disabled the stop-time review gate for ${workspaceRoot}.`);
  }

  const finalReport = await buildSetupReport(cwd, actionsTaken);
  outputResult(options.json ? finalReport : renderSetupReport(finalReport), options.json);
}

function renderTransferResult(payload) {
  const lines = [
    "Transferred the Claude session into a Codex thread with visible turn history.",
    `Codex session ID: ${payload.threadId}`,
    `Resume in Codex: ${payload.resumeCommand}`
  ];
  return `${lines.join("\n")}\n`;
}

async function executeTransfer(cwd, options = {}) {
  const sourcePath = resolveClaudeSessionPath(cwd, {
    source: options.source
  });
  const result = await importExternalAgentSession(cwd, { sourcePath });
  const payload = {
    threadId: result.threadId,
    resumeCommand: `codex resume ${result.threadId}`,
    sourcePath,
    sessionId: path.basename(sourcePath, ".jsonl")
  };

  return {
    payload,
    rendered: renderTransferResult(payload)
  };
}

async function handleTransfer(argv) {
  const { options } = parseCommandInput(argv, {
    valueOptions: ["cwd", "source"],
    booleanOptions: ["json"]
  });

  const cwd = resolveCommandCwd(options);
  const { payload, rendered } = await executeTransfer(cwd, {
    source: options.source
  });
  outputCommandResult(payload, rendered, options.json);
}

function existingReviewPath(value, cwd) {
  try {
    const resolved = fs.realpathSync(path.resolve(cwd, value));
    const stat = fs.statSync(resolved);
    if (stat.isFile()) return { type: "file", path: resolved };
    if (stat.isDirectory()) return { type: "directory", path: resolved };
    return null;
  } catch {
    return null;
  }
}

function handleReviewTarget(argv) {
  // Slash commands pass raw user arguments as one safely quoted string after the
  // fixed adversarial switch; direct argv calls remain unchanged.
  if (argv.length === 2 && argv[0] === "--adversarial") {
    argv = [argv[0], ...normalizeArgv([argv[1]])];
  }
  const { options, positionals } = parseCommandInput(argv, {
    valueOptions: ["base", "scope", "model", "effort", "cwd", "directory", "file"],
    booleanOptions: ["adversarial", "wait", "background", "json"],
    aliasMap: { m: "model" }
  });
  if (options.wait && options.background) throw new Error("Choose either --wait or --background.");
  if (options.scope && !["auto", "working-tree", "branch"].includes(options.scope)) {
    throw new Error("Unsupported review scope. Use auto, working-tree, or branch.");
  }
  if (positionals.some(value => value.startsWith("--"))) throw new Error("Unsupported review option.");
  const cwd = resolveCommandCwd(options);
  if (options.cwd !== undefined && existingReviewPath(".", cwd)?.type !== "directory") {
    throw new Error("Select an existing working directory with --cwd.");
  }
  if (options.file !== undefined && options.directory !== undefined) {
    throw new Error("--file and --directory are mutually exclusive.");
  }
  let selected = null;
  if (options.file !== undefined || options.directory !== undefined) {
    const type = options.file !== undefined ? "file" : "directory";
    selected = existingReviewPath(options[type], cwd);
    if (selected?.type !== type) throw new Error(`Select an existing review ${type} with --${type}.`);
  } else {
    // Quoted paths survive tokenization. Joining prefixes also preserves a raw
    // slash argument containing an unquoted path with spaces when it exists.
    for (let count = positionals.length; count > 0; count -= 1) {
      selected = existingReviewPath(positionals.slice(0, count).join(" "), cwd);
      if (selected) {
        positionals.splice(0, count);
        break;
      }
    }
    if (!selected && options.cwd !== undefined) selected = existingReviewPath(".", cwd);
  }
  const focusText = positionals.join(" ").trim();
  if (!options.adversarial && focusText) throw new Error("Normal review accepts a file or directory, not focus text. Use adversarial-review for focused review.");
  const selectedCwd = selected ? (selected.type === "file" ? path.dirname(selected.path) : selected.path) : cwd;
  const workspaceRoot = resolveWorkspaceRoot(selectedCwd);
  const paths = selected ? [path.relative(workspaceRoot, selected.path).split(path.sep).join("/") || "."] : null;
  const selection = selected ? { [selected.type]: selected.path, paths } : {};
  const currentContents = selected && options.base === undefined && options.scope === undefined;
  const resolvedTarget = currentContents
    ? { mode: selected.type, label: `${selected.type} current contents`, explicit: true }
    : resolveReviewTarget(selectedCwd, { base: options.base, scope: options.scope });
  const target = { ...resolvedTarget, ...selection };
  const kind = options.adversarial ? "adversarial-review" : "review";
  const goal = [
    `Read-only ${kind}: ${target.label}.`,
    currentContents
      ? `Review the selected ${selected.type}'s current contents${selected.type === "directory" ? ", including tracked and untracked files" : ", whether tracked or untracked"}. No Git base or commit hash is required.`
      : target.mode === "branch"
        ? `Compare ${target.baseRef}...HEAD (merge-base branch comparison); inspect relevant source and tests.`
        : "Review staged, unstaged, and untracked working-tree changes; inspect relevant source and tests.",
    selected ? `Limit the review to ${selected.type} ${JSON.stringify(selected.path)} (relative scope ${JSON.stringify(paths[0])}).${currentContents ? "" : ` Run read-only Git comparisons from the worktree root with Git pathspec -- ${JSON.stringify(`:(top,literal)${paths[0] === "." ? "" : paths[0]}`)}.`}` : "",
    options.adversarial
      ? "Challenge the approach, design choices, tradeoffs, and assumptions, as well as concrete defects."
      : currentContents ? "Identify concrete defects in the selected current contents." : "Identify concrete defects introduced by the selected changes.",
    focusText ? `User focus (preserve exactly): ${focusText}` : "",
    "Use the user's natural-language instructions and existing evidence to guide the review. Do not fix issues or apply patches. Report trigger, cause, impact, file/line evidence, and verification boundaries."
  ].filter(Boolean).join("\n");
  const model = normalizeRequestedModel(options.model);
  const effort = normalizeReasoningEffort(options.effort);
  const brief = {
    goal, kind, reviewTarget: target,
    ...(selected ? { [selected.type]: paths[0] } : {}),
    ...(model ? { model } : {}), ...(effort ? { effort } : {}),
    acceptance: [
      currentContents
        ? `Review the selected ${selected.type}'s current contents without editing files.`
        : "Review the selected Git target within the selected file or directory, if any, and preserve the requested focus without editing files.",
      "For each material finding, provide trigger, direct cause, impact and exact file/line evidence; distinguish hypotheses.",
      "State the actual verification performed and remaining unverified conditions, including if no findings are confirmed."
    ],
    access: { mode: "read-only" },
    constraints: ["Review only; do not fix issues or apply patches.", "Keep original re-review numbering where applicable."]
  };
  outputResult({ kind, target, ...selection, focusText, brief, model,
    effort, execution: options.background ? "background" : "wait",
    access: { mode: "read-only" } }, true);
}

function handleLegacyDiagnostic(command, argv) {
  const { options, positionals } = parseCommandInput(argv, {
    valueOptions: ["cwd"], booleanOptions: ["json"]
  });
  if (positionals.length !== 1 || positionals[0].startsWith("-")) throw new Error(MIGRATION_NOTICE);
  const workspaceRoot = resolveCommandWorkspace(options);
  const job = listJobs(workspaceRoot).find(item => item.id === positionals[0]);
  if (!job) throw new Error(`No exact legacy job ID found. ${MIGRATION_NOTICE}`);
  const notice = "Legacy read-only diagnostic evidence. The original host must assess scope, claims and acceptance; do not forward this output verbatim or mark the task accepted. New work uses delegate-to-codex.";
  // The old readStoredJob path creates its directory. Diagnostics must not write
  // state, even when a stale state entry has no remaining job file.
  let storedJob = null;
  if (command === "result") {
    const jobsDir = path.join(resolveStateDir(workspaceRoot), "jobs");
    const jobFile = path.resolve(jobsDir, `${job.id}.json`);
    if (path.dirname(jobFile) !== jobsDir) throw new Error("Invalid legacy job ID.");
    if (fs.existsSync(jobFile)) storedJob = JSON.parse(fs.readFileSync(jobFile, "utf8"));
  }
  const payload = { legacy: true, readOnly: true, accepted: false, notice, job,
    ...(command === "result" ? { storedJob } : {}) };
  // Always return structured evidence rather than a user-ready legacy rendering.
  outputResult(payload, true);
}

async function main() {
  const [subcommand, ...argv] = process.argv.slice(2);
  if (!subcommand || subcommand === "help" || subcommand === "--help") return printUsage();
  switch (subcommand) {
    case "setup": return handleSetup(argv);
    case "transfer": return handleTransfer(argv);
    case "review-target": return handleReviewTarget(argv);
    case "status":
    case "result": return handleLegacyDiagnostic(subcommand, argv);
    case "task":
    case "review":
    case "adversarial-review":
    case "task-worker":
    case "task-resume-candidate":
    case "cancel": throw new Error(MIGRATION_NOTICE);
    default: throw new Error(`Unknown subcommand: ${subcommand}`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
