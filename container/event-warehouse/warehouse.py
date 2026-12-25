"""The event history: one Iceberg table, changed by one Spark session at a time.

Every method can run again after it was killed at any point. A value from a
request reaches SQL as a parameter or as a row of a view, never as text.
"""

import datetime as dt
import re

from py4j.protocol import Py4JJavaError
from pyspark.sql import DataFrame, SparkSession
from pyspark.sql import functions as F
from pyspark.sql.types import IntegerType, LongType, StringType, StructField, StructType

CATALOG = "warehouse"
NAMESPACE = f"{CATALOG}.serve"
TABLE = f"{NAMESPACE}.events"

UTC = dt.timezone.utc
SNAPSHOT_AGE = dt.timedelta(days=7)
# Longer than any write takes, compaction by the catalog included.
ORPHAN_AGE = dt.timedelta(days=3)
# The shortest live window and archive period the settings allow.
YOUNGEST_EXPIRY = dt.timedelta(days=37)
CONFLICT_ATTEMPTS = 5
CONFLICTS = (
    "org.apache.iceberg.exceptions.CommitFailedException",
    "org.apache.iceberg.exceptions.ValidationException",
)

STAGED = StructType([
    StructField("seq", LongType(), False),
    StructField("id", StringType(), False),
    StructField("type", StringType(), False),
    StructField("schema_version", IntegerType(), False),
    StructField("project_id", StringType(), False),
    StructField("asset_id", StringType(), True),
    StructField("timestamp", LongType(), False),
    StructField("actor_type", StringType(), False),
    StructField("actor_id", StringType(), True),
    StructField("data", StringType(), False),
])
REQUIRED = [field.name for field in STAGED.fields if not field.nullable]
ERASE_COLUMNS = {"projectId": "project_id", "actorId": "actor_id"}


class TaskError(Exception):
    """`code` is a fixed word and safe to log and to answer."""

    def __init__(self, code: str):
        super().__init__(code)
        self.code = code


def create_session(catalog: dict[str, str], driver_memory: str = "4g", jars: str | None = None) -> SparkSession:
    builder = (
        SparkSession.builder.appName("event-warehouse")
        .master("local[*]")
        .config("spark.driver.memory", driver_memory)
        .config("spark.ui.enabled", "false")
        .config("spark.sql.shuffle.partitions", "4")
        .config("spark.sql.session.timeZone", "UTC")
        .config("spark.sql.extensions", "org.apache.iceberg.spark.extensions.IcebergSparkSessionExtensions")
    )
    if jars:
        builder = builder.config("spark.jars", jars)
    session = builder.getOrCreate()
    # Spark prints rows and settings in its own messages.
    session.sparkContext.setLogLevel("OFF")
    # Set here and not on the builder, which would put the token on a command line.
    session.conf.set(f"spark.sql.catalog.{CATALOG}", "org.apache.iceberg.spark.SparkCatalog")
    for key, value in catalog.items():
        session.conf.set(f"spark.sql.catalog.{CATALOG}.{key}", value)
    return session


