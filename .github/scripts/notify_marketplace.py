"""Register a verified stable plugin Release with the shared ai-code marketplace."""
import argparse
import json
import os
from pathlib import Path
import re
import sys
import time
from urllib.error import HTTPError, URLError
from urllib.request import HTTPRedirectHandler, Request, build_opener

MARKET = "Zack-Zz/ai-code"
PRODUCT = "codex-plugin-any"
API = f"https://api.github.com/repos/{MARKET}/actions"
WORKFLOW = "register-external-release.yml"


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def registration(receipt, *, runner_mode="hosted"):
    if runner_mode not in ("hosted", "local"):
        raise ValueError("Unknown marketplace runner mode")
    if (receipt.get("ok") is not True or receipt.get("publication_verified") is not True
            or receipt.get("published") is not True or receipt.get("draft") is not False
            or receipt.get("prerelease") is not False or receipt.get("kind") != "stable"):
        raise ValueError("Registration requires a fully verified, public, stable Release")
    tag = receipt.get("tag", "")
    part = r"(?:0|[1-9][0-9]*)"
    match = re.fullmatch(rf"{PRODUCT}/v({part}\.{part}\.{part})", tag)
    release_id = receipt.get("release_id")
    revision = receipt.get("revision", "")
    if (not match or type(release_id) is not int or release_id < 1
            or not re.fullmatch(r"[0-9a-f]{40}", revision)):
        raise ValueError("Invalid Release identity or source commit")
    version = match[1]
    digest = receipt["assets_sha256"].get(f"{PRODUCT}-{version}-release-bundle.zip", "")
    if not re.fullmatch(r"[0-9a-f]{64}", digest):
        raise ValueError("Missing verified release bundle digest")
    inputs = {"plugin": PRODUCT, "version": version, "release_id": str(release_id),
              "source_sha": revision, "bundle_sha256": digest}
    if runner_mode == "local":
        inputs["runner_mode"] = "local"
    return {"ref": "main", "inputs": inputs}


def api(method, suffix, token, body=None):
    data = json.dumps(body).encode() if body is not None else None
    req = Request(API + suffix, data=data, method=method, headers={
        "Accept": "application/vnd.github+json", "X-GitHub-Api-Version": "2026-03-10",
        "Authorization": "Bearer " + token, "Content-Type": "application/json",
        "User-Agent": PRODUCT + "-publisher"})
    with build_opener(NoRedirect).open(req, timeout=20) as response:
        return json.load(response)


def summary(message):
    print(message)
    if path := os.environ.get("GITHUB_STEP_SUMMARY"):
        with open(path, "a", encoding="utf-8") as f:
            f.write(message + "\n\n")


def dispatch(payload, token):
    for attempt in range(3):
        try:
            run = api("POST", f"/workflows/{WORKFLOW}/dispatches", token, payload)
            run_id = run.get("workflow_run_id")
            if type(run_id) is not int or run_id <= 0:
                raise ValueError("Dispatch outcome unknown. Inspect the marketplace runs before retrying.")
            return run_id
        except HTTPError as exc:
            if attempt == 2 or exc.code not in (429, 502, 503, 504):
                raise
            delay = exc.headers.get("Retry-After", str(2 ** attempt))
            # If the API requests a long delay, leave the job eligible for manual retry.
            if not delay.isdigit() or int(delay) > 60:
                raise
            time.sleep(int(delay))
        except (URLError, TimeoutError):
            # A timed-out POST may have created a run. The stable registration key
            # makes an explicit retry safe after inspecting the linked workflow.
            raise ValueError("Dispatch outcome unknown. Inspect central runs; retry with the same Release.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("receipt", type=Path)
    parser.add_argument("--preview", action="store_true")
    parser.add_argument("--observe-seconds", type=int, default=0)
    args = parser.parse_args()
    payload = registration(json.loads(args.receipt.read_text(encoding="utf-8")),
                           runner_mode=os.environ.get("MARKETPLACE_RUNNER_MODE") or "hosted")
    if args.preview:
        print(json.dumps(payload))
        return
    token = os.environ.get("MARKETPLACE_DISPATCH_TOKEN")
    if not token:
        raise ValueError("Missing short-lived marketplace dispatch token")
    summary("Published Release. Central registration inputs: `" + json.dumps(payload["inputs"]) + "`")
    run_id = dispatch(payload, token)
    url = f"https://github.com/{MARKET}/actions/runs/{run_id}"
    summary(f"Registration submitted. [Central workflow]({url})")
    deadline = time.monotonic() + max(0, min(args.observe_seconds, 600))
    while time.monotonic() < deadline:
        result = api("GET", f"/runs/{run_id}", token)
        if result["status"] == "completed":
            if result["conclusion"] != "success":
                raise ValueError(f"Central registration {result['conclusion']}. Inspect {url}; the Release is published.")
            summary(f"Central workflow completed. [See marketplace readback]({url})")
            return
        time.sleep(min(10, max(0, deadline - time.monotonic())))
    summary(f"Release published. Market registration still pending. [Follow the central run]({url})")


if __name__ == "__main__":
    try:
        main()
    except (ValueError, OSError, KeyError, TypeError) as error:
        sys.exit(str(error))
