"""Runs one warehouse task at a time for the event exporter.

Only the exporter's Durable Object can reach this port. The process forgets
everything when it ends: a task it does not know has to be started again.
"""

import datetime as dt
import hashlib
import json
import os
import re
import shutil
import signal
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Callable

from py4j.protocol import Py4JJavaError

from warehouse import ERASE_COLUMNS, TaskError, Warehouse, create_session, java_causes, parse_day

TASK_ID = r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}"
PART_NAME = r"part-[0-9]{4}\.ndjson"
SUBJECT_ID = re.compile(r"[A-Za-z0-9_-]{1,200}")
SHA256 = re.compile(r"[0-9a-f]{64}")
MAX_PART_BYTES = 64 * 1024 * 1024
MAX_TASK_BYTES = 4 * 1024 * 1024
KINDS = ("export", "expire", "erase", "cleanup")


def basin_catalog(env: dict[str, str]) -> dict[str, str]:
    """https://developers.cloudflare.com/basin-catalog/config-examples/spark-python/"""
    missing = [name for name in ("CATALOG_URI", "CATALOG_WAREHOUSE", "CATALOG_TOKEN") if not env.get(name)]
    if missing:
        raise SystemExit(f"{', '.join(missing)} not set")
    return {
        "type": "rest",
        "uri": env["CATALOG_URI"],
        "warehouse": env["CATALOG_WAREHOUSE"],
        "token": env["CATALOG_TOKEN"],
        "header.X-Iceberg-Access-Delegation": "vended-credentials",
        "s3.remote-signing-enabled": "false",
    }


def log(**fields) -> None:
    print(json.dumps(fields), file=sys.stderr, flush=True)


def stop_process() -> None:
    """At once, Spark included. Every commit is atomic, so no moment is a bad one."""
    try:
        os.killpg(0, signal.SIGKILL)
    finally:
        # The first process of a container is not reached by its own signal.
        os._exit(70)


def require(condition: bool) -> None:
    if not condition:
        raise TaskError("bad_request")


def check_task(task: object) -> dict:
    require(isinstance(task, dict) and task.get("kind") in KINDS)
    if task["kind"] == "export":
        manifest = task.get("manifest")
        require(isinstance(manifest, dict) and is_count(manifest.get("rows")) and isinstance(manifest.get("parts"), list))
        parse_day(manifest.get("day"))
        for part in manifest["parts"]:
            require(isinstance(part, dict) and is_match(PART_NAME, part.get("name")) and is_match(SHA256, part.get("sha256")))
        require(len(manifest["parts"]) > 0)
    elif task["kind"] == "expire":
        parse_day(task.get("before"))
    elif task["kind"] == "erase":
        require(isinstance(task.get("targets"), list))
        for target in task["targets"]:
            require(isinstance(target, dict) and is_match(SUBJECT_ID, target.get("id")) and is_count(target.get("until")))
            keys = [key for key in ERASE_COLUMNS if key in target]
            require(len(keys) == 1 and is_match(SUBJECT_ID, target[keys[0]]))
    return task


def is_match(pattern: str | re.Pattern, value: object) -> bool:
    return isinstance(value, str) and re.fullmatch(pattern, value) is not None


def is_count(value: object) -> bool:
    return isinstance(value, int) and not isinstance(value, bool) and 0 <= value < 2**53


