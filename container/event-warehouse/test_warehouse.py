"""Needs Java 17, pyspark and EVENT_WAREHOUSE_JARS (the Iceberg runtime jar).

    python -m unittest test_warehouse
"""

import datetime as dt
import hashlib
import json
import os
import signal
import subprocess
import sys
import tempfile
import time
import unittest
import urllib.error
import urllib.request
import uuid
from pathlib import Path

from warehouse import TABLE, TaskError, Warehouse, create_session

UTC = dt.timezone.utc
JARS = os.environ["EVENT_WAREHOUSE_JARS"]
DAY = "2026-01-10"
DAY_MS = 86_400_000
START = int(dt.datetime(2026, 1, 10, tzinfo=UTC).timestamp() * 1000)
NOW = dt.datetime.now(UTC)


def local_catalog(path: str) -> dict[str, str]:
    return {"type": "hadoop", "warehouse": path}


def event(name: str, at: int = START, project: str = "p1", actor: str | None = None) -> dict:
    return {
        "seq": 1, "id": name, "type": "asset.deleted", "schema_version": 1, "project_id": project, "asset_id": None, "timestamp": at,
        "actor_type": "user" if actor else "system", "actor_id": actor, "data": json.dumps({"assetId": "a'1"}),
    }


def ndjson(rows: list[dict]) -> bytes:
    return "".join(json.dumps(row) + "\n" for row in rows).encode()


class WarehouseTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.root = tempfile.TemporaryDirectory()
        cls.spark = create_session(local_catalog(f"{cls.root.name}/warehouse"), driver_memory="1g", jars=JARS)

    @classmethod
    def tearDownClass(cls):
        cls.spark.stop()
        cls.root.cleanup()

    def setUp(self):
        self.spark.sql(f"DROP TABLE IF EXISTS {TABLE}")
        self.warehouse = Warehouse(self.spark)
        self.warehouse.ensure_table()

    def staged(self, rows: list[dict]) -> list[str]:
        path = Path(self.root.name) / f"{uuid.uuid4()}.ndjson"
        path.write_bytes(ndjson(rows))
        return [str(path)]

    def export(self, rows: list[dict], day: str = DAY) -> int:
        return self.warehouse.export_day(day, self.staged(rows), len(rows))

    def append(self, rows: list[dict]) -> None:
        self.warehouse._staged(self.staged(rows), len(rows), {"start": dt.datetime(2000, 1, 1, tzinfo=UTC), "end": dt.datetime(2100, 1, 1, tzinfo=UTC)}) \
            .writeTo(TABLE).append()

    def ids(self) -> list[str]:
        return sorted(row.id for row in self.spark.table(TABLE).select("id").collect())

    def snapshots(self) -> list:
        return self.spark.sql(f"SELECT snapshot_id, operation, summary FROM {TABLE}.snapshots ORDER BY committed_at").collect()

    def data_files(self) -> set[str]:
        return {str(path) for path in Path(self.root.name, "warehouse/serve/events/data").rglob("*.parquet")}

    def test_a_day_merged_twice_adds_nothing_and_late_rows_are_added(self):
        rows = [event("e1"), event("e2", START + DAY_MS - 1, actor="act_1")]
        self.assertEqual(self.export(rows), 2)
        self.assertEqual(self.export(rows), 2)
        self.assertEqual(self.ids(), ["e1", "e2"])
        self.assertEqual(self.export([event("late", START + 5)]), 1)
        self.assertEqual(self.export([*rows, event("late", START + 5), event("later", START + 6)]), 4)
        self.assertEqual(self.ids(), ["e1", "e2", "late", "later"])

    def test_a_row_keeps_every_value(self):
        self.export([event("e1", START + 123, actor="act_1")])
        [row] = self.spark.sql(f"SELECT *, unix_millis(timestamp) AS ms FROM {TABLE}").collect()
        self.assertEqual({**row.asDict(), "timestamp": row.ms}, {**event("e1", START + 123, actor="act_1"), "ms": START + 123})

    def test_the_table_is_partitioned_by_month_and_rewrites_on_delete(self):
        self.export([event("e1")])
        [partition] = self.spark.sql(f"SELECT partition FROM {TABLE}.partitions").collect()
        self.assertEqual(list(partition.partition.asDict()), ["timestamp_month"])
        properties = {row.key: row.value for row in self.spark.sql(f"SHOW TBLPROPERTIES {TABLE}").collect()}
        self.assertEqual({properties[f"write.{kind}.mode"] for kind in ("delete", "update", "merge")}, {"copy-on-write"})

    def test_duplicates_are_repaired(self):
        self.append([event("e1"), event("e2")])
        self.append([event("e1")])
        self.assertEqual(self.ids(), ["e1", "e1", "e2"])
        self.assertEqual(self.export([event("e1"), event("e2"), event("e3")]), 3)
        self.assertEqual(self.ids(), ["e1", "e2", "e3"])

    def test_a_stored_row_that_differs_from_the_live_one_is_not_confirmed(self):
        self.append([event("e1", project="other")])
        self.assertEqual(self.export([event("e1"), event("e2")]), 1)

    def test_staging_that_is_not_what_the_manifest_says_is_refused(self):
        for rows, count, why in [
            ([event("e1")], 2, "a row is missing"),
            ([event("e1"), event("e1")], 2, "an ID is there twice"),
            ([event("e1", START - 1)], 1, "a row of the day before"),
            ([event("e1", START + DAY_MS)], 1, "a row of the day after"),
            ([{**event("e1"), "project_id": None}], 1, "a value is missing"),
        ]:
            with self.subTest(why), self.assertRaises(TaskError) as raised:
                self.warehouse.export_day(DAY, self.staged(rows), count)
            self.assertEqual(raised.exception.code, "staging_invalid")
        self.assertEqual(self.ids(), [])

    def test_erasing_a_project_or_an_actor_rewrites_the_files_that_held_it(self):
        self.export([event("mine"), event("other", project="p2"), event("after", START + 10), event("actor", project="p2", actor="act_1")])
        before = self.data_files()
        injection = "p1' OR '1'='1"
        targets = [
            {"id": "t1", "projectId": "p1", "until": START + 9}, {"id": "t2", "actorId": "act_1", "until": START + 9},
            {"id": "t3", "projectId": injection, "until": START + 9},
        ]
        self.assertEqual(self.warehouse.erase(targets), {"t1": 1, "t2": 1, "t3": 0})
        self.assertEqual(self.ids(), ["after", "other"])
        self.assertTrue(self.data_files() - before)
        self.assertEqual(self.spark.sql(f"SELECT * FROM {TABLE}.delete_files").count(), 0)
        commits = len(self.snapshots())
        self.assertEqual(self.warehouse.erase(targets), {"t1": 0, "t2": 0, "t3": 0})
        self.assertEqual(len(self.snapshots()), commits)

    def test_expiry_drops_whole_months_and_rewrites_nothing(self):
        for name, day in [("old", "2020-11-30"), ("edge", "2020-12-01"), ("new", DAY)]:
            self.export([event(name, int(dt.datetime.fromisoformat(f"{day}T00:00:00+00:00").timestamp() * 1000))], day)
        files = self.data_files()
        self.warehouse.expire("2020-12-01", NOW)
        self.assertEqual(self.ids(), ["edge", "new"])
        self.assertEqual(self.data_files(), files)
        self.assertEqual(self.snapshots()[-1].operation, "delete")
        for before in ["2020-12-02", f"{NOW:%Y-%m}-01", "2999-01-01", "2020-13-01", "2020-12-01' OR 1=1", None]:
            with self.subTest(before), self.assertRaises(TaskError):
                self.warehouse.expire(before, NOW)
        self.assertEqual(self.ids(), ["edge", "new"])

    def test_cleanup_removes_the_files_of_deleted_rows_and_of_killed_runs(self):
        self.export([event("mine"), event("other", project="p2")])
        held = self.data_files()
        self.warehouse.erase([{"id": "t1", "projectId": "p1", "until": START}])
        self.warehouse.expire_snapshots(NOW)
        self.assertTrue(held <= self.data_files())
        self.warehouse.expire_snapshots(NOW + dt.timedelta(days=8))
        self.assertEqual(len(self.snapshots()), 1)
        self.assertFalse(held & self.data_files())

        folder = Path(next(iter(self.data_files()))).parent
        fresh, old = folder / "fresh.parquet", folder / "old.parquet"
        for path in (fresh, old):
            path.write_bytes(b"left behind")
        a_week_ago = time.time() - 7 * 86_400
        os.utime(old, (a_week_ago, a_week_ago))
        self.warehouse.remove_orphan_files(NOW)
        self.assertTrue(fresh.exists())
        self.assertFalse(old.exists())
        self.assertEqual(self.ids(), ["other"])


CHILD = """
import sys
from server import serve
from test_warehouse import JARS, local_catalog
from warehouse import Warehouse, create_session
serve(lambda: Warehouse(create_session(local_catalog(sys.argv[1]), driver_memory="1g", jars=JARS)), "127.0.0.1", int(sys.argv[2]))
"""


