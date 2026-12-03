"""Build the catalog's host packages with the pinned ai-code packaging tool."""
import argparse
import json
from pathlib import Path
import subprocess
import sys
import tempfile


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, default=Path(__file__).resolve().parents[1])
    parser.add_argument("--tools", type=Path, required=True)
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    root, tools = args.root.resolve(), args.tools.resolve()
    lock = json.loads((root / "plugins/codex/release/toolchain.lock.json").read_text())
    revision = subprocess.check_output(["git", "-C", str(tools), "rev-parse", "HEAD"], text=True).strip()
    if lock["repository"] != "Zack-Zz/ai-code" or revision != lock["revision"]:
        parser.error("Use a checkout at the trusted packaging revision")
    # Never run an uncommitted tool checkout with release credentials.
    if subprocess.check_output(["git", "-C", str(tools), "status", "--porcelain", "--untracked-files=normal"]).strip():
        parser.error("Packaging tools need a clean checkout")
    cli = [sys.executable, str(tools / "tooling/plugin_tool.py"), "--root", str(root)]
    subprocess.run([*cli, "validate", "--all"], check=True)
    product = json.loads((root / "plugins/codex/product.json").read_text())
    with tempfile.TemporaryDirectory() as tmp:
        destination = (args.output or Path(tmp) / "packages").resolve()
        subprocess.run([*cli, "build", "--all", "--host", "all", "--output", str(destination)], check=True)
        for host in product["hosts"]:
            package = destination / host / product["product_id"]
            subprocess.run([*cli, "package", "check", "--plugin", product["product_id"],
                            "--host", host, "--path", str(package)], check=True)
            smoke = 'import {readWorkflow} from "./runtime/workflow.mjs"; import {executeOperation} from "./runtime/jobs/engine.mjs"; if (!readWorkflow(process.cwd(),process.cwd()).sha256 || typeof executeOperation !== "function") process.exit(1)'
            subprocess.run(["node", "--input-type=module", "-e", smoke], cwd=package, check=True)
    subprocess.run([*cli, "release", "check", "--plugin", product["product_id"], "--mode", "draft"], check=True)


if __name__ == "__main__":
    main()