class Runner:
    def __init__(self, open_warehouse: Callable[[], Warehouse], directory: Path):
        self._open = open_warehouse
        self._warehouse: Warehouse | None = None
        self._directory = directory
        self._lock = threading.Lock()
        self._id: str | None = None
        self._status: dict = {}

    def busy(self) -> bool:
        return self._status.get("state") == "running"

    def status(self, task_id: str) -> dict:
        with self._lock:
            return self._status if self._id == task_id else {"state": "unknown"}

    def save_part(self, task_id: str, name: str, body: bytes) -> bool:
        with self._lock:
            if self.busy():
                return False
            folder = self._directory / task_id
            for other in self._directory.iterdir():
                if other != folder:
                    shutil.rmtree(other)
            folder.mkdir(exist_ok=True)
            (folder / name).write_bytes(body)
            return True

    def start(self, task_id: str, task: dict, deadline_ms: int) -> bool:
        """False while another task runs. Starting the same one again changes nothing."""
        with self._lock:
            if self.busy():
                return self._id == task_id
            seconds = deadline_ms / 1000 - time.time()
            require(seconds > 0)
            self._id, self._status = task_id, {"state": "running"}
        timer = threading.Timer(seconds, stop_process)
        timer.daemon = True
        timer.start()
        threading.Thread(target=self._run, args=(task_id, task, timer), daemon=True).start()
        return True

    def _run(self, task_id: str, task: dict, timer: threading.Timer) -> None:
        started = time.monotonic()
        try:
            status = {"state": "succeeded", "result": {"kind": task["kind"], **self._perform(task_id, task)}}
        except TaskError as error:
            status = {"state": "failed", "error": error.code}
        except Py4JJavaError as error:
            log(event="task_error", kind=task["kind"], causes=java_causes(error))
            status = {"state": "failed", "error": "spark_failed"}
        except Exception as error:
            log(event="task_error", kind=task["kind"], causes=[type(error).__name__])
            status = {"state": "failed", "error": "task_failed"}
        timer.cancel()
        shutil.rmtree(self._directory / task_id, ignore_errors=True)
        with self._lock:
            self._status = status
        log(event="task_ended", kind=task["kind"], state=status["state"], error=status.get("error"), seconds=round(time.monotonic() - started))

    def _perform(self, task_id: str, task: dict) -> dict:
        paths = self._check_parts(task_id, task["manifest"]) if task["kind"] == "export" else []
        if self._warehouse is None:
            self._warehouse = self._open()
        warehouse, now = self._warehouse, dt.datetime.now(dt.timezone.utc)
        warehouse.ensure_table()
        if task["kind"] == "export":
            return {"rows": warehouse.export_day(task["manifest"]["day"], paths, task["manifest"]["rows"])}
        if task["kind"] == "expire":
            warehouse.expire(task["before"], now)
            return {}
        if task["kind"] == "erase":
            return {"deleted": warehouse.erase(task["targets"])}
        warehouse.expire_snapshots(now)
        warehouse.remove_orphan_files(now)
        return {}

    def _check_parts(self, task_id: str, manifest: dict) -> list[str]:
        paths = []
        for part in manifest["parts"]:
            path = self._directory / task_id / part["name"]
            if not path.is_file() or hashlib.sha256(path.read_bytes()).hexdigest() != part["sha256"]:
                raise TaskError("staging_incomplete")
            paths.append(str(path))
        return paths


def handler(runner: Runner) -> type[BaseHTTPRequestHandler]:
    class Handler(BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            if self.path == "/health":
                return self._answer(200, {"busy": runner.busy()})
            match = re.fullmatch(f"/tasks/({TASK_ID})", self.path)
            return self._answer(200, runner.status(match[1])) if match else self._answer(404, {"error": "not_found"})

        def do_PUT(self) -> None:
            match = re.fullmatch(f"/tasks/({TASK_ID})/parts/({PART_NAME})", self.path)
            body = self._body(MAX_PART_BYTES)
            if not match or body is None:
                return self._answer(400, {"error": "bad_request"})
            saved = runner.save_part(match[1], match[2], body)
            return self._answer(200, {}) if saved else self._answer(409, {"error": "archive_busy"})

        def do_POST(self) -> None:
            match = re.fullmatch(f"/tasks/({TASK_ID})", self.path)
            body = self._body(MAX_TASK_BYTES)
            try:
                require(match is not None and body is not None)
                request = json.loads(body)
                require(isinstance(request, dict) and is_count(request.get("deadline")))
                started = runner.start(match[1], check_task(request.get("task")), request["deadline"])
            except (TaskError, ValueError):
                return self._answer(400, {"error": "bad_request"})
            return self._answer(202, {}) if started else self._answer(409, {"error": "archive_busy"})

        def _body(self, limit: int) -> bytes | None:
            length = self.headers.get("Content-Length", "")
            if not re.fullmatch(r"[0-9]{1,10}", length) or int(length) > limit:
                self.close_connection = True
                return None
            return self.rfile.read(int(length))

        def _answer(self, status: int, body: dict) -> None:
            payload = json.dumps(body).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

        def log_message(self, *_args) -> None:
            pass

    return Handler


def serve(open_warehouse: Callable[[], Warehouse], host: str, port: int) -> None:
    if os.getpgrp() != os.getpid():
        os.setpgid(0, 0)
    signal.signal(signal.SIGTERM, lambda *_: stop_process())
    with tempfile.TemporaryDirectory() as directory:
        ThreadingHTTPServer((host, port), handler(Runner(open_warehouse, Path(directory)))).serve_forever()


if __name__ == "__main__":
    catalog = basin_catalog(dict(os.environ))
    serve(lambda: Warehouse(create_session(catalog)), "0.0.0.0", 8080)