class Warehouse:
    def __init__(self, spark: SparkSession):
        self.spark = spark

    def ensure_table(self) -> None:
        self.spark.sql(f"CREATE NAMESPACE IF NOT EXISTS {NAMESPACE}")
        self.spark.sql(f"""
            CREATE TABLE IF NOT EXISTS {TABLE} (
              seq BIGINT NOT NULL, id STRING NOT NULL, type STRING NOT NULL, schema_version INT NOT NULL,
              project_id STRING NOT NULL, asset_id STRING, timestamp TIMESTAMP NOT NULL,
              actor_type STRING NOT NULL, actor_id STRING, data STRING NOT NULL)
            USING iceberg PARTITIONED BY (months(timestamp))
            TBLPROPERTIES (
              'format-version' = '2',
              'write.delete.mode' = 'copy-on-write',
              'write.update.mode' = 'copy-on-write',
              'write.merge.mode' = 'copy-on-write',
              'write.metadata.delete-after-commit.enabled' = 'true')""")

    def export_day(self, day: str, paths: list[str], rows: int) -> int:
        """Adds the staged rows that are missing. Answers how many are then in the table exactly once, as staged."""
        start = parse_day(day)
        bounds = {"start": start, "end": start + dt.timedelta(days=1)}
        staged = self._staged(paths, rows, bounds)
        try:
            self._merge(staged, bounds)
            copies = self._in_day(bounds).join(staged.select("id"), "id", "left_semi").groupBy("id").count()
            repeated = copies.where("count > 1").select("id").cache()
            if repeated.count() > 0:
                repeated.createOrReplaceTempView("repeated")
                self._change(
                    f"DELETE FROM {TABLE} WHERE timestamp >= :start AND timestamp < :end AND id IN (SELECT id FROM repeated)", bounds,
                )
                self._merge(staged, bounds)
            repeated.unpersist()
            return self._count_confirmed(staged, bounds)
        finally:
            staged.unpersist()

    def expire(self, before: str, now: dt.datetime) -> None:
        """Whole months, so Iceberg drops their files and rewrites none."""
        cutoff = parse_day(before)
        if cutoff.day != 1 or cutoff > now - YOUNGEST_EXPIRY:
            raise TaskError("bad_request")
        if self._table().where(F.col("timestamp") < F.lit(cutoff)).limit(1).count() > 0:
            self._change(f"DELETE FROM {TABLE} WHERE timestamp < :cutoff", {"cutoff": cutoff})

    def erase(self, targets: list[dict]) -> dict[str, int]:
        """Deletes each target's events up to its `until`. Answers how many there were."""
        deleted = {}
        for target in targets:
            [key] = [key for key in ERASE_COLUMNS if key in target]
            column = ERASE_COLUMNS[key]
            until = from_millis(target["until"])
            count = self._table().where((F.col(column) == F.lit(target[key])) & (F.col("timestamp") <= F.lit(until))).count()
            if count > 0:
                self._change(f"DELETE FROM {TABLE} WHERE {column} = :value AND timestamp <= :until", {"value": target[key], "until": until})
            deleted[target["id"]] = count
        return deleted

    def expire_snapshots(self, now: dt.datetime) -> None:
        self._change(
            f"CALL {CATALOG}.system.expire_snapshots(table => '{TABLE}', older_than => {literal(now - SNAPSHOT_AGE)}, retain_last => 1)",
        )

    def remove_orphan_files(self, now: dt.datetime) -> None:
        self._change(
            f"CALL {CATALOG}.system.remove_orphan_files(table => '{TABLE}', older_than => {literal(now - ORPHAN_AGE)}, prefix_listing => true)",
        )

    def _table(self) -> DataFrame:
        return self.spark.table(TABLE)

    def _in_day(self, bounds: dict) -> DataFrame:
        return self._table().where((F.col("timestamp") >= F.lit(bounds["start"])) & (F.col("timestamp") < F.lit(bounds["end"])))

    def _staged(self, paths: list[str], rows: int, bounds: dict) -> DataFrame:
        frame = (
            self.spark.read.schema(STAGED).option("mode", "FAILFAST").json(paths)
            .withColumn("timestamp", F.timestamp_millis("timestamp")).cache()
        )
        in_day = (F.col("timestamp") >= F.lit(bounds["start"])) & (F.col("timestamp") < F.lit(bounds["end"]))
        complete = F.lit(True)
        for column in REQUIRED:
            complete = complete & F.col(column).isNotNull()
        good = frame.where(in_day & complete)
        if frame.count() != rows or good.count() != rows or good.select("id").distinct().count() != rows:
            frame.unpersist()
            raise TaskError("staging_invalid")
        return frame

    def _merge(self, staged: DataFrame, bounds: dict) -> None:
        staged.createOrReplaceTempView("staged")
        self._change(
            f"""MERGE INTO {TABLE} t USING staged s
                ON t.id = s.id AND t.timestamp >= :start AND t.timestamp < :end
                WHEN NOT MATCHED THEN INSERT *""",
            bounds,
        )

    def _count_confirmed(self, staged: DataFrame, bounds: dict) -> int:
        # Read again from the committed table, not from what this run believes it wrote.
        self.spark.catalog.refreshTable(TABLE)
        stored = self._in_day(bounds).alias("t")
        same = F.lit(True)
        for column in staged.columns:
            same = same & F.col(f"t.{column}").eqNullSafe(F.col(f"s.{column}"))
        copies = stored.join(staged.alias("s"), F.col("t.id") == F.col("s.id")).groupBy(F.col("t.id")).agg(
            F.count(F.lit(1)).alias("copies"), F.min(same).alias("same"),
        )
        return copies.where("copies = 1 AND same").count()

    def _change(self, sql: str, args: dict | None = None) -> None:
        """Compaction by the catalog commits on its own. A change that collides with it is made again."""
        for attempt in range(1, CONFLICT_ATTEMPTS + 1):
            try:
                self.spark.sql(sql, args or {})
                return
            except Py4JJavaError as error:
                if attempt == CONFLICT_ATTEMPTS or not is_conflict(error):
                    raise
                self.spark.catalog.refreshTable(TABLE)


def java_causes(error: Py4JJavaError) -> list[str]:
    """Class names, outermost first. Java's messages can hold rows and paths."""
    names, cause = [], error.java_exception
    while cause is not None and len(names) < 10:
        names.append(cause.getClass().getName())
        cause = cause.getCause()
    return names


def is_conflict(error: Py4JJavaError) -> bool:
    return any(name in CONFLICTS for name in java_causes(error))


def parse_day(text: str) -> dt.datetime:
    if not isinstance(text, str) or not re.fullmatch(r"\d{4}-\d{2}-\d{2}", text, re.ASCII):
        raise TaskError("bad_request")
    try:
        return dt.datetime.strptime(text, "%Y-%m-%d").replace(tzinfo=UTC)
    except ValueError:
        raise TaskError("bad_request") from None


def from_millis(value: int) -> dt.datetime:
    return dt.datetime(1970, 1, 1, tzinfo=UTC) + dt.timedelta(milliseconds=value)


def literal(at: dt.datetime) -> str:
    return f"TIMESTAMP '{at.astimezone(UTC):%Y-%m-%d %H:%M:%S}'"
