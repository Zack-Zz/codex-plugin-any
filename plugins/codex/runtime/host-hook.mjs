import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { denial, processHook } from "./host-context.mjs";

const installationRoot = fileURLToPath(new URL("../", import.meta.url));
const host = process.argv[2];
try {
  const input = JSON.parse(fs.readFileSync(0, "utf8"));
  process.stdout.write(JSON.stringify(processHook(host, input, { installationRoot })));
} catch (error) {
  process.stdout.write(JSON.stringify(denial(host, error.message)));
}
