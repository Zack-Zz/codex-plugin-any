"""Exercise retry decisions without an account or an external request."""
import importlib.util
from pathlib import Path
import unittest
from unittest.mock import patch
from urllib.error import HTTPError, URLError

file = Path(__file__).resolve().parents[1] / ".github/scripts/notify_marketplace.py"
spec = importlib.util.spec_from_file_location("notification", file)
notify = importlib.util.module_from_spec(spec)
spec.loader.exec_module(notify)


class DispatchRetries(unittest.TestCase):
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
