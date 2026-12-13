import io
import os
import sys
import unittest
import urllib.error
from pathlib import Path
from unittest.mock import patch

import aggregate
from scripts import distributed_control as control
from test_reports import summary


def entry(index, local, start=1000, end=2000):
    data = summary()
    data["site_test"].update({"planned_vus": local, "planned_total_vus": 5, "shard_index": index, "shard_count": 2})
    data["metrics"].update({"sampled_vus": {"values": {"max": local}}, "peak_started_at": {"values": {"value": start}}, "peak_ended_at": {"values": {"value": end}}})
    return data, {"resource_valid": True, "exit_code": 0}


class DistributedTests(unittest.TestCase):
    def test_allocation_is_exact_and_safe_to_parse(self):
        plan = control.make_plan("100000", "19", "3m")
        allocations = [row["vus"] for row in plan["matrix"]["include"]]
        self.assertEqual(sum(allocations), 100000)
        self.assertEqual(allocations[:4], [5264, 5264, 5264, 5263])
        for value in ["100001", "0", "-1", "5abc", "1.1", "$(id)"]:
            with self.assertRaises(ValueError):
                control.make_plan(value, "19", "3m")
        with self.assertRaises(ValueError):
            control.make_plan("100000", "1", "3m")

    def test_auto_shard_count_picks_minimum_needed(self):
        # auto_shard_count מעגל כלפי מעלה ל-MAX_VUS_PER_SHARD, ונחסם ב-MAX_SHARDS.
        self.assertEqual(control.auto_shard_count(1), 1)
        self.assertEqual(control.auto_shard_count(9999), 1)
        self.assertEqual(control.auto_shard_count(10000), 1)
        self.assertEqual(control.auto_shard_count(10001), 2)
        self.assertEqual(control.auto_shard_count(50000), 5)
        self.assertEqual(control.auto_shard_count(100000), 10)
        # מספר המשתמשים גבוה מהקיבולת של 19 מחשבים — לא מוסיפים מעבר ל-MAX_SHARDS.
        self.assertEqual(control.auto_shard_count(10**9), 19)

    def test_shard_count_hard_cap_blocks_values_above_19(self):
        # ב-GitHub Free יש רק 20 ג'ובים במקביל, אז 20+ מחשבים לא יעלו מסונכרנים.
        for too_many in ["20", "30", "100"]:
            with self.assertRaises(ValueError):
                control.make_plan("100000", too_many, "3m")

    def test_auto_shard_count_through_make_plan(self):
        # הערך "auto" (וריאציות שונות) בוחר מספר מחשבים לבד.
        for aliases in ["auto", "AUTO", " auto ", "automatic", "אוטומטי", ""]:
            plan = control.make_plan("30000", aliases, "1m")
            self.assertEqual(plan["shard_count"], 3, msg=f"failed on {aliases!r}")
            self.assertEqual(sum(row["vus"] for row in plan["matrix"]["include"]), 30000)
        # 100,000 משתמשים → 10 מחשבים (10,000 כל אחד).
        plan = control.make_plan("100000", "auto", "3m")
        self.assertEqual(plan["shard_count"], 10)

    def test_plan_writes_resolved_shard_count_to_github_output(self):
        # הבאג: המחשבים ראו "auto" מהסביבה של ה-workflow וניסו לפענח כמספר.
        # התיקון: שלב התכנון כותב את הערך המחושב ל-GITHUB_OUTPUT, וה-workflow
        # דוחף אותו ל-SHARD_COUNT של המחשבים.
        import subprocess
        import tempfile
        with tempfile.TemporaryDirectory() as workdir:
            output_path = Path(workdir) / "output.txt"
            env = {**os.environ, "TOTAL_VUS": "50000", "SHARD_COUNT": "auto",
                   "TEST_DURATION": "1m", "GITHUB_OUTPUT": str(output_path),
                   "GITHUB_RUN_ID": "1", "GITHUB_RUN_ATTEMPT": "1",
                   "PYTHONIOENCODING": "utf-8"}
            script = str(Path(control.__file__).resolve())
            result = subprocess.run([sys.executable, script, "plan", "--plan", str(Path(workdir) / "plan.json")],
                                    env=env, capture_output=True, text=True, encoding="utf-8")
            self.assertEqual(result.returncode, 0, msg=result.stderr)
            contents = output_path.read_text(encoding="utf-8")
            self.assertIn("shard_count=5", contents)
            self.assertIn("matrix=", contents)

    def test_env_int_strips_separators(self):
        # launch()/monitor() קוראים את הערכים ישירות מהסביבה; פסיק לא יפיל את הכנת המשתמשים.
        for raw, expected in [("100,000", 100000), ("100 000", 100000), ("100 000", 100000), (" 19 ", 19), ("5", 5)]:
            with patch.dict(os.environ, {"TOTAL_VUS": raw}):
                self.assertEqual(control.env_int("TOTAL_VUS"), expected, msg=f"failed on {raw!r}")
        with patch.dict(os.environ, {}, clear=False):
            os.environ.pop("SHARD_INDEX", None)
            self.assertEqual(control.env_int("SHARD_INDEX", "1"), 1)

    def test_thousand_separators_are_accepted(self):
        # המשתמש עשוי להעתיק "100,000" מה-README; הטופס לא יכול להיכשל בשל פסיק.
        for value in ["100,000", "100 000", "100 000", " 100000 ", "1,234"]:
            expected = 100000 if "100" in value and "000" in value else 1234
            plan = control.make_plan(value, "19", "3m")
            self.assertEqual(plan["total_vus"], expected, msg=f"failed on {value!r}")

    def test_shared_peak_and_weighted_average(self):
        plan = control.make_plan("5", "2", "1m")
        first, second = entry(1, 3), entry(2, 2, 1500, 2500)
        report = aggregate.aggregate(plan, [first, second])
        self.assertTrue(report["passed"])
        self.assertIn("5", dict(report["rows"])["👥 שיא מתוכנן שנצפה בכל המחשבים בחלונות חופפים"])
        self.assertIn("p95 הגבוה", " ".join(label for label, _ in report["rows"]))
        self.assertEqual(len(report["workers"]), 2)

    def test_report_shows_the_tested_site_and_its_settings(self):
        plan = control.make_plan("5", "2", "1m")
        entries = [entry(1, 3), entry(2, 2)]
        for data, _ in entries:
            data["site_test"].update({"target_url": "https://example.com/", "min_wait_seconds": 10, "max_wait_seconds": 20, "run_full_duration": True})
        report = aggregate.aggregate(plan, entries)
        self.assertEqual(report["target"], "https://example.com/")
        notes = " ".join(report["notes"])
        self.assertIn("10–20", notes)
        self.assertIn("מצב רצוף", notes)
        entries[1][0]["site_test"]["target_url"] = "https://other.example/"
        self.assertFalse(aggregate.aggregate(plan, entries)["passed"])

    def test_p95s_are_never_averaged(self):
        first, second = entry(1, 3), entry(2, 2)
        second[0]["metrics"]["visit_duration"]["values"]["p(95)"] = 4000
        report = aggregate.aggregate(control.make_plan("5", "2", "1m"), [first, second])
        self.assertFalse(report["passed"])
        self.assertIn("4,000", dict(report["rows"])["🐢 p95 הגבוה ביותר במחשב בדיקה אחד"])

    def test_full_duration_site_failure_is_valid_but_not_passed(self):
        # במצב רצוף: השיא אומת, אבל האתר חרג מהיעדים (p95 גבוה). זו תוצאת מדידה,
        # לא תקלת כלי — valid=True, passed=False, run_full_duration=True. בזכות זה
        # main() מחזיר יציאה 0 ולא מסמן את ה-workflow כאדום.
        first, second = entry(1, 3), entry(2, 2)
        for data, _ in (first, second):
            data["site_test"]["run_full_duration"] = True
            data["metrics"]["visit_duration"]["values"]["p(95)"] = 10001
        report = aggregate.aggregate(control.make_plan("5", "2", "1m"), [first, second])
        self.assertFalse(report["passed"])
        self.assertTrue(report["valid"])
        self.assertTrue(report["run_full_duration"])

    def test_full_duration_does_not_rescue_a_broken_run(self):
        # מצב רצוף לא מכסה על ריצה לא תקינה: מחשב חסר → valid=False, גם אם רצוף.
        first = entry(1, 3)
        first[0]["site_test"]["run_full_duration"] = True
        report = aggregate.aggregate(control.make_plan("5", "2", "1m"), [first])
        self.assertFalse(report["valid"])

    def test_missing_duplicate_unmatched_and_nonoverlapping_workers_fail(self):
        plan = control.make_plan("5", "2", "1m")
        for entries in [[entry(1, 3)], [entry(1, 3), entry(1, 3)], [entry(1, 3), entry(2, 2, 3000, 4000)], [entry(1, 2), entry(2, 2)]]:
            self.assertFalse(aggregate.aggregate(plan, entries)["passed"])

    def test_generator_failure_does_not_blame_the_forum(self):
        first, second = entry(1, 3), entry(2, 2)
        second[1].update({"resource_valid": False, "resource_error": "CPU", "exit_code": 86})
        report = aggregate.aggregate(control.make_plan("5", "2", "1m"), [first, second])
        self.assertFalse(report["passed"])
        self.assertIn("CPU", " ".join(report["notes"]))

    def test_missing_worker_resource_metrics_is_incomplete(self):
        report = aggregate.aggregate(control.make_plan("5", "2", "1m"), [entry(1, 3), (entry(2, 2)[0], {})])
        self.assertFalse(report["passed"])

    def test_stale_start_and_aborted_coordination_cannot_release_load(self):
        with patch.dict(os.environ, {"TOTAL_VUS": "5", "SHARD_COUNT": "2", "TEST_DURATION": "1m", "GITHUB_RUN_ID": "10", "GITHUB_RUN_ATTEMPT": "1"}):
            with self.assertRaisesRegex(ValueError, "אחרת"):
                control.resume({"run_id": "9", "attempt": "1"})
            with self.assertRaisesRegex(ValueError, "הכנה"):
                control.resume({"aborted": True})
            plan = control.make_plan("5", "2", "1m")
            with self.assertRaisesRegex(ValueError, "חלף"):
                control.resume({**plan, "start_at": 1})

    def test_transient_github_errors_are_retried(self):
        response = io.BytesIO(b'{"ok": true}')
        busy = urllib.error.HTTPError("u", 503, "busy", {}, None)
        with patch.dict(os.environ, {"GITHUB_TOKEN": "test"}), patch.object(control.time, "sleep"), patch.object(control.urllib.request, "build_opener") as build:
            build.return_value.open.side_effect = [busy, response]
            self.assertEqual(control.github("/x"), {"ok": True})
            build.return_value.open.side_effect = [urllib.error.HTTPError("u", 404, "missing", {}, None)]
            with self.assertRaises(OSError):
                control.github("/x")

    def test_coordinator_requires_every_prepared_worker(self):
        env = {"GITHUB_RUN_ID": "10", "GITHUB_RUN_ATTEMPT": "1"}
        with patch.dict(os.environ, env):
            plan = control.make_plan("5", "2", "1m")
            names = [{"id": 1, "name": "ogenplay-ready-10-1-1"}, {"id": 2, "name": "ogenplay-ready-10-1-2"}]
            ready = {1: {"index": 1, "vus": 3, "initialized": 3, "run_id": "10", "attempt": "1"},
                     2: {"index": 2, "vus": 2, "initialized": 2, "run_id": "10", "attempt": "1"}}
            with patch.object(control, "artifacts", return_value=names), patch.object(control, "artifact_json", side_effect=lambda artifact, name: ready[artifact["id"]]), patch.object(control, "write_json") as write:
                result = control.coordinate(plan)
                self.assertEqual(result["total_vus"], 5)
                write.assert_called_once()
            with patch.object(control, "artifacts", return_value=names[:1]), patch.object(control.time, "monotonic", side_effect=[0, 0, 601]), patch.object(control.time, "sleep"), patch.object(control, "write_json") as write:
                with self.assertRaisesRegex(ValueError, "לא כל"):
                    control.coordinate(plan)
                write.assert_not_called()


if __name__ == "__main__":
    unittest.main()
