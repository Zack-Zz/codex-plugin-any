"""Exercise retry decisions without an account or an external request."""
import importlib.util
import io
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from contextlib import redirect_stdout
from unittest.mock import patch
from urllib.error import HTTPError, URLError

file = Path(__file__).resolve().parents[1] / ".github/scripts/notify_marketplace.py"
spec = importlib.util.spec_from_file_location("notification", file)
notify = importlib.util.module_from_spec(spec)
spec.loader.exec_module(notify)


class DispatchRetries(unittest.TestCase):
    def test_local_runner_route_keeps_the_original_five_release_bindings(self):
        tag = "codex-plugin-any/v1.0.0"
        receipt = dict(ok=True, publication_verified=True, published=True, draft=False, prerelease=False,
                       kind="stable", tag=tag, release_id=8, revision="a" * 40,
                       assets_sha256={"codex-plugin-any-1.0.0-release-bundle.zip": "b" * 64})
        hosted = notify.registration(receipt)["inputs"]
        self.assertEqual(len(hosted), 5)
        self.assertEqual(notify.registration(receipt, runner_mode="local")["inputs"],
                         {**hosted, "runner_mode": "local"})
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "publish-result.json"
            path.write_text(json.dumps(receipt), encoding="utf-8")
            with patch.dict(os.environ, {"MARKETPLACE_RUNNER_MODE": "local"}), \
                    patch.object(sys, "argv", ["notify_marketplace.py", str(path), "--preview"]), \
                    redirect_stdout(io.StringIO()) as output:
                notify.main()
            self.assertEqual(json.loads(output.getvalue()), {"ref": "main", "inputs": {**hosted, "runner_mode": "local"}})
        with self.assertRaises(ValueError):
            notify.registration(receipt, runner_mode="other")

    def test_transient_status_reuses_the_identical_release_inputs(self):
        backoff = HTTPError("https://api.github.com", 503, "temporary", {"Retry-After": "1"}, None)
        with patch.object(notify, "api", side_effect=[backoff, {"workflow_run_id": 42}]) as api, patch.object(notify.time, "sleep") as sleep:
            self.assertEqual(notify.dispatch({"inputs": {"release_id": "12"}}, "test-only"), 42)
            self.assertEqual(api.call_args_list[0], api.call_args_list[1])
            sleep.assert_called_once_with(1)

    def test_ambiguous_delivery_is_not_silently_replayed(self):
        with patch.object(notify, "api", side_effect=URLError("connection closed")) as api:
            with self.assertRaisesRegex(ValueError, "outcome unknown"):
                notify.dispatch({"inputs": {}}, "test-only")
            self.assertEqual(api.call_count, 1)

    def test_failed_permissions_and_missing_receipt_remain_visible(self):
        with patch.object(notify, "api", side_effect=HTTPError("", 403, "forbidden", {}, None)) as api:
            with self.assertRaises(HTTPError):
                notify.dispatch({"inputs": {}}, "test-only")
            self.assertEqual(api.call_count, 1)
        with patch.object(notify, "api", return_value={"workflow_run_id": 0}):
            with self.assertRaisesRegex(ValueError, "outcome unknown"):
                notify.dispatch({"inputs": {}}, "test-only")


if __name__ == "__main__":
    unittest.main()
