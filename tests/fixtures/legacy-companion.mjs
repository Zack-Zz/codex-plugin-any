// Isolated adapter for historical high-level orchestration and upstream libraries.
// Not packaged; production CLI deliberately has no legacy execution routes.
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { handleReview, handleReviewCommand, handleTask, handleTaskWorker,
  handleStatus, handleResult, handleTaskResumeCandidate, handleCancel
} from "./legacy-orchestration.mjs";
const [command, ...args] = process.argv.slice(2);
try {
  switch (command) {
    case "setup":
    case "transfer": {
      const result = spawnSync(process.execPath, [fileURLToPath(new URL("../../plugins/codex/scripts/codex-companion.mjs", import.meta.url)), command, ...args], { stdio: "inherit" });
      if (result.error) throw result.error;
      process.exitCode = result.status ?? 1;
      break;
    }
    case "review": await handleReview(args); break;
    case "adversarial-review": await handleReviewCommand(args, { reviewName: "Adversarial Review" }); break;
    case "task": await handleTask(args, { workerScript: fileURLToPath(import.meta.url) }); break;
    case "task-worker": await handleTaskWorker(args); break;
    case "status": await handleStatus(args); break;
    case "result": await handleResult(args); break;
    case "task-resume-candidate": await handleTaskResumeCandidate(args); break;
    case "cancel": await handleCancel(args); break;
    default: throw new Error(`Unknown fixture command: ${command}`);
  }
} catch (error) {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
}