class ServerTest(unittest.TestCase):
    """The service in a process of its own, over a catalog in a temporary directory."""

    port = 18431

    def setUp(self):
        self.root = tempfile.TemporaryDirectory()
        self.addCleanup(self.root.cleanup)
        self.launch()

    def launch(self):
        # A file, since a pipe that nobody reads fills up and stops Spark in the middle of a log line.
        self.log = Path(self.root.name, "service.log")
        with self.log.open("ab") as log:
            self.process = subprocess.Popen(
                [sys.executable, "-c", CHILD, f"{self.root.name}/warehouse", str(self.port)],
                cwd=Path(__file__).parent, start_new_session=True, stderr=log,
            )
        self.addCleanup(self.kill)
        for _ in range(200):
            try:
                return self.request("GET", "/health")
            except urllib.error.URLError:
                time.sleep(0.05)
        self.fail("the service did not start")

    def kill(self):
        try:
            os.killpg(self.process.pid, signal.SIGKILL)
        except (ProcessLookupError, PermissionError):
            pass
        self.process.wait()

    def request(self, method: str, path: str, body: bytes | None = None) -> tuple[int, dict]:
        request = urllib.request.Request(f"http://127.0.0.1:{self.port}{path}", data=body, method=method)
        try:
            with urllib.request.urlopen(request, timeout=10) as response:
                return response.status, json.load(response)
        except urllib.error.HTTPError as error:
            with error:
                return error.code, json.load(error)

    def start(self, task: dict, task_id: str | None = None, seconds: int = 300) -> tuple[str, int]:
        task_id = task_id or str(uuid.uuid4())
        body = json.dumps({"deadline": int((time.time() + seconds) * 1000), "task": task}).encode()
        return task_id, self.request("POST", f"/tasks/{task_id}", body)[0]

    def export(self, rows: list[dict], **options) -> tuple[str, int]:
        task_id, body = str(uuid.uuid4()), ndjson(rows)
        self.assertEqual(self.request("PUT", f"/tasks/{task_id}/parts/part-0000.ndjson", body)[0], 200)
        part = {"name": "part-0000.ndjson", "rows": len(rows), "sha256": hashlib.sha256(body).hexdigest()}
        manifest = {"day": DAY, "token": task_id, "rows": len(rows), "parts": [part]}
        return self.start({"kind": "export", "manifest": manifest}, task_id, **options)

    def wait(self, task_id: str) -> dict:
        until = time.monotonic() + 240
        while time.monotonic() < until:
            _, status = self.request("GET", f"/tasks/{task_id}")
            if status["state"] != "running":
                return status
            time.sleep(0.1)
        self.fail("the task did not end:\n" + self.log.read_text(errors="replace")[-3000:])

    def table_versions(self) -> int:
        return len(list(Path(self.root.name, "warehouse/serve/events/metadata").glob("v*.metadata.json")))

    def test_tasks_one_at_a_time(self):
        task_id, status = self.export([event("e1"), event("e2")])
        self.assertEqual(status, 202)
        self.assertEqual(self.start({"kind": "cleanup"})[1], 409)
        self.assertEqual(self.request("PUT", f"/tasks/{uuid.uuid4()}/parts/part-0000.ndjson", b"x")[0], 409)
        self.assertEqual(self.wait(task_id), {"state": "succeeded", "result": {"kind": "export", "rows": 2}})

        missing, _ = self.start({"kind": "export", "manifest": {
            "day": DAY, "token": "t", "rows": 1, "parts": [{"name": "part-0000.ndjson", "rows": 1, "sha256": "0" * 64}]}})
        self.assertEqual(self.wait(missing), {"state": "failed", "error": "staging_incomplete"})
        self.assertEqual(self.request("GET", f"/tasks/{task_id}")[1], {"state": "unknown"})

        for task, result in [
            ({"kind": "erase", "targets": [{"id": "t1", "projectId": "p1", "until": START}]}, {"kind": "erase", "deleted": {"t1": 2}}),
            ({"kind": "expire", "before": "2020-01-01"}, {"kind": "expire"}), ({"kind": "cleanup"}, {"kind": "cleanup"}),
        ]:
            self.assertEqual(self.wait(self.start(task)[0]), {"state": "succeeded", "result": result})

        for bad in [
            None, {}, {"kind": "drop"}, {"kind": "expire", "before": "x"}, {"kind": "erase", "targets": [{"id": "t", "until": 1}]},
            {"kind": "erase", "targets": [{"id": "t", "until": 1, "projectId": "p' OR 1=1"}]},
            {"kind": "erase", "targets": [{"id": "t", "until": True, "projectId": "p"}]},
            {"kind": "export", "manifest": {"day": DAY, "rows": 1, "parts": [{"name": "../../x", "sha256": "0" * 64}]}},
        ]:
            with self.subTest(bad):
                self.assertEqual(self.start(bad)[1], 400)
        self.assertEqual(self.request("PUT", f"/tasks/{uuid.uuid4()}/parts/..%2Fx", b"x")[0], 400)
        self.assertEqual(self.start({"kind": "cleanup"}, seconds=-1)[1], 400)

    def test_a_killed_run_leaves_the_table_unchanged_and_the_next_one_completes_it(self):
        self.assertEqual(self.wait(self.export([event("e0")])[0])["state"], "succeeded")
        versions = self.table_versions()
        data = Path(self.root.name, "warehouse/serve/events/data")
        files = len(list(data.rglob("*.parquet")))
        rows = [event(f"e{i}", START + i) for i in range(200_000)]
        self.export(rows)
        while len(list(data.rglob("*.parquet"))) == files:
            time.sleep(0.002)
        self.kill()
        self.assertEqual(self.table_versions(), versions, "killed too late: the merge had committed")

        self.launch()
        self.assertEqual(self.wait(self.export(rows)[0]), {"state": "succeeded", "result": {"kind": "export", "rows": 200_000}})

    def test_it_stops_itself_at_the_deadline(self):
        self.export([event(f"e{i}", START + i) for i in range(50_000)], seconds=2)
        self.assertNotEqual(self.process.wait(timeout=20), 0)


if __name__ == "__main__":
    unittest.main()
